import type { Logger } from 'homebridge';
import { HoldType, RunningState, SystemMode } from './consts';
import { ThermostatError } from './errors';
import type { DeviceProps, DeviceWithProps, SalusConnect } from './SalusConnect';
import { Props } from './SalusConnect';
import { RequestQueue } from './RequestQueue';

/**
 * Time in ms until the gateway reliably returns written values. It shows them at once, but then repeats old values of
 * the thermostat for up to 15s if several changes follow each other.
 */
export const SETTLE_TIME = 20_000;
// after switching on, the setpoint of the schedule is already known before everything has settled
const FIRST_REFRESH = 5_000;

// time in ms after coming back online until the gateway has current values
const FRESH_AFTER = 15_000;

// time in ms for all requests of a change, HomeKit gives up after 9s
const CHANGE_TIMEOUT = 8_000;

// has to be allowed in all modes, it is the frost protection temperature in standby
const LOWEST_SETPOINT = 500;

export type Mode = 'off' | 'heat' | 'cool' | 'auto';

/** All temperatures are in hundredths of a degree. */
export interface SetpointLimits {
  min: number;
  max: number;
}

/** The state of a thermostat, independent of the protocol it is shown with. */
export interface ThermostatState {
  name: string;
  model: string;
  serialNumber: string;
  firmware?: string;
  mode?: Mode;
  running?: 'off' | 'heat' | 'cool';
  temperature?: number;
  humidity?: number;
  heatingSetpoint?: number;
  coolingSetpoint?: number;
  heatingLimits?: SetpointLimits;
  coolingLimits?: SetpointLimits;
  /** The mode that is selected by the switch of the wiring center, also in standby. */
  activeMode?: Mode;
  /** Undefined if the thermostat has no battery. */
  lowBattery?: boolean;
}

/** A permanent setpoint, it is restored when the thermostat is switched on again. */
export interface PermanentHold {
  systemMode: number;
  setpoint: number;
  /** Only in auto mode, where it can differ from the one for heating. */
  coolingSetpoint?: number;
}

export interface ThermostatOptions {
  name: string;
  log: Logger;
  salusConnect: SalusConnect;
  /** Requests polls after the given times in ms. */
  refreshAfter: (...delays: number[]) => void;
  permanentHold?: PermanentHold;
  onPermanentHoldChange?: (hold: PermanentHold | undefined) => void;
}

/** Shows a thermostat in HomeKit or Matter. */
export interface ThermostatView {
  update(state: ThermostatState): void;
  setUnreachable(): void;
}

/** Holds the state of a thermostat and changes it, shared by all views. */
export class Thermostat {
  public readonly views: ThermostatView[] = [];

  private device?: DeviceWithProps;
  private reachable = true;
  // start of the first poll that showed it online again
  private onlineSince?: number;
  // the hold type and setpoints in values that were read before this time may be outdated
  private settledAt = 0;
  // false after returning to the schedule, its setpoint has to be read first
  private setpointKnown = true;
  private permanentHold?: PermanentHold;
  // the hold was switched on again, but maybe not with its setpoint
  private restoreFailed = false;
  // changes are made one after another
  private readonly changes = new RequestQueue();
  private activeErrors = '';

  private name: string;
  private readonly log: Logger;
  private readonly salusConnect: SalusConnect;

  constructor(private readonly options: ThermostatOptions) {
    this.name = options.name;
    this.log = options.log;
    this.salusConnect = options.salusConnect;
    this.permanentHold = options.permanentHold;
  }

  /** Takes over the state of a gateway poll that was started at `readAt`. */
  update(device: DeviceWithProps, readAt: number) {
    const previous = this.device?.props;
    this.name = device.device.deviceName;
    this.device = device;

    if (device.props[Props.OnlineStatus] === 0) {
      this.setUnreachable('the gateway reports it as offline');
      return;
    }
    if (!this.reachable) {
      // the online status returns before the current values do
      this.onlineSince ??= readAt;
      if (readAt < this.onlineSince + FRESH_AFTER) {
        return;
      }
      this.reachable = true;
      this.log.info(`[${this.name}] is reachable again`);
    }
    if (previous && readAt < this.settledAt) {
      this.keepWrittenValues(previous, device.props);
    } else {
      this.rememberPermanentHold(device.props);
    }
    this.log.debug(`Updating values [${this.name}]\n${JSON.stringify(device.props, Object.values(Props), 4)}`);
    this.updateViews();
    this.logErrors(device.props);
  }

