import { thermostat } from './helpers/devices';
import { TestPlatform, hap, uuidOf } from './helpers/testPlatform';

const { CurrentTemperature, TargetTemperature, TemperatureDisplayUnits } = hap.Characteristic;
const { SERVICE_COMMUNICATION_FAILURE, NOT_ALLOWED_IN_CURRENT_STATE } = hap.HAPStatus;

let test: TestPlatform;
beforeEach(() => {
  test = new TestPlatform();
});
afterEach(async () => {
  jest.restoreAllMocks();
  await test.teardown();
});

async function pollTimes(count: number) {
  for (let i = 0; i < count; i++) {
    await test.poll();
  }
}

describe('no response', () => {
  it('is shown for an offline thermostat until there are fresh values', async () => {
    const device = thermostat(1);
    await test.setup([device, thermostat(2)]);
    await test.launch();

    device.sZDOInfo.OnlineStatus_i = 0;
    await test.poll();
    await expect(test.read(device, CurrentTemperature)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);
    expect(await test.read(thermostat(2), CurrentTemperature)).toBe(20.5);

    // back online, but the values are still the old ones
    device.sZDOInfo.OnlineStatus_i = 1;
    await test.poll();
    await expect(test.read(device, CurrentTemperature)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);

    // also if another thermostat causes a poll right after that
    test.advance(5_000);
    await test.poll();
    await expect(test.read(device, CurrentTemperature)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);

    device.sIT600TH.LocalTemperature_x100 = 1950;
    test.advance(10_000);
    await test.poll();
    expect(await test.read(device, CurrentTemperature)).toBe(19.5);
    // is never part of the gateway data
    expect(await test.read(device, TemperatureDisplayUnits)).toBe(TemperatureDisplayUnits.CELSIUS);
  });

  it('is shown after 3 failed polls in a row', async () => {
    await test.setup([thermostat(1)]);
    await test.launch();
    test.gateway.httpStatus = 500;
    await pollTimes(2);
    expect(await test.read(thermostat(1), CurrentTemperature)).toBe(20.5);
    await test.poll();
    await expect(test.read(thermostat(1), CurrentTemperature)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);
    expect(test.log.error).toHaveBeenCalledTimes(1);

    test.gateway.httpStatus = 200;
    await test.poll();
    test.advance(15_000);
    await test.poll();
    expect(await test.read(thermostat(1), CurrentTemperature)).toBe(20.5);
  });

  it('is shown for cached thermostats if the gateway is down from the start', async () => {
    await test.setup([]);
    test.addCachedAccessory('Room 1', uuidOf(thermostat(1)));
    test.gateway.httpStatus = 500;
    await test.launch();
    await pollTimes(2);
    await expect(test.read(thermostat(1), CurrentTemperature)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);
  });
});

describe('missing thermostats', () => {
  it('are kept if the list is empty', async () => {
    await test.setup([thermostat(1)]);
    await test.launch();
    test.gateway.devices = [];
    await pollTimes(15);
    expect(test.unregistered.length).toBe(0);
  });

  it('are kept if they are missing once', async () => {
    await test.setup([thermostat(1), thermostat(2)]);
    await test.launch();
    test.gateway.devices = [thermostat(1)];
    await pollTimes(9);
    test.gateway.devices = [thermostat(1), thermostat(2)];
    await test.poll();
    test.gateway.devices = [thermostat(1)];
    await pollTimes(9);
    expect(test.unregistered.length).toBe(0);
  });

  it('are removed after 10 polls in a row and can come back', async () => {
    await test.setup([thermostat(1)]);
    const cached = test.addCachedAccessory('Old room', uuidOf(thermostat(2)));
    await test.launch();
    await pollTimes(8);
    expect(test.unregistered.length).toBe(0);
    await test.poll();
    expect(test.unregistered).toEqual([cached]);

    test.gateway.devices = [thermostat(1), thermostat(2)];
    await test.poll();
    expect(test.registered.map(accessory => accessory.displayName)).toEqual(['Room 1', 'Room 2']);
  });
});

describe('setting the temperature', () => {
  it.each([
    ['heating', { SystemMode: 4 }, [{ SetHeatingSetpoint_x100: 2150 }]],
    ['cooling', { SystemMode: 3 }, [{ SetCoolingSetpoint_x100: 2150 }]],
    ['auto', { SystemMode: 1 }, [{ SetAutoCoolingSetpoint_x100: 2150 }, { SetAutoHeatingSetpoint_x100: 2150 }]],
    ['temporary hold', { HoldType: 1 }, [{ SetHeatingSetpoint_x100: 2150 }]],
  ])('writes the setpoint of the current mode (%s)', async (_, values, writes) => {
    await test.setup([thermostat(1, values)]);
    await test.launch();
    await test.write(thermostat(1), TargetTemperature, 21.5);
    expect(test.gateway.writes).toEqual(writes);
  });

  it.each([
    ['standby', { HoldType: 7 }],
    ['off', { SystemMode: 0 }],
  ])('is rejected in %s', async (_, values) => {
    await test.setup([thermostat(1, values)]);
    await test.launch();
    await expect(test.write(thermostat(1), TargetTemperature, 21)).rejects.toBe(NOT_ALLOWED_IN_CURRENT_STATE);
    expect(test.gateway.writes).toEqual([]);
    // the error is only the answer to the write
    await new Promise(resolve => setImmediate(resolve));
    expect(await test.read(thermostat(1), TargetTemperature)).toBe(18);
  });

  it('keeps the order of changes if the first one needs a second attempt', async () => {
    await test.setup([thermostat(1)]);
    await test.launch();
    test.gateway.failNext = 1;
    await Promise.all([test.write(thermostat(1), TargetTemperature, 21), test.write(thermostat(1), TargetTemperature, 22)]);
    expect(test.gateway.writes.map(write => write.SetHeatingSetpoint_x100)).toEqual([2100, 2100, 2200]);
  });

  it('reports a failure after the second attempt', async () => {
    await test.setup([thermostat(1)]);
    await test.launch();
    test.gateway.failNext = 2;
    await expect(test.write(thermostat(1), TargetTemperature, 21)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);
    expect(test.gateway.writes.length).toBe(2);
  });

  it('fails for an offline thermostat', async () => {
    await test.setup([thermostat(1, {}, { online: 0 })]);
    await test.launch();
    await expect(test.write(thermostat(1), TargetTemperature, 21)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);
    expect(test.gateway.writes).toEqual([]);
    await new Promise(resolve => setImmediate(resolve));
    await expect(test.read(thermostat(1), TargetTemperature)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);
  });
});
