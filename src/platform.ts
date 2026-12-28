import type { API, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service, Characteristic } from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { SalusSQ610Accessory, SETTLE_TIME } from './platformAccessory';
import type { DeviceWithProps } from './SalusConnect';
import { SalusConnect } from './SalusConnect';

// failed polls in a row until "No Response" is shown
const UNREACHABLE_AFTER = 3;
// polls in a row a thermostat has to be missing until it is removed, that also deletes its room and automations in Apple Home
const REMOVE_AFTER = 10;

// a poll that is triggered by a write waits a bit longer than the values need to settle
const REFRESH_AFTER_WRITE = SETTLE_TIME + 500;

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
  private refreshAt?: number;
  private failedPolls = 0;
  // number of successful polls in a row without the accessory, by accessory UUID
  private readonly missingPolls = new Map<string, number>();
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
    for (const accessory of this.accessories) {
      delete accessory.context.device; // versions before 3.0.0 cached the raw gateway data here
      this.thermostats.set(accessory.UUID, new SalusSQ610Accessory(this, accessory, this.salusConnect));
    }
    this.poll();
  }

  /** Reads all thermostats with a single request and schedules the next poll. */
  async poll() {
    if (!this.salusConnect || this.pollRunning) {
      return;
    }
    clearTimeout(this.pollTimer);
    this.pollRunning = true;
    const readAt = Date.now();
    if (this.refreshAt && this.refreshAt <= readAt) {
      this.refreshAt = undefined;
    }
    try {
      const devices = await this.salusConnect.getDevices();
      if (devices.length === 0) {
        throw new Error('the gateway did not return any thermostats');
      }
      this.failedPolls = 0;
      this.handleDevices(this.salusConnect, devices, readAt);
    } catch (e) {
      this.handleFailedPoll(e);
    } finally {
      this.pollRunning = false;
      this.scheduleNextPoll();
    }
  }

  /** Reads the values again as soon as the gateway had the time to apply a change. */
  refreshAfterWrite() {
    this.refreshAt = Date.now() + REFRESH_AFTER_WRITE;
    if (!this.pollRunning) {
      this.scheduleNextPoll();
    }
  }

  private scheduleNextPoll() {
    clearTimeout(this.pollTimer);
    if (this.stopped) {
      return;
    }
    const refreshTime = (this.config.refreshTime ?? 15) * 1000;
    const delay = this.refreshAt ? Math.min(refreshTime, Math.max(0, this.refreshAt - Date.now())) : refreshTime;
    this.pollTimer = setTimeout(() => this.poll(), delay);
  }

  private handleFailedPoll(e: unknown) {
    this.failedPolls++;
    // log an ongoing outage only once
    const level = this.failedPolls === 1 ? 'error' : 'debug';
    this.log[level](`Could not load the devices: ${e instanceof Error ? e.message : e}`);
    this.log.debug(e instanceof Error ? `${e.stack}` : String(e));
    if (this.failedPolls >= UNREACHABLE_AFTER) {
      this.thermostats.forEach(thermostat => thermostat.setUnreachable('no data from the gateway'));
    }
  }

  private handleDevices(salusConnect: SalusConnect, devices: DeviceWithProps[], readAt: number) {
    for (const device of devices) {
      const uuid = this.uuidOf(device);
      const { deviceName } = device.device;
      this.missingPolls.delete(uuid);
      const accessory = this.accessories.find(accessory => accessory.UUID === uuid);
      if (!accessory) {
        this.addAccessory(salusConnect, uuid, device, readAt);
        continue;
      }
      if (accessory.displayName !== deviceName) {
        accessory.updateDisplayName(deviceName);
        this.api.updatePlatformAccessories([accessory]);
      }
      this.thermostats.get(uuid)?.update(device, readAt);
    }

    const presentUUIDs = new Set(devices.map(device => this.uuidOf(device)));
    for (const accessory of this.accessories.filter(accessory => !presentUUIDs.has(accessory.UUID))) {
      this.handleMissingAccessory(accessory);
    }
  }

  private uuidOf(device: DeviceWithProps) {
    return this.api.hap.uuid.generate(device.device.uniID);
  }

  private addAccessory(salusConnect: SalusConnect, uuid: string, device: DeviceWithProps, readAt: number) {
    this.log.info('Adding new accessory:', device.device.deviceName);
    const accessory = new this.api.platformAccessory(device.device.deviceName, uuid);
    const thermostat = new SalusSQ610Accessory(this, accessory, salusConnect);
    thermostat.update(device, readAt);
    this.thermostats.set(uuid, thermostat);
    this.accessories.push(accessory);
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
  }

  /** The gateway sometimes sends incomplete lists, so an accessory is only removed if it is missing for a while. */
  private handleMissingAccessory(accessory: PlatformAccessory) {
    const missing = (this.missingPolls.get(accessory.UUID) ?? 0) + 1;
    this.missingPolls.set(accessory.UUID, missing);
    if (missing >= REMOVE_AFTER) {
      this.removeAccessory(accessory);
    } else if (missing >= UNREACHABLE_AFTER) {
      this.thermostats.get(accessory.UUID)?.setUnreachable('it is missing in the data of the gateway');
    }
  }

  private removeAccessory(accessory: PlatformAccessory) {
    this.log.info('Removing accessory that is no longer present:', accessory.displayName);
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.accessories.splice(this.accessories.indexOf(accessory), 1);
    this.thermostats.delete(accessory.UUID);
    this.missingPolls.delete(accessory.UUID);
  }
}
