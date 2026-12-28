import type { API, Characteristic, PlatformAccessory, Service } from 'homebridge';
import { ThermostatError } from './errors';
import type { SetpointLimits, Thermostat, ThermostatState, ThermostatView } from './Thermostat';

/** Shows a thermostat in HomeKit. */
export class SalusSQ610Accessory implements ThermostatView {
  private readonly Service: typeof Service;
  private readonly Characteristic: typeof Characteristic;
  private readonly service: Service;
  private batteryService?: Service;

  constructor(
    private readonly api: API,
    private readonly accessory: PlatformAccessory,
    private readonly thermostat: Thermostat,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    const { CurrentTemperature, Manufacturer, TargetHeatingCoolingState, TargetTemperature, TemperatureDisplayUnits } = this.Characteristic;

    this.accessory.getService(this.Service.AccessoryInformation)!.setCharacteristic(Manufacturer, 'Salus');
    this.service = this.accessory.getService(this.Service.Thermostat)
      || this.accessory.addService(this.Service.Thermostat, 'Thermostat', 'thermostat');

    this.service.getCharacteristic(TemperatureDisplayUnits).updateValue(TemperatureDisplayUnits.CELSIUS);
    this.service.getCharacteristic(CurrentTemperature).setProps({ minValue: -100, maxValue: 100, minStep: 0.1 });
    this.service.getCharacteristic(TargetTemperature)
      .setProps({ minValue: 5, maxValue: 40, minStep: 0.5 })
      .onSet(value => this.write(() => this.thermostat.setTemperature(Number(value) * 100)));
    this.service.getCharacteristic(TargetHeatingCoolingState).setProps({
      perms: [api.hap.Perms.PAIRED_READ, api.hap.Perms.NOTIFY],
    });
  }

  update(state: ThermostatState) {
    const {
      CurrentHeatingCoolingState, CurrentRelativeHumidity, CurrentTemperature, TargetHeatingCoolingState, TargetTemperature,
    } = this.Characteristic;
    this.updateInformation(state);

    if (state.temperature !== undefined) {
      this.service.getCharacteristic(CurrentTemperature).updateValue(state.temperature / 100);
    }
    if (state.running) {
      const values = { off: CurrentHeatingCoolingState.OFF, heat: CurrentHeatingCoolingState.HEAT, cool: CurrentHeatingCoolingState.COOL };
      this.service.getCharacteristic(CurrentHeatingCoolingState).updateValue(values[state.running]);
    }
    if (state.humidity !== undefined) {
      this.service.getCharacteristic(CurrentRelativeHumidity).updateValue(state.humidity);
    }

    const cooling = state.activeMode === 'cool';
    this.updateLimits(cooling ? state.coolingLimits : state.heatingLimits);
    const setpoint = cooling ? state.coolingSetpoint : state.heatingSetpoint;
    if (setpoint !== undefined) {
      this.service.getCharacteristic(TargetTemperature).updateValue(setpoint / 100);
    }
    if (state.mode) {
      const values = {
        off: TargetHeatingCoolingState.OFF,
        heat: TargetHeatingCoolingState.HEAT,
        cool: TargetHeatingCoolingState.COOL,
        auto: TargetHeatingCoolingState.AUTO,
      };
      this.service.getCharacteristic(TargetHeatingCoolingState).updateValue(values[state.mode]);
    }
    this.updateBattery(state.lowBattery);
  }

  /** Shows "No Response" in Apple Home until there are fresh values. */
  setUnreachable() {
    const { HapStatusError, HAPStatus } = this.api.hap;
    const error = new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    for (const characteristic of [...this.service.characteristics, ...this.batteryService?.characteristics ?? []]) {
      if (characteristic.UUID !== this.Characteristic.Name.UUID) {
        characteristic.updateValue(error);
      }
    }
  }

  /** Runs a change and reports a failure to HomeKit. */
  private async write(change: () => Promise<void>) {
    try {
      await change();
    } catch (e) {
      const { HapStatusError, HAPStatus } = this.api.hap;
      throw new HapStatusError(e instanceof ThermostatError && e.reason === 'not-allowed'
        ? HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE
        : HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  private updateInformation(state: ThermostatState) {
    const { FirmwareRevision, Model, Name, SerialNumber } = this.Characteristic;
    const information = this.accessory.getService(this.Service.AccessoryInformation)!
      .setCharacteristic(Model, state.model)
      .setCharacteristic(SerialNumber, state.serialNumber);
    if (state.firmware) {
      information.setCharacteristic(FirmwareRevision, state.firmware);
    }
    if (this.service.getCharacteristic(Name).value !== state.name) {
      this.service.setCharacteristic(Name, state.name);
    }
  }

  private updateBattery(low: boolean | undefined) {
    if (low === undefined) {
      return;
    }
    const { StatusLowBattery } = this.Characteristic;
    this.batteryService ??= this.accessory.getService(this.Service.Battery)
      || this.accessory.addService(this.Service.Battery, 'Battery', 'battery');
    this.batteryService.getCharacteristic(StatusLowBattery)
      .updateValue(low ? StatusLowBattery.BATTERY_LEVEL_LOW : StatusLowBattery.BATTERY_LEVEL_NORMAL);
  }

  /** Uses the limits of the device, they differ between heating and cooling. */
  private updateLimits(limits: SetpointLimits | undefined) {
    if (!limits) {
      return;
    }
    const target = this.service.getCharacteristic(this.Characteristic.TargetTemperature);
    const minValue = limits.min / 100;
    const maxValue = limits.max / 100;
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
