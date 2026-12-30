/* eslint-disable @typescript-eslint/no-explicit-any */
import * as hap from '@homebridge/hap-nodejs';
import type { API, Logger, PlatformAccessory, PlatformConfig } from 'homebridge';
// not exported by homebridge, but the real class is worth more than a mock
import { PlatformAccessory as RealPlatformAccessory } from '../../../node_modules/homebridge/dist/platformAccessory.js';
import { SalusSQ610HomebridgePlatform } from '../../platform';
import { PLATFORM_NAME } from '../../settings';
import { EU_ID, FakeGateway } from './FakeGateway';
import type { FakeMatter } from './FakeMatter';

export { hap };

export const uuidOf = (device: any) => hap.uuid.generate(device.data.UniID);

/** Runs the platform against a fake gateway with the real HAP services. Polls are triggered by the tests. */
export class TestPlatform {
  public readonly gateway = new FakeGateway();

  /** Matter is disabled for the bridge if there is no `matter`. */
  constructor(matter?: FakeMatter) {
    this.api.matter = matter;
  }

  public readonly registered: PlatformAccessory[] = [];
  public readonly unregistered: PlatformAccessory[] = [];
  public readonly log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  public platform!: SalusSQ610HomebridgePlatform;
  private readonly listeners: Record<string, () => void> = {};
  private port = 0;

  private readonly api = {
    hap,
    matter: undefined as FakeMatter | undefined,
    platformAccessory: RealPlatformAccessory,
    on: (event: string, listener: () => void) => {
      this.listeners[event] = listener;
    },
    registerPlatformAccessories: (_plugin: string, _platform: string, accessories: PlatformAccessory[]) => {
      this.registered.push(...accessories);
    },
    unregisterPlatformAccessories: (_plugin: string, _platform: string, accessories: PlatformAccessory[]) => {
      this.unregistered.push(...accessories);
    },
    updatePlatformAccessories: jest.fn(),
  };

  async setup(devices: any[], config: Record<string, unknown> = {}) {
    this.port = await this.gateway.start();
    this.gateway.devices = devices;
    this.platform = new SalusSQ610HomebridgePlatform(
      this.log as unknown as Logger,
      { platform: PLATFORM_NAME, ip_address: `127.0.0.1:${this.port}`, eu_id: EU_ID, refreshTime: 3600, ...config } as PlatformConfig,
      this.api as unknown as API,
    );
  }

  addCachedAccessory(name: string, uuid: string): PlatformAccessory {
    const accessory = new RealPlatformAccessory(name, uuid) as unknown as PlatformAccessory;
    this.platform.configureAccessory(accessory);
    return accessory;
  }

  /** Starts the platform and waits for the first poll. */
  async launch() {
    this.listeners.didFinishLaunching();
    await this.idle();
  }

  async poll() {
    await this.platform.poll();
    await this.idle();
  }

  /** Lets the clock of the platform go on, timers are not affected. */
  advance(ms: number) {
    const now = Date.now() + ms;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  }

  /** Waits for the running poll and the Matter calls it caused. */
  async idle() {
    while ((this.platform as any).pollRunning) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await Promise.all([...(this.platform as any).matterAccessories.values()].flat().map(accessory => accessory.idle()));
  }

  async teardown() {
    this.listeners.shutdown?.();
    await this.gateway.stop();
  }

  characteristic(device: any, type: any, service: any = hap.Service.Thermostat) {
    const accessory = this.platform.accessories.find(accessory => accessory.UUID === uuidOf(device))!;
    return accessory.getService(service)!.getCharacteristic(type);
  }

  /** Reads a value the way Apple Home does, rejects with the HAP status if there is no response. */
  read(device: any, type: any, service?: any) {
    return this.characteristic(device, type, service).handleGetRequest();
  }

  /** Writes a value the way Apple Home does. */
  write(device: any, type: any, value: any) {
    return this.characteristic(device, type).handleSetRequest(value, {} as any);
  }
}
