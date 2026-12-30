import { thermostat } from './helpers/devices';
import { TestPlatform, hap, uuidOf } from './helpers/testPlatform';

const { TargetHeatingCoolingState, TargetTemperature } = hap.Characteristic;
const { OFF, HEAT, COOL, AUTO } = TargetHeatingCoolingState;
const { INVALID_VALUE_IN_REQUEST, NOT_ALLOWED_IN_CURRENT_STATE, SERVICE_COMMUNICATION_FAILURE } = hap.HAPStatus;

let test: TestPlatform;
let now: number;
beforeEach(() => {
  test = new TestPlatform();
  now = Date.now();
  jest.spyOn(Date, 'now').mockImplementation(() => now);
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

describe('switching off', () => {
  it.each([['heating', 4, HEAT], ['cooling', 3, COOL]])('sets standby (%s)', async (_, SystemMode, active) => {
    const device = await launchWith({ SystemMode });
    expect(test.characteristic(device, TargetHeatingCoolingState).props.validValues).toEqual([OFF, active]);
    await test.write(device, TargetHeatingCoolingState, OFF);
    expect(test.gateway.writes).toEqual([{ SetHoldType: 7 }]);
    expect(await test.read(device, TargetTemperature)).toBe(5);

    // the gateway still returns old values
    await test.poll();
    expect(await test.read(device, TargetHeatingCoolingState)).toBe(OFF);
    expect(await test.read(device, TargetTemperature)).toBe(5);
  });

  it('does nothing if it is already off', async () => {
    const device = await launchWith({ HoldType: 7 });
    await test.write(device, TargetHeatingCoolingState, OFF);
    expect(test.gateway.writes).toEqual([]);
  });
});

describe('switching on', () => {
  it.each([0, 1])('returns to the schedule (hold type %i before)', async (HoldType) => {
    const device = await launchWith({ HoldType, HeatingSetpoint_x100: 2150 });
    Object.assign(device.sIT600TH, { HoldType: 7, HeatingSetpoint_x100: 500, CoolingSetpoint_x100: 500 });
    await test.poll();
    await test.write(device, TargetHeatingCoolingState, HEAT);
    expect(test.gateway.writes).toEqual([{ SetHoldType: 0 }]);
    expect(await test.read(device, TargetHeatingCoolingState)).toBe(HEAT);

    // the setpoint of the schedule is shown as soon as the gateway knows it
    Object.assign(device.sIT600TH, { HoldType: 0, HeatingSetpoint_x100: 1800 });
    now += 5_500;
    await test.poll();
    expect(await test.read(device, TargetTemperature)).toBe(18);
  });

  it('restores a permanent hold, also after a restart', async () => {
    const device = await launchWith({ HoldType: 2, HeatingSetpoint_x100: 2150 });
    const { context } = test.platform.accessories[0];
    expect(context.permanentHold).toEqual({ systemMode: 4, setpoint: 2150 });
    await test.teardown();

    test = new TestPlatform();
    Object.assign(device.sIT600TH, { HoldType: 7, HeatingSetpoint_x100: 500, CoolingSetpoint_x100: 500 });
    await test.setup([device]);
    test.addCachedAccessory('Room 1', uuidOf(device)).context = JSON.parse(JSON.stringify(context));
    await test.launch();
    await test.write(device, TargetHeatingCoolingState, HEAT);
    expect(test.gateway.writes).toEqual([{ SetHoldType: 2 }, { SetHeatingSetpoint_x100: 2150 }]);
    expect(await test.read(device, TargetTemperature)).toBe(21.5);
  });

  it('returns to the schedule if the wiring center was switched in standby', async () => {
    const device = await launchWith({ HoldType: 2, HeatingSetpoint_x100: 2150 });
    Object.assign(device.sIT600TH, { HoldType: 7, SystemMode: 3 });
    await test.poll();
    await test.write(device, TargetHeatingCoolingState, COOL);
    expect(test.gateway.writes).toEqual([{ SetHoldType: 0 }]);
  });

  it('restores a temperature that was set right before switching off', async () => {
    const device = await launchWith({ HoldType: 2, HeatingSetpoint_x100: 2150 });
    await test.write(device, TargetTemperature, 23);
    await test.write(device, TargetHeatingCoolingState, OFF);
    await test.write(device, TargetHeatingCoolingState, HEAT);
    expect(test.gateway.writes.slice(2)).toEqual([{ SetHoldType: 2 }, { SetHeatingSetpoint_x100: 2300 }]);
  });

  it('restores both setpoints of a permanent hold in auto mode', async () => {
    const device = await launchWith({ SystemMode: 1, HoldType: 2, HeatingSetpoint_x100: 2000, CoolingSetpoint_x100: 2600 });
    await test.write(device, TargetHeatingCoolingState, OFF);
    await test.write(device, TargetHeatingCoolingState, AUTO);
    expect(test.gateway.writes.slice(1)).toEqual([
      { SetHoldType: 2 }, { SetAutoCoolingSetpoint_x100: 2600 }, { SetAutoHeatingSetpoint_x100: 2000 },
    ]);
  });

  it.each([0, 1, 2])('does nothing if it is already on (hold type %i)', async (HoldType) => {
    const device = await launchWith({ HoldType });
    await test.write(device, TargetHeatingCoolingState, HEAT);
    expect(test.gateway.writes).toEqual([]);
  });

  it('accepts a temperature right afterwards', async () => {
    const device = await launchWith({ HoldType: 7 });
    await test.write(device, TargetHeatingCoolingState, HEAT);
    await test.write(device, TargetTemperature, 22);
    expect(test.gateway.writes).toEqual([{ SetHoldType: 0 }, { SetHeatingSetpoint_x100: 2200 }]);
  });

  it('is done before the temperature if a scene sets both', async () => {
    const device = await launchWith({ HoldType: 7 });
    await Promise.all([test.write(device, TargetTemperature, 22), test.write(device, TargetHeatingCoolingState, HEAT)]);
    expect(test.gateway.writes).toEqual([{ SetHoldType: 0 }, { SetHeatingSetpoint_x100: 2200 }]);
  });
});

describe('failures', () => {
  it('rejects the mode that is not selected by the wiring center', async () => {
    const device = await launchWith({ SystemMode: 3 });
    await expect(test.write(device, TargetHeatingCoolingState, HEAT)).rejects.toBe(INVALID_VALUE_IN_REQUEST);
    expect(test.gateway.writes).toEqual([]);
  });

  it('follows the switch of the wiring center without a warning', async () => {
    const warn = jest.spyOn(console, 'warn');
    const device = await launchWith({ SystemMode: 4 });
    device.sIT600TH.SystemMode = 3;
    await test.poll();
    expect(test.characteristic(device, TargetHeatingCoolingState).props.validValues).toEqual([OFF, COOL]);
    expect(await test.read(device, TargetHeatingCoolingState)).toBe(COOL);
    expect(warn).not.toHaveBeenCalled();
  });

  it('can not be switched on if the system is off', async () => {
    const device = await launchWith({ SystemMode: 0 });
    expect(test.characteristic(device, TargetHeatingCoolingState).props.validValues).toEqual([OFF]);
    await expect(test.write(device, TargetTemperature, 20)).rejects.toBe(NOT_ALLOWED_IN_CURRENT_STATE);
  });

  it('reports a failed write and shows the real state again', async () => {
    const device = await launchWith({});
    test.gateway.failNext = 2;
    await expect(test.write(device, TargetHeatingCoolingState, OFF)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);
    await test.poll();
    expect(await test.read(device, TargetHeatingCoolingState)).toBe(HEAT);
  });

  describe('while a permanent hold is restored', () => {
    let device: ReturnType<typeof thermostat>;
    beforeEach(async () => {
      device = await launchWith({ HoldType: 2, HeatingSetpoint_x100: 2150 });
      Object.assign(device.sIT600TH, { HoldType: 7, HeatingSetpoint_x100: 500, CoolingSetpoint_x100: 500 });
      await test.poll();
    });
    const hold = () => test.platform.accessories[0].context.permanentHold;

    it('returns to standby', async () => {
      test.gateway.failWrite = values => 'SetHeatingSetpoint_x100' in values;
      await expect(test.write(device, TargetHeatingCoolingState, HEAT)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);
      expect(test.gateway.writes.at(-1)).toEqual({ SetHoldType: 7 });
      expect(hold()).toEqual({ systemMode: 4, setpoint: 2150 });
      await new Promise(resolve => setImmediate(resolve));
      expect(await test.read(device, TargetHeatingCoolingState)).toBe(OFF);
    });

    it('keeps the hold and can be tried again if that fails too', async () => {
      test.gateway.failWrite = values => values.SetHoldType !== 2;
      await expect(test.write(device, TargetHeatingCoolingState, HEAT)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);
      device.sIT600TH.HoldType = 2; // with the frost protection temperature
      now += 5_500;
      await test.poll();
      expect(await test.read(device, TargetHeatingCoolingState)).toBe(HEAT);
      expect(await test.read(device, TargetTemperature)).toBe(5);
      expect(hold()).toEqual({ systemMode: 4, setpoint: 2150 });

      test.gateway.failWrite = undefined;
      test.gateway.requests.length = 0;
      await test.write(device, TargetHeatingCoolingState, HEAT);
      expect(test.gateway.writes).toEqual([{ SetHoldType: 2 }, { SetHeatingSetpoint_x100: 2150 }]);
      expect(await test.read(device, TargetTemperature)).toBe(21.5);
    });
  });

  it('still ignores old values of an earlier change after a failure', async () => {
    const device = await launchWith({});
    await test.write(device, TargetHeatingCoolingState, OFF);
    test.gateway.failNext = 2;
    await expect(test.write(device, TargetHeatingCoolingState, HEAT)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);
    now += 5_500;
    await test.poll(); // the gateway still returns that it is on
    expect(await test.read(device, TargetHeatingCoolingState)).toBe(OFF);
  });

  it('fails for an offline thermostat', async () => {
    const device = await launchWith({}, { online: 0 });
    await expect(test.write(device, TargetHeatingCoolingState, OFF)).rejects.toBe(SERVICE_COMMUNICATION_FAILURE);
    expect(test.gateway.writes).toEqual([]);
  });
});