  setUnreachable(reason: string) {
    if (this.reachable) {
      this.log.warn(`[${this.name}] is not reachable: ${reason}`);
    }
    this.reachable = false;
    this.onlineSince = undefined;
    this.views.forEach(view => view.setUnreachable());
  }

  /** Changes the setpoint of the current mode. Fails if it is meant for another one. */
  async setTemperature(value: number, mode?: 'heat' | 'cool') {
    const deadline = performance.now() + CHANGE_TIMEOUT;
    // a scene can switch the thermostat on and set the temperature at once, the mode has to be first
    await new Promise(resolve => setImmediate(resolve));
    return this.changes.add(() => this.writeTemperature(value, deadline, mode));
  }

  /**
   * Switches the thermostat to standby and back on. It can't change between heating and cooling, that is up to the
   * switch of the wiring center.
   */
  async setMode(mode: Mode) {
    const deadline = performance.now() + CHANGE_TIMEOUT;
    return this.changes.add(() => this.writeMode(mode, deadline));
  }

  private async writeMode(mode: Mode, deadline: number) {
    const { device, props } = this.getReachableDevice();
    const activeMode = this.getActiveMode(props);
    if (mode !== 'off' && mode !== activeMode) {
      throw this.reject('not-allowed', `can't be set to '${mode}', the wiring center is set to '${activeMode}'`);
    }
    if (mode === this.getMode(props) && !(this.restoreFailed && mode !== 'off')) {
      return; // writing would end a temporary or permanent hold
    }

    const hold = mode !== 'off' && this.permanentHold?.systemMode === props[Props.SystemMode] ? this.permanentHold : undefined;
    const holdType = mode === 'off' ? HoldType.StandBy : hold ? HoldType.Hold : HoldType.Auto;
    let holdTypeWritten = false;
    try {
      // the first request may arrive even if it fails
      this.restoreFailed = hold !== undefined;
      await this.salusConnect.setProperty(device, Props.SetHoldType, holdType, deadline);
      holdTypeWritten = true;
      if (hold) {
        // has to be second, otherwise the thermostat replaces it with its own setpoint
        for (const [prop, setpoint] of this.getSetpointsOfHold(mode, hold)) {
          await this.salusConnect.setProperty(device, prop, setpoint, deadline);
        }
      }
      this.restoreFailed = false;
    } catch (e) {
      this.log.error(`[${this.name}] could not set the mode: ${e instanceof Error ? e.message : e}`);
      if (holdTypeWritten) {
        await this.returnToStandby(device);
      }
      this.options.refreshAfter(FIRST_REFRESH, SETTLE_TIME);
      throw new ThermostatError('unreachable', 'the gateway did not accept the change');
    }
    const setpoints = mode === 'off'
      ? this.bothSetpoints(LOWEST_SETPOINT)
      : hold && { [Props.HeatingSetpoint]: hold.setpoint, [Props.CoolingSetpoint]: hold.coolingSetpoint ?? hold.setpoint };
    this.wrote({ [Props.HoldType]: holdType, ...setpoints }, FIRST_REFRESH);
  }

  private getSetpointsOfHold(mode: Mode, { setpoint, coolingSetpoint = setpoint }: PermanentHold): [Props, number][] {
    switch (mode) {
      case 'cool':
        return [[Props.SetCoolingSetpoint, setpoint]];
      case 'auto':
        return [[Props.SetAutoCoolingSetpoint, coolingSetpoint], [Props.SetAutoHeatingSetpoint, setpoint]];
      default:
        return [[Props.SetHeatingSetpoint, setpoint]];
    }
  }

  /** A permanent hold without its setpoint could keep the frost protection temperature, standby at least shows it. */
  private async returnToStandby(device: DeviceWithProps['device']) {
    try {
      // the deadline has probably passed, so this is a single short attempt
      await this.salusConnect.setProperty(device, Props.SetHoldType, HoldType.StandBy, performance.now());
      this.restoreFailed = false;
      this.wrote({ [Props.HoldType]: HoldType.StandBy, ...this.bothSetpoints(LOWEST_SETPOINT) });
    } catch (e) {
      this.log.error(`[${this.name}] may be on without its setpoint, please check it: ${e instanceof Error ? e.message : e}`);
      this.settledAt = 0; // show what the thermostat really does
    }
  }

