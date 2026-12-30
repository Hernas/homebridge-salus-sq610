import { thermostat } from './helpers/devices';
import { FakeMatter } from './helpers/FakeMatter';
import { TestPlatform, hap, uuidOf } from './helpers/testPlatform';

const OFF = 0;
const COOL = 3;
const HEAT = 4;
const uuid = uuidOf(thermostat(1));
const humidityUUID = hap.uuid.generate(`${uuid}-humidity`);

let matter: FakeMatter;
let test: TestPlatform;
beforeEach(() => {
  matter = new FakeMatter();
  test = new TestPlatform(matter);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await test.teardown();
});

async function launchWith(values: Record<string, unknown>, options = {}) {
  const device = thermostat(1, values, options);
  await test.setup([device]);
  await test.launch();
  return device;
}

async function pollTimes(count: number) {
  for (let i = 0; i < count; i++) {
    await test.poll();
  }
}

describe('registration', () => {
  it('registers all thermostats without an auto mode', async () => {
    await test.setup([thermostat(1), thermostat(2)]);
    await test.launch();
    expect([...matter.accessories.values()].map(({ displayName, deviceType }) => `${displayName}: ${deviceType.name}`).sort())
      .toEqual(['Room 1: HumiditySensor', 'Room 1: Thermostat', 'Room 2: HumiditySensor', 'Room 2: Thermostat']);
    expect(matter.accessories.get(uuid)).toMatchObject({
      manufacturer: 'Salus',
      model: 'SQ610RFNH(WB)',
      serialNumber: '001e5e0900000001',
      firmwareRevision: '47',
      deviceType: { servers: [['Heating', 'Cooling'], 'relativeHumidityMeasurement'] },
    });
    await test.poll();
    expect(matter.registerPlatformAccessories).toHaveBeenCalledTimes(4);
  });

  it('registers cached accessories again and replaces their old state', async () => {
    const device = thermostat(1);
    matter.restored.set(uuid, { thermostat: { localTemperature: 1500, systemMode: COOL } });
    await test.setup([device]);
    test.addCachedAccessory('Room 1', uuid);
    test.platform.configureMatterAccessory({ UUID: uuid, displayName: 'Room 1' } as never);
    await test.launch();
    expect(matter.registerPlatformAccessories).toHaveBeenCalledTimes(2);
    expect(matter.state(uuid)).toMatchObject({ localTemperature: 2050, systemMode: HEAT });
  });

  it('continues with HomeKit if the registration fails', async () => {
    matter.registerError = new Error('Matter server did not start');
    await launchWith({});
    await pollTimes(2);
    expect(matter.registerPlatformAccessories).toHaveBeenCalledTimes(2);
    expect(test.log.error).toHaveBeenCalledTimes(2);
    expect(test.registered.length).toBe(1);
  });

  it('reports an accessory that Homebridge refused', async () => {
    matter.refuse = true;
    await launchWith({});
    await test.poll();
    expect(test.log.error.mock.calls).toEqual([
      [expect.stringContaining('was not registered')], [expect.stringContaining('was not registered')],
    ]);
    expect(matter.updates).toEqual([]);
  });
});

describe('state', () => {
  it('shows heating', async () => {
    await launchWith({ RunningState: 1, HeatingSetpoint_x100: 2150 });
    expect(matter.state(uuid)).toMatchObject({
      localTemperature: 2050,
      systemMode: HEAT,
      occupiedHeatingSetpoint: 2150,
      minHeatSetpointLimit: 500,
      maxHeatSetpointLimit: 3500,
      maxCoolSetpointLimit: 4000,
      thermostatRunningState: { heat: true, cool: false },
    });
    expect(matter.state(uuid, 'relativeHumidityMeasurement')).toEqual({ measuredValue: 5300 });
  });

  it('shows cooling', async () => {
    await launchWith({ SystemMode: 3, RunningState: 2, HeatingSetpoint_x100: 3800, CoolingSetpoint_x100: 3800 });
    expect(matter.state(uuid)).toMatchObject({
      systemMode: COOL,
      occupiedCoolingSetpoint: 3800,
      occupiedHeatingSetpoint: 3500, // Matter does not allow a value above the limit
      thermostatRunningState: { heat: false, cool: true },
    });
  });

  it('shows standby', async () => {
    await launchWith({ HoldType: 7, HeatingSetpoint_x100: 500, CoolingSetpoint_x100: 500 });
    expect(matter.state(uuid)).toMatchObject({ systemMode: OFF, occupiedHeatingSetpoint: 500 });
  });

  it.each([[4, 0], [1, 1], [0, 1]])('shows battery level %i', async (BatteryLevel, batChargeLevel) => {
    await launchWith({ BatteryLevel });
    expect(matter.state(uuid, 'powerSource')).toMatchObject({ batChargeLevel });
  });

  it('shows the humidity as a sensor', async () => {
    const device = await launchWith({});
    expect(matter.state(humidityUUID, 'relativeHumidityMeasurement')).toEqual({ measuredValue: 5300 });
    device.sIT600TH.SunnySetpoint_x100 = 61;
    await test.poll();
    expect(matter.state(humidityUUID, 'relativeHumidityMeasurement')).toEqual({ measuredValue: 6100 });
    device.sZDOInfo.OnlineStatus_i = 0;
    await test.poll();
    expect(matter.state(humidityUUID, 'bridgedDeviceBasicInformation')).toEqual({ reachable: false });
  });

  it('has no battery and humidity if the device has none', async () => {
    await launchWith({ SunnySetpoint_x100: 0 }, { model: 'SQ610' });
    expect(matter.accessories.has(humidityUUID)).toBe(false);
    expect(Object.keys(matter.accessories.get(uuid).clusters)).toEqual(['thermostat', 'bridgedDeviceBasicInformation']);
  });

  it('leaves out values that were missing when it was registered', async () => {
    const device = await launchWith({ SunnySetpoint_x100: 0, BatteryLevel: undefined });
    Object.assign(device.sIT600TH, { SunnySetpoint_x100: 53, BatteryLevel: 4 });
    await test.poll();
    expect(matter.unknownClusters).toEqual([]);
    expect(matter.state(humidityUUID, 'relativeHumidityMeasurement')).toEqual({ measuredValue: 5300 });
  });

  it('only sends changes', async () => {
    const device = await launchWith({});
    matter.updates.length = 0;
    await test.poll();
    expect(matter.updates).toEqual([]);
    device.sIT600TH.LocalTemperature_x100 = 2100;
    await test.poll();
    expect(matter.updates.map(([, cluster]) => cluster)).toEqual(['thermostat']);
  });

  it('updates the name', async () => {
    const device = await launchWith({});
    device.sZDO.DeviceName = 'Kitchen';
    await test.poll();
    expect(matter.accessories.get(uuid).displayName).toBe('Kitchen');
  });
});

