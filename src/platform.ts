import type { API, DynamicPlatformPlugin, Logger, MatterAccessory, PlatformAccessory, PlatformConfig } from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { HumidityMatterAccessory, ThermostatMatterAccessory } from './matterAccessory';
import { SalusSQ610Accessory } from './platformAccessory';
import { Thermostat } from './Thermostat';
import type { DeviceWithProps } from './SalusConnect';
import { SalusConnect } from './SalusConnect';

const DEFAULT_REFRESH_TIME = 30; // seconds
const MIN_REFRESH_TIME = 15; // seconds

// failed polls in a row until "No Response" is shown
const UNREACHABLE_AFTER = 3;
// polls in a row a thermostat has to be missing until it is removed, that also deletes its room and automations in Apple Home
const REMOVE_AFTER = 10;

/**
 * HomebridgePlatform
 * This class is the main constructor for your plugin, this is where you should
 * parse the user config and discover/register accessories with Homebridge.
 */
export class SalusSQ610HomebridgePlatform implements DynamicPlatformPlugin {
  private readonly ip_address: string;
  private readonly eu_id: string;
  private readonly refreshTime: number;
  private readonly thermostatModels: string[];

  // this is used to track restored cached accessories
  public readonly accessories: PlatformAccessory[] = [];
  // thermostats by accessory UUID
  private readonly thermostats = new Map<string, Thermostat>();

  // Matter accessories of the last run, by accessory UUID. They are kept until the thermostat is gone for good.
  private readonly cachedMatterUUIDs = new Set<string>();
  private readonly matterAccessories = new Map<string, (ThermostatMatterAccessory | HumidityMatterAccessory)[]>();

  private salusConnect?: SalusConnect;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private pollRunning = false;
  // times of additional polls after a write
  private refreshAt: number[] = [];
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
    this.ip_address = String(this.config.ip_address ?? '').trim();
    this.eu_id = String(this.config.eu_id ?? '').trim();
    this.refreshTime = this.getRefreshTime();
    this.thermostatModels = ['SQ610', 'IT600THERM'];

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

  /** Only called if Matter is enabled for the bridge. */
  configureMatterAccessory(accessory: MatterAccessory) {
    this.log.info('Loading Matter accessory from cache:', accessory.displayName);
    this.cachedMatterUUIDs.add(accessory.UUID);
  }

  private getRefreshTime(): number {
    const configured = Number(this.config.refreshTime ?? DEFAULT_REFRESH_TIME);
    if (Number.isNaN(configured)) {
      this.log.warn(`Invalid refresh time, using ${DEFAULT_REFRESH_TIME}s.`);
      return DEFAULT_REFRESH_TIME;
    }
    if (configured < MIN_REFRESH_TIME) {
      this.log.warn(`The refresh time has to be at least ${MIN_REFRESH_TIME}s.`);
      return MIN_REFRESH_TIME;
    }
    return configured;
  }

  private start() {
    if (!this.ip_address) {
      this.log.error('Missing ip address, please configure the plugin correctly.');
      return;
    }
    if (!this.eu_id) {
      this.log.error('Missing eu_id, please enter the EUID from the bottom side of the gateway in the plugin settings.');
      return;
    }
    if (!/^[0-9a-f]{16}$/i.test(this.eu_id)) {
      this.log.warn('The eu_id usually has 16 characters (0-9 and A-F), please check it if the connection fails.');
    }
    this.salusConnect = new SalusConnect({
      ip_address: this.ip_address,
      eu_id: this.eu_id,
      log: this.log,
      thermostatModels: this.thermostatModels,
    });
    for (const accessory of this.accessories) {
      delete accessory.context.device; // versions before 3.0.0 cached the raw gateway data here
      this.addThermostat(this.salusConnect, accessory);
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
    this.refreshAt = this.refreshAt.filter(time => time > readAt);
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

  /** Requests additional polls after the given times in ms, they replace the ones of an earlier write. */
  private refreshAfter(...delays: number[]) {
    // a bit later, so the values that are read then count as settled
    this.refreshAt = delays.map(delay => Date.now() + delay + 500);
    if (!this.pollRunning) {
      this.scheduleNextPoll();
    }
  }

  private scheduleNextPoll() {
    clearTimeout(this.pollTimer);
    if (this.stopped) {
      return;
    }
    const refreshTime = this.refreshTime * 1000;
    const delay = Math.max(0, Math.min(refreshTime, ...this.refreshAt.map(time => time - Date.now())));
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
      try {
        this.handleDevice(salusConnect, device, readAt);
      } catch (e) {
        // must not stop the updates of the other thermostats
        this.log.error(`Could not update ${device.device.deviceName}: ${e instanceof Error ? e.message : e}`);
      }
    }

    const presentUUIDs = new Set(devices.map(device => this.uuidOf(device)));
    for (const accessory of this.accessories.filter(accessory => !presentUUIDs.has(accessory.UUID))) {
      this.handleMissingAccessory(accessory);
    }
  }

  private handleDevice(salusConnect: SalusConnect, device: DeviceWithProps, readAt: number) {
    const uuid = this.uuidOf(device);
    const { deviceName } = device.device;
    this.missingPolls.delete(uuid);
    const accessory = this.accessories.find(accessory => accessory.UUID === uuid);
    if (!accessory) {
      this.addAccessory(salusConnect, uuid, device, readAt);
      return;
    }
    if (accessory.displayName !== deviceName) {
      accessory.updateDisplayName(deviceName);
      this.api.updatePlatformAccessories([accessory]);
    }
    this.thermostats.get(uuid)?.update(device, readAt);
  }

  private uuidOf(device: DeviceWithProps) {
    return this.api.hap.uuid.generate(device.device.uniID);
  }

  private addAccessory(salusConnect: SalusConnect, uuid: string, device: DeviceWithProps, readAt: number) {
    this.log.info('Adding new accessory:', device.device.deviceName);
    const accessory = new this.api.platformAccessory(device.device.deviceName, uuid);
    this.addThermostat(salusConnect, accessory).update(device, readAt);
    this.accessories.push(accessory);
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
  }

  private addThermostat(salusConnect: SalusConnect, accessory: PlatformAccessory): Thermostat {
    const thermostat = new Thermostat({
      name: accessory.displayName,
      log: this.log,
      salusConnect,
      refreshAfter: (...delays) => this.refreshAfter(...delays),
      permanentHold: accessory.context.permanentHold,
      onPermanentHoldChange: hold => {
        accessory.context.permanentHold = hold;
        this.api.updatePlatformAccessories([accessory]);
      },
    });
    thermostat.views.push(new SalusSQ610Accessory(this.api, accessory, thermostat));
    if (this.api.matter) {
      const { UUID } = accessory;
      const humidityUUID = this.api.hap.uuid.generate(`${UUID}-humidity`);
      const matterAccessories = [
        new ThermostatMatterAccessory(this.api.matter, this.log, UUID, this.cachedMatterUUIDs.has(UUID), thermostat),
        new HumidityMatterAccessory(this.api.matter, this.log, humidityUUID, this.cachedMatterUUIDs.has(humidityUUID)),
      ];
      thermostat.views.push(...matterAccessories);
      this.matterAccessories.set(UUID, matterAccessories);
    }
    this.thermostats.set(accessory.UUID, thermostat);
    return thermostat;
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
    this.matterAccessories.get(accessory.UUID)?.forEach(matterAccessory => matterAccessory.remove());
    this.matterAccessories.delete(accessory.UUID);
    this.missingPolls.delete(accessory.UUID);
  }
}