  private async writeTemperature(value: number, deadline: number, mode?: 'heat' | 'cool') {
    const { device, props } = this.getReachableDevice();
    const setpoints = this.getWritableSetpoints(props);
    if (setpoints.length === 0) {
      throw this.reject('not-allowed', 'is in standby or off, the temperature was not changed');
    }
    const currentMode = this.getMode(props);
    if (mode && currentMode !== 'auto' && mode !== currentMode) {
      throw this.reject('not-allowed', `is in mode '${currentMode}', the setpoint for '${mode}' was not changed`);
    }
    const setpoint = Math.round(value / 50) * 50;
    try {
      // one after another, so nothing is left in the queue if one fails
      for (const prop of setpoints) {
        await this.salusConnect.setProperty(device, prop, setpoint, deadline);
      }
    } catch (e) {
      this.log.error(`[${this.name}] could not set the temperature: ${e instanceof Error ? e.message : e}`);
      throw new ThermostatError('unreachable', 'the gateway did not accept the change');
    }
    // the change ends at the next switching point of the schedule, unless the thermostat is in permanent hold
    const holdType = props.HoldType === HoldType.Hold ? HoldType.Hold : HoldType.TemporaryHold;
    this.wrote({ [Props.HoldType]: holdType, ...this.bothSetpoints(setpoint) });
    this.restoreFailed = false;
    // it may be switched off before the next poll
    this.rememberPermanentHold(this.device!.props);
  }

  /** Takes over written values at once and reads them again when the gateway had the time to apply them. */
  private wrote(values: DeviceProps, ...refreshAfter: number[]) {
    Object.assign(this.device!.props, values);
    this.setpointKnown = Props.HeatingSetpoint in values;
    this.settledAt = Date.now() + SETTLE_TIME;
    this.options.refreshAfter(...refreshAfter, SETTLE_TIME);
    this.updateViews();
  }

  private bothSetpoints(setpoint: number | undefined): DeviceProps {
    return setpoint === undefined ? {} : { [Props.HeatingSetpoint]: setpoint, [Props.CoolingSetpoint]: setpoint };
  }

  /** Replaces outdated values of the gateway with the ones that were written. */
  private keepWrittenValues(written: DeviceProps, props: DeviceProps) {
    // back on the schedule, its setpoint is only known by the thermostat
    const takeSetpoint = !this.setpointKnown && props.HoldType === written.HoldType;
    if (!takeSetpoint) {
      props[Props.HeatingSetpoint] = written[Props.HeatingSetpoint];
      props[Props.CoolingSetpoint] = written[Props.CoolingSetpoint];
    }
    props.HoldType = written.HoldType;
  }

  /** Remembers a permanent hold while the thermostat is on, also if it is switched off at the device later. */
  private rememberPermanentHold(props: DeviceProps) {
    const mode = this.getMode(props);
    if (mode === 'off') {
      return;
    }
    if (props.HoldType !== HoldType.Hold) {
      this.restoreFailed = false;
    } else if (this.restoreFailed) {
      return; // this is not the setpoint of the user
    }
    const setpoint = props[mode === 'cool' ? Props.CoolingSetpoint : Props.HeatingSetpoint];
    const coolingSetpoint = mode === 'auto' ? props[Props.CoolingSetpoint] : undefined;
    const hold: PermanentHold | undefined = props.HoldType === HoldType.Hold && typeof setpoint === 'number'
      ? { systemMode: props[Props.SystemMode], setpoint, ...typeof coolingSetpoint === 'number' && { coolingSetpoint } }
      : undefined;
    const old = this.permanentHold;
    if (hold?.setpoint !== old?.setpoint || hold?.systemMode !== old?.systemMode || hold?.coolingSetpoint !== old?.coolingSetpoint) {
      this.permanentHold = hold;
      this.options.onPermanentHoldChange?.(hold);
    }
  }

