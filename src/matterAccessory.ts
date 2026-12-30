import type { Logger, MatterAccessory, MatterAPI } from 'homebridge';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import type { Mode, SetpointLimits, Thermostat, ThermostatState, ThermostatView } from './Thermostat';

const DEFAULT_LIMITS: SetpointLimits = { min: 500, max: 3500 };

type Clusters = Record<string, Record<string, unknown>>;

/** Registers a Matter accessory and keeps its state up to date. */
abstract class SalusMatterAccessory implements ThermostatView {
  private registered = false;
  private failed = false;
  private removed = false;
  // the clusters of an accessory are fixed when it is registered
  private registeredClusters: string[] = [];
  // what the controllers were told last, as JSON by cluster
  private readonly sent = new Map<string, string>();
  private information = '';
  // Matter calls are made one after another
  private queue: Promise<void> = Promise.resolve();

  constructor(
    protected readonly matter: MatterAPI,
    private readonly log: Logger,
    protected readonly uuid: string,
    /** The accessory is known from the last run, Homebridge already shows it with its old state. */
    private readonly cached: boolean,
  ) {}

  protected abstract getAccessory(state: ThermostatState): MatterAccessory;

  /** The state by cluster, empty if the thermostat does not have it. */
  protected abstract getClusters(state: ThermostatState): Clusters;

  update(state: ThermostatState) {
    this.enqueue(async () => {
      const clusters = this.getClusters(state);
      if (Object.keys(clusters).length === 0) {
        return;
      }
      if (!this.registered) {
        await this.register(state, Object.keys(clusters));
      }
      const information = JSON.stringify([state.name, state.model, state.firmware]);
      if (information !== this.information) {
        await this.matter.updatePlatformAccessories([this.getAccessory(state)]);
        this.information = information;
      }
      // e.g. a battery level that was missing at first is shown after the next restart
      const known = Object.entries(clusters).filter(([cluster]) => this.registeredClusters.includes(cluster));
      await this.send({ bridgedDeviceBasicInformation: { reachable: true }, ...Object.fromEntries(known) });
    });
  }

  setUnreachable() {
    this.enqueue(async () => {
      if (this.registered || this.cached) {
        await this.send({ bridgedDeviceBasicInformation: { reachable: false } });
      }
    });
  }

  /** Removes the accessory for good, controllers forget its room and automations. */
  remove() {
    this.enqueue(async () => {
      this.removed = true;
      await this.matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [{ UUID: this.uuid } as MatterAccessory]);
    }, true); // Homebridge may still have it from the last run
  }

  /** Resolves when all pending Matter calls are done. */
  idle() {
    return this.queue;
  }

  /** An error that nobody handles would end Homebridge. */
  private enqueue(task: () => Promise<void>, evenIfFailed = false) {
    this.queue = this.queue.then(async () => {
      if ((this.failed && !evenIfFailed) || this.removed) {
        return;
      }
      try {
        await task();
      } catch (e) {
        this.failed = !this.registered;
        this.log.error(`Matter: could not update ${this.uuid}: ${e instanceof Error ? e.message : e}`);
      }
    });
  }

  private async register(state: ThermostatState, clusters: string[]) {
    await this.matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [this.getAccessory(state)]);
    // Homebridge only logs it if it refuses an accessory
    if (!await this.matter.getAccessoryState(this.uuid, clusters[0])) {
      throw new Error(`${state.name} was not registered, see the messages above`);
    }
    this.registered = true;
    this.registeredClusters = clusters;
    this.information = JSON.stringify([state.name, state.model, state.firmware]);
    // a cached accessory keeps its old state
    this.sent.clear();
  }

  private async send(clusters: Clusters) {
    for (const [cluster, attributes] of Object.entries(clusters)) {
      const json = JSON.stringify(attributes);
      if (this.sent.get(cluster) !== json) {
        await this.matter.updateAccessoryState(this.uuid, cluster, attributes);
        if (await this.hasState(cluster, attributes)) {
          this.sent.set(cluster, json);
        } else {
          this.sent.delete(cluster); // tried again with the next poll
        }
      }
    }
  }

  /** Homebridge only logs it if an update fails. */
  private async hasState(cluster: string, attributes: Record<string, unknown>) {
    const state = await this.matter.getAccessoryState(this.uuid, cluster);
    return state !== undefined && Object.entries(attributes)
      // Matter adds values to objects
      .every(([name, value]) => (typeof value === 'object' && value !== null) || state[name] === value);
  }

  /** The state of a cluster was changed by a controller, so it has to be sent again. */
  protected invalidate(cluster: string) {
    this.sent.delete(cluster);
  }

  protected getInformation(state: ThermostatState) {
    return {
      UUID: this.uuid,
      displayName: state.name,
      manufacturer: 'Salus',
      model: state.model,
      serialNumber: state.serialNumber,
      firmwareRevision: state.firmware,
      context: {},
    };
  }
}

/**
 * Shows the humidity of a thermostat as a sensor. Apple Home ignores it in the thermostat itself. It is an accessory of
 * its own and not a part of the thermostat, controllers are picky about composed accessories.
 */
