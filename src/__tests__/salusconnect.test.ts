import { GatewayConnectionError, GatewayHttpError } from '../errors';
import { Props, SalusConnect } from '../SalusConnect';
import { thermostat } from './helpers/devices';
import { EU_ID, FakeGateway } from './helpers/FakeGateway';

let gateway: FakeGateway;
let salus: SalusConnect;

beforeEach(async () => {
  gateway = new FakeGateway();
  gateway.devices = [thermostat(1), thermostat(2)];
  const port = await gateway.start();
  salus = new SalusConnect({ ip_address: `127.0.0.1:${port}`, eu_id: EU_ID, thermostatModels: ['SQ610', 'IT600THERM'], timeout: 100 });
});
afterEach(() => gateway.stop());

describe('SalusConnect', () => {
  it('loads devices', async () => {
    const devices = await salus.getDevices();
    expect(devices.length).toBe(2);
    expect(devices[0].device.deviceName).toBe('Room 1');
    expect(devices[0].props[Props.Temperature]).toBe(2050);
    expect(devices[0].props[Props.Humidity]).toBe(53);
  });

  it('skips devices without a model and tolerates null values', async () => {
    const withoutModel = thermostat(3);
    delete withoutModel.sBasicS.ModelIdentifier;
    gateway.devices = [withoutModel, { data: null }, thermostat(4, { Schedule: null }), { ...thermostat(5), sOTA: null }];
    const devices = await salus.getDevices();
    expect(devices.map(({ device }) => device.deviceName)).toEqual(['Room 4', 'Room 5']);
  });

  it.each([
    ['{"deviceName": " Bath/WC "}', 'Bath WC'],
    ['Kitchen', 'Kitchen'],
    ['{"ShortID_d": 1}', '{"ShortID_d": 1}'],
    ['12', '12'],
    ['', '001e5e0900000001'],
    [' ', '001e5e0900000001'],
    ['{"deviceName": " / "}', '001e5e0900000001'],
  ])('reads the name from %s', async (name, expected) => {
    const device = thermostat(1);
    device.sZDO.DeviceName = name;
    gateway.devices = [device];
    expect((await salus.getDevices())[0].device.deviceName).toBe(expected);
  });

  it('writes a property', async () => {
    const [device] = await salus.getDevices();
    await salus.setProperty(device.device, Props.SetHeatingSetpoint, 2100);
    expect(gateway.requests.at(-1)).toEqual({
      command: 'write',
      body: {
        requestAttr: 'write',
        id: [{ data: thermostat(1).data, sIT600TH: { SetHeatingSetpoint_x100: 2100 } }],
      },
    });
  });

  it('sends one request at a time', async () => {
    await Promise.all([salus.getDevices(), salus.getDevices(), salus.getDevices()]);
    expect(gateway.maxParallel).toBe(1);
  });
});

describe('retries', () => {
  beforeEach(async () => {
    await salus.getDevices();
    gateway.requests.length = 0;
  });

  it.each(['hangNext', 'failNext'] as const)('makes a second attempt to read (%s)', async (failure) => {
    gateway[failure] = 1;
    expect((await salus.getDevices()).length).toBe(2);
    expect(gateway.requests.length).toBe(2);
  });

  it('makes a second attempt to write', async () => {
    const [device] = await salus.getDevices();
    gateway.requests.length = 0;
    gateway.hangNext = 1;
    await salus.setProperty(device.device, Props.SetHeatingSetpoint, 2100);
    expect(gateway.writes.length).toBe(2);
  });

  it('makes no second attempt after the deadline', async () => {
    const [device] = await salus.getDevices();
    gateway.requests.length = 0;
    gateway.hangNext = 1;
    await expect(salus.setProperty(device.device, Props.SetHeatingSetpoint, 2100, performance.now() + 1000))
      .rejects.toThrow(GatewayConnectionError);
    expect(gateway.writes.length).toBe(1);
  });

  it('still makes the first attempt after the deadline', async () => {
    const [device] = await salus.getDevices();
    gateway.requests.length = 0;
    await salus.setProperty(device.device, Props.SetHeatingSetpoint, 2100, performance.now() - 1000);
    expect(gateway.writes.length).toBe(1);
  });

  it('gives up after the second attempt and keeps the cause', async () => {
    gateway.hangNext = 2;
    const error = await salus.getDevices().catch(e => e);
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect(error.cause.name).toBe('TimeoutError');
    expect(gateway.requests.length).toBe(2);
  });

  it('lets a waiting write go ahead of the second attempt', async () => {
    const [device] = await salus.getDevices();
    gateway.requests.length = 0;
    gateway.hangNext = 1;
    await Promise.all([salus.getDevices(), salus.setProperty(device.device, Props.SetHeatingSetpoint, 2100)]);
    expect(gateway.requests.map(request => request.command)).toEqual(['read', 'write', 'read']);
  });

  it('does not repeat requests the gateway answered with an error status', async () => {
    gateway.httpStatus = 401;
    await expect(salus.getDevices()).rejects.toThrow(GatewayHttpError);
    expect(gateway.requests.length).toBe(1);
  });
});
