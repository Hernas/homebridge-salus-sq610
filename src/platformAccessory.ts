import type { Service, PlatformAccessory, CharacteristicValue } from 'homebridge';
import { HoldType, RunningState, SystemMode } from './consts';

import type { SalusSQ610HomebridgePlatform } from './platform';
import type { DeviceWithProps, SalusConnect } from './SalusConnect';
import { getKnownProperties, isEnumValue, Props } from './SalusConnect';

/** Time in ms the gateway needs until a written setpoint shows up in the values it returns. */
export const SETTLE_TIME = 10_000;

// has to be allowed in all modes, it is the frost protection temperature in standby
const LOWEST_SETPOINT = 5;

export class SalusSQ610Accessory {
  private service: Service;
  private batteryService?: Service;

  private device?: DeviceWithProps;
  private latestKnownProps?: ReturnType<typeof getKnownProperties>;
  private reachable = true;
  // the online status returns about 15s before the current values do
  private awaitingFreshValues = false;
  // the setpoint in values that were read before this time is outdated
  private settledAt = 0;
  private activeErrors = '';

  constructor(
    private readonly platform: SalusSQ610HomebridgePlatform,
    private readonly accessory: PlatformAccessory,
    private readonly salusConnect: SalusConnect,
  ) {
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Salus');

    this.service = this.accessory.getService(this.platform.Service.Thermostat)
      || this.accessory.addService(this.platform.Service.Thermostat, 'Thermostat', 'thermostat');

    this.service.getCharacteristic(this.platform.Characteristic.TemperatureDisplayUnits)
      .updateValue(this.platform.Characteristic.TemperatureDisplayUnits.CELSIUS);
    this.service.getCharacteristic(this.platform.Characteristic.CurrentTemperature).setProps({
      minValue: -100,
      maxValue: 100,
      minStep: 0.1,
    });
    this.service.getCharacteristic(this.platform.Characteristic.TargetTemperature).setProps({
      minValue: LOWEST_SETPOINT,
      maxValue: 40,
      minStep: 0.5,
    }).onSet(this.onTargetTemperatureSet.bind(this));
    this.service.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState).setProps({
      perms: [this.platform.api.hap.Perms.PAIRED_READ, this.platform.api.hap.Perms.NOTIFY]});
  }

  /** Takes over the state of a gateway poll that was started at `readAt`. */
  update(device: DeviceWithProps, readAt: number) {
    if (this.device?.device.deviceName !== device.device.deviceName) {
      this.service.setCharacteristic(this.platform.Characteristic.Name, device.device.deviceName);
    }
    this.device = device;
    this.updateInformation(device);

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
      this.platform.log.info(`[${this.accessory.displayName}] is reachable again`);
    }
    this.updateValues(device.props, readAt >= this.settledAt);
    this.updateBattery(device);
    this.logErrors(device);
  }

  private updateInformation({ device, props }: DeviceWithProps) {
    const information = this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Model, device.modelIdentifier)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, device.uniID);
    // e.g. 00000047, HomeKit only accepts numbers
    const firmware = String(props[Props.FirmwareVersion] ?? '');
    if (/^\d+$/.test(firmware)) {
      information.setCharacteristic(this.platform.Characteristic.FirmwareRevision, String(Number(firmware)));
    }
  }

  private updateBattery({ device, props }: DeviceWithProps) {
    const level = props[Props.BatteryLevel];
    // wired models don't have a battery
    if (!/RF/i.test(device.modelIdentifier) || typeof level !== 'number') {
      return;
    }
    const { Battery } = this.platform.Service;
    const { StatusLowBattery } = this.platform.Characteristic;
    this.batteryService ??= this.accessory.getService(Battery) || this.accessory.addService(Battery, 'Battery', 'battery');
    this.batteryService.getCharacteristic(StatusLowBattery).updateValue(
      level <= 1 || props[Props.BatteryError] === 1
        ? StatusLowBattery.BATTERY_LEVEL_LOW
        : StatusLowBattery.BATTERY_LEVEL_NORMAL,
    );
  }

  /** Logs the error codes of the thermostat whenever they change. */
  private logErrors({ props }: DeviceWithProps) {
    const errors = Object.keys(props)
      .filter(key => /^Error\d+$/.test(key) && props[key] === 1)
      .sort()
      .map(key => key === Props.BatteryError ? `${key} (battery low)` : key)
      .join(', ');
    if (errors && errors !== this.activeErrors) {
      this.platform.log.warn(`[${this.accessory.displayName}] reports: ${errors}`);
    } else if (!errors && this.activeErrors) {
      this.platform.log.info(`[${this.accessory.displayName}] no longer reports an error`);
    }
    this.activeErrors = errors;
  }

  /** Shows "No Response" in Apple Home until there are fresh values. */
  setUnreachable(reason: string) {
    if (this.reachable) {
      this.platform.log.warn(`[${this.accessory.displayName}] is not reachable: ${reason}`);
    }
    this.reachable = false;
    this.awaitingFreshValues = true;
    const error = this.hapError('SERVICE_COMMUNICATION_FAILURE');
    for (const characteristic of [...this.service.characteristics, ...this.batteryService?.characteristics ?? []]) {
      if (characteristic.UUID !== this.platform.Characteristic.Name.UUID) {
        characteristic.updateValue(error);
      }
    }
  }

  private hapError(status: 'SERVICE_COMMUNICATION_FAILURE' | 'NOT_ALLOWED_IN_CURRENT_STATE') {
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    return new HapStatusError(HAPStatus[status]);
  }

  async onTargetTemperatureSet(value: CharacteristicValue) {
    const name = this.accessory.displayName;
    if (!this.device || !this.reachable) {
      this.platform.log.warn(`[${name}] is not reachable, the temperature was not changed`);
      throw this.hapError('SERVICE_COMMUNICATION_FAILURE');
    }
    const props = this.getWritableSetpoints();
    if (props.length === 0) {
      this.platform.log.warn(`[${name}] is in standby or off, the temperature was not changed`);
      throw this.hapError('NOT_ALLOWED_IN_CURRENT_STATE');
    }

    const { device } = this.device;
    const temperature = Math.round(Number(value) * 2) / 2;
    try {
      await Promise.all(props.map(prop => this.salusConnect.setProperty(device, prop, temperature * 100)));
      this.settledAt = Date.now() + SETTLE_TIME;
      this.platform.refreshAfterWrite();
    } catch (e) {
      this.platform.log.error(`[${name}] could not set the temperature: ${e instanceof Error ? e.message : e}`);
      throw this.hapError('SERVICE_COMMUNICATION_FAILURE');
    }
  }

  /** The setpoints to write in the current mode, none in standby: that would overwrite the frost protection temperature. */
  private getWritableSetpoints(): Props[] {
    if (this.latestKnownProps?.HoldType === HoldType.StandBy) {
      return [];
    }
    switch (this.latestKnownProps?.SystemMode) {
      case SystemMode.Cool:
        return [Props.SetCoolingSetpoint];
      case SystemMode.Heat:
      case SystemMode.EmergencyHeating:
        return [Props.SetHeatingSetpoint];
      case SystemMode.Auto:
        return [Props.SetAutoCoolingSetpoint, Props.SetAutoHeatingSetpoint];
      case SystemMode.Off:
      default:
        return [];
    }
  }

  private updateValues(allProps: DeviceWithProps['props'], setpointSettled: boolean) {

    const props = getKnownProperties(allProps);
    this.latestKnownProps = props;
    const simplerProps = {};
    Object.keys(props).forEach(key => {
      simplerProps[key] = props[key];
    });
    this.platform.log.debug(
      `Updating values [${this.accessory.displayName}]\n${JSON.stringify(simplerProps, undefined, 4)}`,
    );
    const holdType = props.HoldType as HoldType | undefined;
    // Current
    if (typeof props.LocalTemperature_x100 === 'number') {
      this.service.getCharacteristic(this.platform.Characteristic.CurrentTemperature)
        .updateValue(props.LocalTemperature_x100 / 100);
    }

    if (isEnumValue(RunningState, props.RunningState)) {
      const state = (() => {
        if (holdType === HoldType.StandBy) {
          return this.platform.Characteristic.CurrentHeatingCoolingState.OFF;
        }
        switch (props.RunningState as RunningState) {
          case RunningState.Heat:
            return this.platform.Characteristic.CurrentHeatingCoolingState.HEAT;
          case RunningState.Cool:
            return this.platform.Characteristic.CurrentHeatingCoolingState.COOL;
          case RunningState.Off:
          default:
            return this.platform.Characteristic.CurrentHeatingCoolingState.OFF;
        }
      })();
      this.service.getCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState).updateValue(state);
    }
    if (props.SunnySetpoint_x100) {
      this.service.getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
        .updateValue(props.SunnySetpoint_x100);
    }

    // Target
    const cooling = props.SystemMode === SystemMode.Cool;
    this.updateLimits(
      cooling ? props.MinCoolSetpoint_x100 : props.MinHeatSetpoint_x100,
      cooling ? props.MaxCoolSetpoint_x100 : props.MaxHeatSetpoint_x100,
    );
    const setpoint = cooling ? props.CoolingSetpoint_x100 : props.HeatingSetpoint_x100;
    if (typeof setpoint === 'number' && setpointSettled) {
      this.service.getCharacteristic(this.platform.Characteristic.TargetTemperature).updateValue(setpoint / 100);
    }
    if (isEnumValue(SystemMode, props.SystemMode)) {
      const state = (() => {
        if (holdType === HoldType.StandBy) {
          return this.platform.Characteristic.CurrentHeatingCoolingState.OFF;
        }
        switch (props.SystemMode as SystemMode) {
          case SystemMode.Auto:
            return this.platform.Characteristic.TargetHeatingCoolingState.AUTO;
          case SystemMode.Cool:
            return this.platform.Characteristic.TargetHeatingCoolingState.COOL;
          case SystemMode.EmergencyHeating:
          case SystemMode.Heat:
            return this.platform.Characteristic.TargetHeatingCoolingState.HEAT;
          case SystemMode.Off:
          default:
            return this.platform.Characteristic.TargetHeatingCoolingState.OFF;
        }
      })();
      this.service.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState).updateValue(state);
    }
  }

  /** Uses the limits of the device, they differ between heating and cooling. */
  private updateLimits(min: CharacteristicValue | undefined, max: CharacteristicValue | undefined) {
    if (typeof min !== 'number' || typeof max !== 'number' || min >= max) {
      return;
    }
    const target = this.service.getCharacteristic(this.platform.Characteristic.TargetTemperature);
    const minValue = Math.min(min / 100, LOWEST_SETPOINT);
    const maxValue = max / 100;
    if (target.props.minValue !== minValue || target.props.maxValue !== maxValue) {
      // a value outside of the new limits would be logged as a warning
      const clamped = Math.min(maxValue, Math.max(minValue, Number(target.value)));
      if (clamped !== target.value) {
        target.updateValue(clamped);
      }
      target.setProps({ minValue, maxValue });
    }
  }
}
