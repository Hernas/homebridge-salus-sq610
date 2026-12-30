/* eslint-disable @typescript-eslint/no-explicit-any */

const composed = (name: string, behaviors: string[] = []): any => ({
  name,
  behaviors: Object.fromEntries(behaviors.map(behavior => [behavior, behavior])),
  servers: [],
  with(...servers: unknown[]) {
    return { ...this, servers };
  },
});

/** Behaves like `api.matter` of Homebridge, including putting back values after a failed change. */
export class FakeMatter {
  public readonly accessories = new Map<string, any>();
  public readonly updates: [string, string, any][] = [];
  public readonly unregistered: string[] = [];
  public registerError?: Error;
  /** Number of updates that fail, Homebridge only logs that. */
  public failUpdates = 0;
  /** Updates of clusters the accessory was registered without, Homebridge logs an error for each. */
  public readonly unknownClusters: string[] = [];
  /** Homebridge only logs it if it refuses an accessory. */
  public refuse = false;
  /** Accessories Homebridge restored from the last run. */
  public readonly restored = new Map<string, any>();

  readonly deviceTypes = {
    Thermostat: composed('Thermostat'),
    HumiditySensor: composed('HumiditySensor', ['relativeHumidityMeasurement']),
  };

  readonly deviceRequirements = { Thermostat: { ThermostatServer: { with: (...features: string[]) => features } } };

  // the values of the Matter specification
  readonly types = {
    Thermostat: {
      SystemMode: { Off: 0, Auto: 1, Cool: 3, Heat: 4 },
      ControlSequenceOfOperation: { CoolingAndHeating: 4 },
    },
    PowerSource: {
      PowerSourceStatus: { Active: 1 },
      BatChargeLevel: { Ok: 0, Warning: 1, Critical: 2 },
      BatReplaceability: { NotReplaceable: 1 },
    },
  };

  registerPlatformAccessories = jest.fn(async (_plugin: string, _platform: string, accessories: any[]) => {
    if (this.registerError) {
      throw this.registerError;
    }
    for (const accessory of this.refuse ? [] : accessories) {
      const clusters = { ...structuredClone(accessory.clusters), ...this.restored.get(accessory.UUID) };
      this.accessories.set(accessory.UUID, { ...accessory, clusters });
    }
  });

  updatePlatformAccessories = jest.fn(async (accessories: any[]) => {
    for (const { UUID, displayName } of accessories) {
      this.accessories.get(UUID).displayName = displayName;
    }
  });

  unregisterPlatformAccessories = jest.fn(async (_plugin: string, _platform: string, accessories: any[]) => {
    this.unregistered.push(...accessories.map(accessory => accessory.UUID));
  });

  async getAccessoryState(uuid: string, cluster: string) {
    return this.state(uuid, cluster);
  }

  async updateAccessoryState(uuid: string, cluster: string, attributes: any) {
    this.updates.push([uuid, cluster, attributes]);
    if (this.failUpdates > 0) {
      this.failUpdates--;
      return;
    }
    const clusters = this.accessories.get(uuid)?.clusters ?? this.restored.get(uuid);
    if (!clusters[cluster] && cluster !== 'bridgedDeviceBasicInformation') {
      this.unknownClusters.push(cluster);
      return;
    }
    clusters[cluster] = { ...clusters[cluster], ...attributes };
  }

  state(uuid: string, cluster = 'thermostat') {
    return (this.accessories.get(uuid)?.clusters ?? this.restored.get(uuid))?.[cluster];
  }

  /** Changes an attribute like a controller does. The controller does not get an error. */
  async write(uuid: string, attribute: string, value: number) {
    const { clusters, handlers } = this.accessories.get(uuid);
    const oldValue = clusters.thermostat[attribute];
    clusters.thermostat[attribute] = value;
    try {
      await handlers.thermostat[`${attribute}Change`]({ [attribute]: value });
    } catch {
      clusters.thermostat[attribute] = oldValue;
    }
  }
}
