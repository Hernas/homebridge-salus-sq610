import type { Service, PlatformAccessory, CharacteristicValue } from 'homebridge';
import { HoldType, RunningState, SystemMode } from './consts';

import type { SalusSQ610HomebridgePlatform } from './platform';
import type { DeviceWithProps, SalusConnect } from './SalusConnect';
import { getKnownProperties, isEnumValue, Props } from './SalusConnect';

export class SalusSQ610Accessory {
  private service: Service;

  private device?: DeviceWithProps;
  private latestKnownProps?: ReturnType<typeof getKnownProperties>;
  private reachable = true;
  // the online status returns about 15s before the current values do
  private awaitingFreshValues = false;

  constructor(
    private readonly platform: SalusSQ610HomebridgePlatform,
    private readonly accessory: PlatformAccessory,
    private readonly salusConnect: SalusConnect,
  ) {
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Salus')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, this.accessory.UUID);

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
      minValue: 0,
      maxValue: 40,
      minStep: 0.5,
    }).onSet(this.onTargetTemperatureSet.bind(this));
    this.service.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState).setProps({
      perms: [this.platform.api.hap.Perms.PAIRED_READ, this.platform.api.hap.Perms.NOTIFY]});
  }

  /** Takes over the state of the latest gateway poll. */
  update(device: DeviceWithProps) {
    if (this.device?.device.deviceName !== device.device.deviceName) {
      this.service.setCharacteristic(this.platform.Characteristic.Name, device.device.deviceName);
    }
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Model, device.device.modelIdentifier);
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
      this.platform.log.info(`[${this.accessory.displayName}] is reachable again`);
    }
    this.updateValues(device.props);
  }

  /** Shows "No Response" in Apple Home until there are fresh values. */
  setUnreachable(reason: string) {
    if (this.reachable) {
      this.platform.log.warn(`[${this.accessory.displayName}] is not reachable: ${reason}`);
    }
    this.reachable = false;
    this.awaitingFreshValues = true;
    const error = this.hapError('SERVICE_COMMUNICATION_FAILURE');
    for (const characteristic of this.service.characteristics) {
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

  private updateValues(allProps: DeviceWithProps['props']) {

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
    if (props.LocalTemperature_x100) {
      this.service.getCharacteristic(this.platform.Characteristic.CurrentTemperature)
        .updateValue(parseInt(`${props.LocalTemperature_x100}`) / 100);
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
    if (props.HeatingSetpoint_x100) {
      this.service.getCharacteristic(this.platform.Characteristic.TargetTemperature)
        .updateValue(parseInt(`${props.HeatingSetpoint_x100}`) / 100);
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
}