describe('reachability', () => {
  const reachable = () => matter.state(uuid, 'bridgedDeviceBasicInformation')?.reachable;

  it('follows the thermostat', async () => {
    const device = await launchWith({});
    expect(reachable()).toBe(true);
    device.sZDOInfo.OnlineStatus_i = 0;
    await test.poll();
    expect(reachable()).toBe(false);
    device.sZDOInfo.OnlineStatus_i = 1;
    await test.poll();
    expect(reachable()).toBe(false);
    test.advance(15_000);
    matter.failUpdates = 1;
    await test.poll();
    expect(reachable()).toBe(false);
    await test.poll(); // tries it again
    expect(reachable()).toBe(true);
  });

  it('is updated for cached accessories if the gateway is down from the start', async () => {
    matter.restored.set(uuid, { thermostat: {} });
    await test.setup([]);
    test.addCachedAccessory('Room 1', uuid);
    test.platform.configureMatterAccessory({ UUID: uuid, displayName: 'Room 1' } as never);
    await test.launch();
    await pollTimes(2);
    expect(reachable()).toBe(false);
  });

  it('removes a thermostat only after 10 polls without it', async () => {
    await test.setup([thermostat(1), thermostat(2)]);
    await test.launch();
    test.gateway.devices = [thermostat(2)];
    await pollTimes(9);
    expect(matter.unregistered).toEqual([]);
    await test.poll();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(matter.unregistered.sort()).toEqual([uuid, humidityUUID].sort());
  });
});

describe('removal', () => {
  it('also removes an accessory that could not be registered', async () => {
    matter.registerError = new Error('failed');
    await test.setup([thermostat(1), thermostat(2)]);
    await test.launch();
    test.gateway.devices = [thermostat(2)];
    await pollTimes(10);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(matter.unregistered.sort()).toEqual([uuid, humidityUUID].sort());
  });
});

describe('changes', () => {
  it.each([HEAT, COOL])('switches a thermostat in auto mode on again (%i)', async (mode) => {
    await launchWith({ SystemMode: 1 });
    await matter.write(uuid, 'systemMode', OFF);
    await matter.write(uuid, 'systemMode', mode);
    await test.idle();
    expect(test.gateway.writes).toEqual([{ SetHoldType: 7 }, { SetHoldType: 0 }]);
    expect(matter.state(uuid).systemMode).toBe(HEAT);
  });

  it('sets the temperature', async () => {
    await launchWith({});
    await matter.write(uuid, 'occupiedHeatingSetpoint', 2130);
    await test.idle();
    expect(test.gateway.writes).toEqual([{ SetHeatingSetpoint_x100: 2150 }]);
    expect(matter.state(uuid).occupiedHeatingSetpoint).toBe(2150);
  });

  it('switches off and on', async () => {
    await launchWith({});
    await matter.write(uuid, 'systemMode', OFF);
    await matter.write(uuid, 'systemMode', HEAT);
    await test.idle();
    expect(test.gateway.writes).toEqual([{ SetHoldType: 7 }, { SetHoldType: 0 }]);
    expect(matter.state(uuid).systemMode).toBe(HEAT);
  });

  it.each([
    ['the mode the wiring center does not allow', {}, 'systemMode', COOL, HEAT],
    ['the setpoint of the other mode', {}, 'occupiedCoolingSetpoint', 2500, 1800],
    ['the temperature in standby', { HoldType: 7, HeatingSetpoint_x100: 500 }, 'occupiedHeatingSetpoint', 2000, 500],
  ])('puts back %s', async (_, values, attribute, value, old) => {
    await launchWith(values);
    await matter.write(uuid, attribute, value);
    expect(matter.state(uuid)[attribute]).toBe(old);
    await test.poll();
    expect(matter.state(uuid)[attribute]).toBe(old);
    expect(test.gateway.writes).toEqual([]);
  });

  it('puts the value back if the gateway is not reachable', async () => {
    await launchWith({});
    test.gateway.failNext = 2;
    await matter.write(uuid, 'occupiedHeatingSetpoint', 2200);
    expect(matter.state(uuid).occupiedHeatingSetpoint).toBe(1800);
  });
});
