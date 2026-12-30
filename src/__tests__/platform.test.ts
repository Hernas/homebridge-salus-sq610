import fs from 'fs';
import { AesCbcProtocol } from '../GatewayProtocol';
import { thermostat, wiringCenter } from './helpers/devices';
import { EU_ID } from './helpers/FakeGateway';
import { TestPlatform, hap, uuidOf } from './helpers/testPlatform';

const { CurrentTemperature } = hap.Characteristic;

let test: TestPlatform;
beforeEach(() => {
  test = new TestPlatform();
});
afterEach(() => test.teardown());

describe('polling', () => {
  it('registers all thermostats of a real gateway response', async () => {
    const response = new AesCbcProtocol(EU_ID).decrypt(fs.readFileSync('./src/__tests__/gw_response'));
    await test.setup(JSON.parse(response).id);
    await test.launch();
    expect(test.registered.length).toBe(10);
    expect(test.registered[0].displayName).toBe('Bad');
  });

  it('ignores other device types', async () => {
    await test.setup([thermostat(1), wiringCenter()]);
    await test.launch();
    expect(test.registered.map(accessory => accessory.displayName)).toEqual(['Room 1']);
  });

  it('reads all thermostats with a single request', async () => {
    const devices = [thermostat(1), thermostat(2), thermostat(3)];
    await test.setup(devices);
    await test.launch();
    expect(test.gateway.reads.length).toBe(1);

    devices[2].sIT600TH.LocalTemperature_x100 = 2210;
    await test.poll();
    expect(test.gateway.reads.length).toBe(2);
    expect(await test.read(devices[2], CurrentTemperature)).toBeCloseTo(22.1);
  });

  it('does not start a poll while another one is running', async () => {
    await test.setup([thermostat(1)]);
    await test.launch();
    await Promise.all([test.poll(), test.poll(), test.poll()]);
    expect(test.gateway.reads.length).toBe(2);
  });

  it('polls again after the refresh time', async () => {
    await test.setup([thermostat(1)]);
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    await test.launch();
    expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 3600 * 1000).length).toBe(1);
    setTimeoutSpy.mockRestore();
  });

  it('registers new thermostats without a restart', async () => {
    await test.setup([thermostat(1)]);
    await test.launch();
    test.gateway.devices.push(thermostat(2));
    await test.poll();
    expect(test.registered.map(accessory => accessory.displayName)).toEqual(['Room 1', 'Room 2']);
    await test.poll();
    expect(test.registered.length).toBe(2);
  });

  it('updates the other thermostats if one fails', async () => {
    const devices = [thermostat(1), thermostat(2)];
    await test.setup(devices);
    await test.launch();
    jest.spyOn(test.platform.accessories[0], 'getService').mockImplementation(() => {
      throw new Error('broken');
    });
    devices[1].sIT600TH.LocalTemperature_x100 = 1900;
    await test.poll();
    expect(await test.read(devices[1], CurrentTemperature)).toBe(19);
    expect(test.log.error).toHaveBeenCalledWith(expect.stringContaining('broken'));
  });

  it('reuses cached accessories', async () => {
    await test.setup([thermostat(1)]);
    test.addCachedAccessory('Room 1', uuidOf(thermostat(1)));
    await test.launch();
    expect(test.registered.length).toBe(0);
    expect(test.unregistered.length).toBe(0);
    expect(await test.read(thermostat(1), CurrentTemperature)).toBe(20.5);
  });
});

describe('configuration', () => {
  it.each([
    [undefined, 30],
    [60, 60],
    [5, 15],
    ['abc', 30],
  ])('refresh time %s is used as %is', async (refreshTime, expected) => {
    await test.setup([thermostat(1)], { refreshTime });
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    await test.launch();
    expect(setTimeoutSpy.mock.calls.map(([, delay]) => delay)).toContain(expected * 1000);
    setTimeoutSpy.mockRestore();
  });

  it('trims the eu_id', async () => {
    await test.setup([thermostat(1)], { eu_id: ` ${EU_ID}\n` });
    await test.launch();
    expect(test.registered.length).toBe(1);
  });

  it.each([undefined, '', '  '])('reports a missing eu_id (%j)', async (eu_id) => {
    await test.setup([thermostat(1)], { eu_id });
    await test.launch();
    expect(test.log.error.mock.calls).toEqual([[expect.stringContaining('Missing eu_id')]]);
    expect(test.gateway.requests.length).toBe(0);
  });
});