  private getReachableDevice(): DeviceWithProps {
    if (!this.device || !this.reachable) {
      throw this.reject('unreachable', 'is not reachable, nothing was changed');
    }
    return this.device;
  }

  private reject(reason: ThermostatError['reason'], message: string) {
    this.log.warn(`[${this.name}] ${message}`);
    return new ThermostatError(reason, message);
  }

  /** The setpoints to write in the current mode, none in standby: that would overwrite the frost protection temperature. */
  private getWritableSetpoints(props: DeviceProps): Props[] {
    switch (this.getMode(props)) {
      case 'cool':
        return [Props.SetCoolingSetpoint];
      case 'heat':
        return [Props.SetHeatingSetpoint];
      case 'auto':
        return [Props.SetAutoCoolingSetpoint, Props.SetAutoHeatingSetpoint];
      default:
        return [];
    }
  }

  private getMode(props: DeviceProps): Mode | undefined {
    return props.HoldType === HoldType.StandBy ? 'off' : this.getActiveMode(props);
  }

  private getActiveMode(props: DeviceProps): Mode | undefined {
    switch (props.SystemMode) {
      case SystemMode.Off:
        return 'off';
      case SystemMode.Auto:
        return 'auto';
      case SystemMode.Cool:
        return 'cool';
      case SystemMode.Heat:
      case SystemMode.EmergencyHeating:
        return 'heat';
      default:
        return undefined;
    }
  }

  private updateViews() {
    const state = this.getState(this.device!);
    this.views.forEach(view => view.update(state));
  }

  private getState({ device, props }: DeviceWithProps): ThermostatState {
    const number = (value: unknown) => typeof value === 'number' ? value : undefined;
    // e.g. 00000047, HomeKit only accepts numbers
    const firmware = String(props[Props.FirmwareVersion] ?? '');
    const batteryLevel = props[Props.BatteryLevel];
    // wired models don't have a battery
    const hasBattery = /RF/i.test(device.modelIdentifier) && typeof batteryLevel === 'number';
    return {
      name: device.deviceName,
      model: device.modelIdentifier,
      serialNumber: device.uniID,
      firmware: /^\d+$/.test(firmware) ? String(Number(firmware)) : undefined,
      mode: this.getMode(props),
      activeMode: this.getActiveMode(props),
      running: this.getRunning(props),
      temperature: number(props[Props.Temperature]),
      humidity: number(props[Props.Humidity]) || undefined, // 0 without a sensor
      heatingSetpoint: number(props[Props.HeatingSetpoint]),
      coolingSetpoint: number(props[Props.CoolingSetpoint]),
      heatingLimits: this.getLimits(props[Props.MinHeatSetpoint], props[Props.MaxHeatSetpoint]),
      coolingLimits: this.getLimits(props[Props.MinCoolSetpoint], props[Props.MaxCoolSetpoint]),
      lowBattery: hasBattery ? batteryLevel <= 1 || props[Props.BatteryError] === 1 : undefined,
    };
  }

  private getRunning(props: DeviceProps): ThermostatState['running'] {
    if (props.HoldType === HoldType.StandBy) {
      return 'off';
    }
    switch (props.RunningState) {
      case RunningState.Off:
        return 'off';
      case RunningState.Heat:
        return 'heat';
      case RunningState.Cool:
        return 'cool';
      default:
        return undefined;
    }
  }

  private getLimits(min: unknown, max: unknown): SetpointLimits | undefined {
    if (typeof min !== 'number' || typeof max !== 'number' || min >= max) {
      return undefined;
    }
    return { min: Math.min(min, LOWEST_SETPOINT), max };
  }

  /** Logs the error codes of the thermostat whenever they change. */
  private logErrors(props: DeviceProps) {
    const errors = Object.keys(props)
      .filter(key => /^Error\d+$/.test(key) && props[key] === 1)
      .sort()
      .map(key => key === Props.BatteryError ? `${key} (battery low)` : key)
      .join(', ');
    if (errors && errors !== this.activeErrors) {
      this.log.warn(`[${this.name}] reports: ${errors}`);
    } else if (!errors && this.activeErrors) {
      this.log.info(`[${this.name}] no longer reports an error`);
    }
    this.activeErrors = errors;
  }
}
