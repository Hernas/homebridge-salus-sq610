import type { Logger } from 'homebridge';
import { HoldType, RunningState, SystemMode } from './consts';
import { ThermostatError } from './errors';
import type { DeviceProps, DeviceWithProps, SalusConnect } from './SalusConnect';
import { Props } from './SalusConnect';

/** Time in ms the gateway needs until a written setpoint shows up in the values it returns. */
export const SETTLE_TIME = 10_000;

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
  // the online status returns about 15s before the current values do
  private awaitingFreshValues = false;
  // the setpoint in values that were read before this time is outdated
  private settledAt = 0;
  private activeErrors = '';

  constructor(
    private name: string,
    private readonly log: Logger,
    private readonly salusConnect: SalusConnect,
    private readonly refreshAfterWrite: () => void,
  ) {}

  /** Takes over the state of a gateway poll that was started at `readAt`. */
  update(device: DeviceWithProps, readAt: number) {
    const previous = this.device?.props;
    this.name = device.device.deviceName;
    this.device = device;

    if (device.props[Props.OnlineStatus] === 0) {
      this.setUnreachable('the gateway reports it as offline');
      return;
    }
    if (this.awaitingFreshValues) {
      this.awaitingFreshValues = false;
      return;
    }
    if (!this.reachable) {
      this.reachable = true;
      this.log.info(`[${this.name}] is reachable again`);
    }
    if (previous && readAt < this.settledAt) {
      this.keepWrittenValues(previous, device.props);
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
    this.awaitingFreshValues = true;
    this.views.forEach(view => view.setUnreachable());
  }

  /** Changes the setpoint of the current mode. */
  async setTemperature(value: number) {
    const { device, props } = this.getReachableDevice();
    const setpoints = this.getWritableSetpoints(props);
    if (setpoints.length === 0) {
      throw this.reject('not-allowed', 'is in standby or off, the temperature was not changed');
    }
    const setpoint = Math.round(value / 50) * 50;
    try {
      await Promise.all(setpoints.map(prop => this.salusConnect.setProperty(device, prop, setpoint)));
    } catch (e) {
      this.log.error(`[${this.name}] could not set the temperature: ${e instanceof Error ? e.message : e}`);
      throw new ThermostatError('unreachable', 'the gateway did not accept the change');
    }
    this.wrote({ [Props.HeatingSetpoint]: setpoint, [Props.CoolingSetpoint]: setpoint });
  }

  /** Takes over written values at once and reads them again when the gateway had the time to apply them. */
  private wrote(values: DeviceProps) {
    Object.assign(this.device!.props, values);
    this.settledAt = Date.now() + SETTLE_TIME;
    this.refreshAfterWrite();
    this.updateViews();
  }

  private keepWrittenValues(written: DeviceProps, props: DeviceProps) {
    for (const prop of [Props.HeatingSetpoint, Props.CoolingSetpoint]) {
      props[prop] = written[prop];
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
