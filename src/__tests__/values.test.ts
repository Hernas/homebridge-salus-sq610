import { thermostat } from './helpers/devices';
import { TestPlatform, hap } from './helpers/testPlatform';

const {
  CurrentHeatingCoolingState, CurrentTemperature, FirmwareRevision, SerialNumber, StatusLowBattery,
  TargetHeatingCoolingState, TargetTemperature,
} = hap.Characteristic;
const { AccessoryInformation, Battery } = hap.Service;

let test: TestPlatform;
beforeEach(() => {
  test = new TestPlatform();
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

describe('modes', () => {
  it('shows heating', async () => {
    const device = await launchWith({ SystemMode: 4, RunningState: 1, HeatingSetpoint_x100: 2150, CoolingSetpoint_x100: 2600 });
    expect(await test.read(device, TargetHeatingCoolingState)).toBe(TargetHeatingCoolingState.HEAT);
    expect(await test.read(device, CurrentHeatingCoolingState)).toBe(CurrentHeatingCoolingState.HEAT);
    expect(await test.read(device, TargetTemperature)).toBe(21.5);
    expect(test.characteristic(device, TargetTemperature).props).toMatchObject({ minValue: 5, maxValue: 35 });
  });

  it('shows cooling', async () => {
    const device = await launchWith({ SystemMode: 3, RunningState: 2, HeatingSetpoint_x100: 1800, CoolingSetpoint_x100: 3600 });
    expect(await test.read(device, TargetHeatingCoolingState)).toBe(TargetHeatingCoolingState.COOL);
    expect(await test.read(device, CurrentHeatingCoolingState)).toBe(CurrentHeatingCoolingState.COOL);
    expect(await test.read(device, TargetTemperature)).toBe(36);
    expect(test.characteristic(device, TargetTemperature).props).toMatchObject({ minValue: 5, maxValue: 40 });
  });

  it('follows the switch between cooling and heating', async () => {
    const device = await launchWith({ SystemMode: 3, CoolingSetpoint_x100: 3800 });
    Object.assign(device.sIT600TH, { SystemMode: 4, HeatingSetpoint_x100: 1800 });
    await test.poll();
    expect(await test.read(device, TargetHeatingCoolingState)).toBe(TargetHeatingCoolingState.HEAT);
    expect(await test.read(device, TargetTemperature)).toBe(18);
    expect(test.characteristic(device, TargetTemperature).props.maxValue).toBe(35);
  });

  it('shows standby with the frost protection temperature', async () => {
    const device = await launchWith({ HoldType: 7, HeatingSetpoint_x100: 500, CoolingSetpoint_x100: 500, MinHeatSetpoint_x100: 700 });
    expect(await test.read(device, TargetHeatingCoolingState)).toBe(TargetHeatingCoolingState.OFF);
    expect(await test.read(device, CurrentHeatingCoolingState)).toBe(CurrentHeatingCoolingState.OFF);
    expect(await test.read(device, TargetTemperature)).toBe(5);
  });

  it('does not allow Apple Home to change the mode', async () => {
    const device = await launchWith({});
    expect(test.characteristic(device, TargetHeatingCoolingState).props.perms).not.toContain(hap.Perms.PAIRED_WRITE);
  });

  it('shows 0 °C', async () => {
    const device = await launchWith({ LocalTemperature_x100: 0 });
    expect(await test.read(device, CurrentTemperature)).toBe(0);
  });
});

describe('battery', () => {
  const { BATTERY_LEVEL_LOW, BATTERY_LEVEL_NORMAL } = StatusLowBattery;

  it.each([
    [5, 0, BATTERY_LEVEL_NORMAL],
    [2, 0, BATTERY_LEVEL_NORMAL],
    [1, 0, BATTERY_LEVEL_LOW],
    [0, 0, BATTERY_LEVEL_LOW],
    [3, 1, BATTERY_LEVEL_LOW],
  ])('level %i with Error32 = %i', async (BatteryLevel, Error32, expected) => {
    const device = await launchWith({ BatteryLevel, Error32 });
    expect(await test.read(device, StatusLowBattery, Battery)).toBe(expected);
  });

  it('is not shown for wired models', async () => {
    await launchWith({}, { model: 'SQ610' });
    expect(test.platform.accessories[0].getService(Battery)).toBeUndefined();
  });
});

describe('after a write', () => {
  it('ignores the old setpoint for 10s but takes over other values', async () => {
    const device = await launchWith({});
    await test.write(device, TargetTemperature, 21);
    device.sIT600TH.LocalTemperature_x100 = 1900;
    await test.poll();
    expect(await test.read(device, TargetTemperature)).toBe(21);
    expect(await test.read(device, CurrentTemperature)).toBe(19);

    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 10_500);
    await test.poll();
    expect(await test.read(device, TargetTemperature)).toBe(18);
  });

  it('reads the values again after about 10s', async () => {
    const device = await launchWith({});
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    await test.write(device, TargetTemperature, 21);
    const delays = setTimeoutSpy.mock.calls.map(([, delay]) => delay!);
    expect(delays.some(delay => delay > 10_000 && delay <= 10_500)).toBe(true);
  });
});

describe('accessory information', () => {
  it('shows serial number and firmware', async () => {
    const device = await launchWith({});
    expect(await test.read(device, SerialNumber, AccessoryInformation)).toBe('001e5e0900000001');
    expect(await test.read(device, FirmwareRevision, AccessoryInformation)).toBe('47');
  });

  it('logs error codes once', async () => {
    const device = await launchWith({ Error01: 1, Error32: 1 });
    await test.poll();
    expect(test.log.warn.mock.calls).toEqual([['[Room 1] reports: Error01, Error32 (battery low)']]);
    Object.assign(device.sIT600TH, { Error01: 0, Error32: 0 });
    await test.poll();
    expect(test.log.info).toHaveBeenCalledWith('[Room 1] no longer reports an error');
  });
});
