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
  private readonly discoveredAccessoryUUIDs: string[] = [];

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
      this.discoverDevices();
    });
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);
    this.accessories.push(accessory);
  }

  async discoverDevices() {
    if(!this.ip_address) {
      this.log.error('Missing ip address, please configure the plugin correctly.');
      return;
    }
    const salusConnect = new SalusConnect({
      ip_address: this.ip_address,
      eu_id: this.eu_id,
      log: this.log,
      thermostatModels: this.thermostatModels,
    });

    let devices:DeviceWithProps[] = [];
    try {
      devices = await salusConnect.getDevices();
    } catch(e) {
      this.log.error(`Could not load the devices: ${e}`);
      if(e instanceof Error) {
        this.log.error(`Could not load the devices: ${e.stack}`);
      }
      this.log.info('Trying to fetch devices again in 60s...');
      setTimeout(() => {
        this.discoverDevices();
      }, 60000);
      return;
    }

    // Clear the discovered accessories list before discovery
    this.discoveredAccessoryUUIDs.length = 0;

    for (const device of devices) {

      const uuid = this.api.hap.uuid.generate(device.device.uniID);
      const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);

      if (existingAccessory) {
        existingAccessory.displayName = device.device.deviceName;
        this.log.info('Restoring existing accessory from cache:', existingAccessory.displayName);
        existingAccessory.context.device = device;
        this.api.updatePlatformAccessories([existingAccessory]);
        new SalusSQ610Accessory(this, existingAccessory, salusConnect);
      } else {
        this.log.info('Adding new accessory:', device.device.deviceName);
        const accessory = new this.api.platformAccessory(device.device.deviceName, uuid);
        accessory.context.device = device;
        new SalusSQ610Accessory(this, accessory, salusConnect);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }

      // Track this accessory as discovered
      this.discoveredAccessoryUUIDs.push(uuid);
    }

    // Remove accessories that are no longer present
    const accessoriesToRemove = this.accessories.filter(accessory =>
      !this.discoveredAccessoryUUIDs.includes(accessory.UUID),
    );

    for (const accessory of accessoriesToRemove) {
      this.log.info('Removing existing accessory from cache:', accessory.displayName);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      // Remove from our tracking array
      const index = this.accessories.indexOf(accessory);
      if (index > -1) {
        this.accessories.splice(index, 1);
      }
    }
  }
}