export class HumidityMatterAccessory extends SalusMatterAccessory {
  protected getAccessory(state: ThermostatState): MatterAccessory {
    return {
      ...this.getInformation(state),
      deviceType: this.matter.deviceTypes.HumiditySensor,
      clusters: this.getClusters(state),
    };
  }

  protected getClusters(state: ThermostatState): Clusters {
    return state.humidity === undefined ? {} : { relativeHumidityMeasurement: { measuredValue: state.humidity * 100 } };
  }
}

/** Shows a thermostat with Matter. */
export class ThermostatMatterAccessory extends SalusMatterAccessory {
  private state?: ThermostatState;

  constructor(matter: MatterAPI, log: Logger, uuid: string, cached: boolean, private readonly thermostat: Thermostat) {
    super(matter, log, uuid, cached);
  }

  update(state: ThermostatState) {
    this.state = state;
    super.update(state);
  }

  protected getAccessory(state: ThermostatState): MatterAccessory {
    const { deviceRequirements, deviceTypes } = this.matter;
    // without this, Homebridge adds an auto mode to every thermostat that heats and cools
    const thermostatServer = deviceRequirements.Thermostat.ThermostatServer.with('Heating', 'Cooling');
    return {
      ...this.getInformation(state),
      deviceType: state.humidity === undefined
        ? deviceTypes.Thermostat.with(thermostatServer)
        : deviceTypes.Thermostat.with(thermostatServer, deviceTypes.HumiditySensor.behaviors.relativeHumidityMeasurement),
      clusters: this.getClusters(state),
      handlers: {
        thermostat: {
          systemModeChange: ({ systemMode }) => this.write(() => this.thermostat.setMode(this.fromSystemMode(systemMode))),
          occupiedHeatingSetpointChange: ({ occupiedHeatingSetpoint }) =>
            this.write(() => this.thermostat.setTemperature(occupiedHeatingSetpoint, 'heat')),
          occupiedCoolingSetpointChange: ({ occupiedCoolingSetpoint }) =>
            this.write(() => this.thermostat.setTemperature(occupiedCoolingSetpoint, 'cool')),
        },
      },
    };
  }

  /** Runs a change of a controller. If it fails, Homebridge puts the old value back. */
  private async write(change: () => Promise<void>) {
    try {
      await change();
    } finally {
      this.invalidate('thermostat');
    }
  }

  protected getClusters(state: ThermostatState): Clusters {
    const { SystemMode } = this.matter.types.Thermostat;
    const heating = this.getSetpoint(state.heatingSetpoint, state.heatingLimits);
    const cooling = this.getSetpoint(state.coolingSetpoint, state.coolingLimits);
    const modes: Record<Mode, number> = {
      off: SystemMode.Off,
      heat: SystemMode.Heat,
      cool: SystemMode.Cool,
      // a single setpoint can't be shown as auto
      auto: state.running === 'cool' ? SystemMode.Cool : SystemMode.Heat,
    };
    const clusters: Clusters = {
      thermostat: {
        localTemperature: state.temperature ?? null,
        absMinHeatSetpointLimit: heating.min,
        absMaxHeatSetpointLimit: heating.max,
        minHeatSetpointLimit: heating.min,
        maxHeatSetpointLimit: heating.max,
        occupiedHeatingSetpoint: heating.setpoint,
        absMinCoolSetpointLimit: cooling.min,
        absMaxCoolSetpointLimit: cooling.max,
        minCoolSetpointLimit: cooling.min,
        maxCoolSetpointLimit: cooling.max,
        occupiedCoolingSetpoint: cooling.setpoint,
        controlSequenceOfOperation: this.matter.types.Thermostat.ControlSequenceOfOperation.CoolingAndHeating,
        systemMode: modes[state.mode ?? 'off'],
        thermostatRunningState: { heat: state.running === 'heat', cool: state.running === 'cool' },
      },
    };
    if (state.humidity !== undefined) {
      clusters.relativeHumidityMeasurement = { measuredValue: state.humidity * 100 };
    }
    if (state.lowBattery !== undefined) {
      const { BatChargeLevel, BatReplaceability, PowerSourceStatus } = this.matter.types.PowerSource;
      clusters.powerSource = {
        status: PowerSourceStatus.Active,
        order: 0,
        description: 'Battery',
        batChargeLevel: state.lowBattery ? BatChargeLevel.Warning : BatChargeLevel.Ok,
        batReplacementNeeded: false,
        batReplaceability: BatReplaceability.NotReplaceable,
      };
    }
    return clusters;
  }

  private getSetpoint(setpoint: number | undefined, limits = DEFAULT_LIMITS) {
    return { ...limits, setpoint: Math.min(limits.max, Math.max(limits.min, setpoint ?? limits.min)) };
  }

  private fromSystemMode(systemMode: number): Mode {
    const { SystemMode } = this.matter.types.Thermostat;
    // auto is shown as heating or cooling, so these have to switch it on again
    if (systemMode !== SystemMode.Off && this.state?.mode === 'off' && this.state.activeMode === 'auto') {
      return 'auto';
    }
    switch (systemMode) {
      case SystemMode.Off:
        return 'off';
      case SystemMode.Heat:
        return 'heat';
      case SystemMode.Cool:
        return 'cool';
      default:
        return 'auto';
    }
  }
}
