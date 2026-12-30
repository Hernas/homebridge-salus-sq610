import type { API, Characteristic, PlatformAccessory, Service, WithUUID } from 'homebridge';
import { ThermostatError } from './errors';
import type { Mode, SetpointLimits, Thermostat, ThermostatState, ThermostatView } from './Thermostat';

/** Shows a thermostat in HomeKit. */
export class SalusSQ610Accessory implements ThermostatView {
  private readonly Service: typeof Service;
  private readonly Characteristic: typeof Characteristic;
  private readonly service: Service;
  private batteryService?: Service;
  private unreachable = false;
  // the values of TargetHeatingCoolingState
  private readonly modes: Mode[] = ['off', 'heat', 'cool', 'auto'];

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
      .onSet(value => this.write(TargetTemperature, () => this.thermostat.setTemperature(Number(value) * 100)));
    this.service.getCharacteristic(TargetHeatingCoolingState)
      // versions before 3.1.0 cached it as read-only
      .setProps({ perms: [api.hap.Perms.PAIRED_READ, api.hap.Perms.PAIRED_WRITE, api.hap.Perms.NOTIFY] })
      .onSet(value => this.write(TargetHeatingCoolingState, () => this.thermostat.setMode(this.modes[Number(value)])));
  }

  update(state: ThermostatState) {
    const {
      CurrentHeatingCoolingState, CurrentRelativeHumidity, CurrentTemperature, TargetTemperature,
    } = this.Characteristic;
    this.updateInformation(state);
    if (this.unreachable) {
      this.unreachable = false;
      // also the characteristics that are not updated below, HomeKit keeps the error until there is a value
      this.allCharacteristics().forEach(characteristic => this.clearError(characteristic));
    }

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
    if (state.mode && state.activeMode) {
      this.updateMode(state.mode, state.activeMode);
    }
    this.updateBattery(state.lowBattery);
  }

  /** Shows "No Response" in Apple Home until there are fresh values. */
  setUnreachable() {
    const { HapStatusError, HAPStatus } = this.api.hap;
    const error = new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    this.unreachable = true;
    this.allCharacteristics().forEach(characteristic => characteristic.updateValue(error));
  }

  private allCharacteristics(): Characteristic[] {
    return [...this.service.characteristics, ...this.batteryService?.characteristics ?? []]
      .filter(characteristic => characteristic.UUID !== this.Characteristic.Name.UUID);
  }

  private clearError(characteristic: Characteristic) {
    characteristic.updateValue(characteristic.value);
  }

  /** Runs a change and reports a failure to HomeKit. */
  private async write(type: WithUUID<new () => Characteristic>, change: () => Promise<void>) {
    try {
      await change();
    } catch (e) {
      // HomeKit would also answer reads with the error of this write
      setImmediate(() => {
        if (!this.unreachable) {
          this.clearError(this.service.getCharacteristic(type));
        }
      });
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

  /** Only offers "Off" and the mode that is selected by the wiring center. */
  private updateMode(mode: Mode, activeMode: Mode) {
    const target = this.service.getCharacteristic(this.Characteristic.TargetHeatingCoolingState);
    const value = this.modes.indexOf(mode);
    const validValues = [...new Set([0, this.modes.indexOf(activeMode)])];
    const current = target.props.validValues;
    if (JSON.stringify(current) === JSON.stringify(validValues)) {
      target.updateValue(value);
      return;
    }
    // the value has to be valid before and after the change
    if (current) {
      target.setProps({ validValues: [...new Set([...current, ...validValues])].sort() });
    }
    target.updateValue(value);
    target.setProps({ validValues });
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
