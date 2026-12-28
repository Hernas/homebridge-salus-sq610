import type { API, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service, Characteristic } from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { SalusSQ610Accessory } from './platformAccessory';
import type { DeviceWithProps } from './SalusConnect';
import { SalusConnect } from './SalusConnect';

/**
 * HomebridgePlatform
 * This class is the main constructor for your plugin, this is where you should
 * parse the user config and discover/register accessories with Homebridge.
 */
export class SalusSQ610HomebridgePlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  private readonly ip_address: string;
  private readonly eu_id: string;
  private readonly thermostatModels: string[];

  // this is used to track restored cached accessories
  public readonly accessories: PlatformAccessory[] = [];
  // thermostats by accessory UUID
  private readonly thermostats = new Map<string, SalusSQ610Accessory>();

  private salusConnect?: SalusConnect;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private pollRunning = false;
  private stopped = false;

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.log.debug('Finished initializing platform:', PLATFORM_NAME);
    this.ip_address = this.config.ip_address;
    this.eu_id = this.config.eu_id;
    this.thermostatModels = ['SQ610', 'IT600THERM'];

    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.api.on('didFinishLaunching', () => {
      this.start();
    });
    this.api.on('shutdown', () => {
      this.stopped = true;
      clearTimeout(this.pollTimer);
    });
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);
    this.accessories.push(accessory);
  }

  private start() {
    if (!this.ip_address) {
      this.log.error('Missing ip address, please configure the plugin correctly.');
      return;
    }
    this.salusConnect = new SalusConnect({
      ip_address: this.ip_address,
      eu_id: this.eu_id,
      log: this.log,
      thermostatModels: this.thermostatModels,
    });
    this.poll();
  }

  /** Reads all thermostats with a single request and schedules the next poll. */
  async poll() {
    if (!this.salusConnect || this.pollRunning) {
      return;
    }
    clearTimeout(this.pollTimer);
    this.pollRunning = true;
    try {
      this.handleDevices(this.salusConnect, await this.salusConnect.getDevices());
    } catch (e) {
      this.log.error(`Could not load the devices: ${e instanceof Error ? e.message : e}`);
      this.log.debug(e instanceof Error ? `${e.stack}` : String(e));
    } finally {
      this.pollRunning = false;
      if (!this.stopped) {
        this.pollTimer = setTimeout(() => this.poll(), (this.config.refreshTime ?? 15) * 1000);
      }
    }
  }

  private handleDevices(salusConnect: SalusConnect, devices: DeviceWithProps[]) {
    const presentUUIDs = new Set<string>();
    for (const device of devices) {
      const uuid = this.api.hap.uuid.generate(device.device.uniID);
      presentUUIDs.add(uuid);

      const thermostat = this.thermostats.get(uuid);
      if (thermostat) {
        thermostat.update(device);
        continue;
      }

      const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);
      if (existingAccessory) {
        this.log.info('Restoring existing accessory from cache:', device.device.deviceName);
        existingAccessory.displayName = device.device.deviceName;
        delete existingAccessory.context.device; // versions before 3.0.0 cached the raw gateway data here
        this.thermostats.set(uuid, new SalusSQ610Accessory(this, existingAccessory, salusConnect, device));
        this.api.updatePlatformAccessories([existingAccessory]);
      } else {
        this.log.info('Adding new accessory:', device.device.deviceName);
        const accessory = new this.api.platformAccessory(device.device.deviceName, uuid);
        this.thermostats.set(uuid, new SalusSQ610Accessory(this, accessory, salusConnect, device));
        this.accessories.push(accessory);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
    }

    for (const accessory of this.accessories.filter(accessory => !presentUUIDs.has(accessory.UUID))) {
      this.removeAccessory(accessory);
    }
  }

  private removeAccessory(accessory: PlatformAccessory) {
    this.log.info('Removing accessory that is no longer present:', accessory.displayName);
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.accessories.splice(this.accessories.indexOf(accessory), 1);
    this.thermostats.delete(accessory.UUID);
  }
}
