import type { CharacteristicValue, Logger } from 'homebridge';
import type { GatewayProtocol } from './GatewayProtocol';
import { UnsupportedProtocolFrameError, getCandidateProtocols, getFrame33Trailer } from './GatewayProtocol';
import { GatewayConnectionError, GatewayHttpError } from './errors';
import { RequestQueue } from './RequestQueue';

export enum Props {
  Temperature = 'LocalTemperature_x100',
  Humidity = 'SunnySetpoint_x100',
  HeatingSetpoint = 'HeatingSetpoint_x100',
  CoolingSetpoint = 'CoolingSetpoint_x100',
  RunningState = 'RunningState',
  HoldType = 'HoldType',
  SetHeatingSetpoint = 'SetHeatingSetpoint_x100',
  SetAutoHeatingSetpoint = 'SetAutoHeatingSetpoint_x100',
  SetCoolingSetpoint = 'SetCoolingSetpoint_x100',
  SetAutoCoolingSetpoint = 'SetAutoCoolingSetpoint_x100',
  SetHoldType = 'SetHoldType',
  SystemMode = 'SystemMode',
  OnlineStatus = 'OnlineStatus_i',
  BatteryLevel = 'BatteryLevel',
  BatteryError = 'Error32',
  MinHeatSetpoint = 'MinHeatSetpoint_x100',
  MaxHeatSetpoint = 'MaxHeatSetpoint_x100',
  MinCoolSetpoint = 'MinCoolSetpoint_x100',
  MaxCoolSetpoint = 'MaxCoolSetpoint_x100',
  FirmwareVersion = 'FirmwareVersion',
  SetSystemMode = 'SetSystemMode',
}

/** All values of a device by name. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DeviceProps = Record<string, any>;

function flatten(value: object | null, result: DeviceProps = {}): DeviceProps {
  for (const [key, child] of Object.entries(value ?? {})) {
    if (typeof child === 'object') {
      flatten(child, result);
    } else {
      result[key] = child;
    }
  }
  return result;
}

export class Device {
  public readonly deviceType;
  public readonly endpoint;
  public readonly uniID;
  public readonly modelIdentifier;
  public readonly deviceName;
  public readonly rawData;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(deviceType: string, endpoint:number, uniID: string, modelIdentifier: string, deviceName:string, rawData:any) {
    this.deviceType = deviceType;
    this.endpoint = endpoint;
    this.uniID = uniID;
    this.modelIdentifier = modelIdentifier;
    this.deviceName = deviceName;
    this.rawData = rawData;
  }
}

export class DeviceWithProps {
  public readonly props: DeviceProps;
  public readonly device: Device;

  constructor(device: Device, props: DeviceProps) {
    this.device = device;
    this.props = props;
  }
}

// a late first attempt is still made, so a change is not dropped only because many are waiting
const MIN_TIMEOUT = 2000;

export class SalusConnect {
  private host: string;
  private eu_id: string;
  private thermostatModels: string[];
  private log?: Logger;
  private timeout:number;
  private protocol?: GatewayProtocol;
  private readonly queue = new RequestQueue();

  constructor(
    { ip_address, eu_id, thermostatModels = [], log, timeout = 5000 }:
      { ip_address: string; eu_id: string; thermostatModels: string[]; log?: Logger; timeout?: number },
  ) {
    this.host = ip_address;
    this.eu_id = eu_id;
    this.log = log;
    this.thermostatModels = thermostatModels;
    this.timeout = timeout; // ms
  }

  /**
   * Sends a request to the gateway, one at a time. A second attempt is made if the gateway could not be reached. It is
   * queued again, so requests that are already waiting are not held up by it.
   *
   * With a `deadline` (in terms of `performance.now()`) the timeouts are shortened to meet it, and there is no second
   * attempt if it is too close.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async makeEncryptedRequest(command: string, requestBody: any, deadline = Infinity) {
    const attempt = () => this.queue.add(() => this.sendRequest(command, requestBody, deadline));
    try {
      return await attempt();
    } catch (e) {
      if (!(e instanceof GatewayConnectionError) || deadline - performance.now() < MIN_TIMEOUT) {
        throw e;
      }
      this.log?.debug(`${e.message}, trying again`);
      return attempt();
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async sendRequest(command: string, requestBody: any, deadline: number) {
    let responseJson;
    if (!this.protocol) {
      const detected = await this.detectProtocol(deadline);
      this.protocol = detected.protocol;
      if (command === 'read' && requestBody?.requestAttr === 'readall') {
        // detection already did this request
        responseJson = detected.response;
      }
    }

    try {
      responseJson ??= await this.exchange(this.protocol, command, requestBody, deadline);
    } catch (e) {
      if (!(e instanceof GatewayConnectionError || e instanceof GatewayHttpError)) {
        // the gateway may have been updated while running, detect again on the next request
        this.log?.warn(`Communication with gateway using ${this.protocol.name} failed, will re-detect encryption protocol`);
        this.protocol = undefined;
      }
      throw e;
    }

    if (responseJson.status !== 'success') {
      throw new Error(`iT600 gateway rejected '${command}' command with content '${JSON.stringify(requestBody)}'`);
    }
    return responseJson;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async exchange(protocol: GatewayProtocol, command:string, requestBody:any, deadline: number) {
    const requestUrl = `http://${this.host}/deviceid/${command}`;
    const requestBodyJson = JSON.stringify(requestBody);

    //this.log?.debug(`Gateway request: POST ${requestUrl}\n${requestBodyJson}\n`);
    const data = protocol.encrypt(requestBodyJson);

    const responseBytes = await this.post(requestUrl, data, deadline);
    const trailer = getFrame33Trailer(responseBytes);
    if (trailer) {
      throw new UnsupportedProtocolFrameError(trailer);
    }
    const responseJsonString = protocol.decrypt(responseBytes);

    //this.log?.debug(`Gateway response:\n${responseJsonString}\n`);

    return JSON.parse(responseJsonString);
  }

  private async post(url: string, body: Buffer, deadline: number): Promise<Buffer> {
    const timeout = Math.round(Math.min(this.timeout, Math.max(MIN_TIMEOUT, deadline - performance.now())));
    let response: Response;
    let responseBody: ArrayBuffer;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(timeout), // also covers reading the body
      });
      responseBody = await response.arrayBuffer();
    } catch (e) {
      const reason = e instanceof Error && e.name === 'TimeoutError'
        ? `no answer within ${timeout / 1000}s`
        : 'check if you have specified host/IP address correctly';
      throw new GatewayConnectionError(`Could not reach the iT600 gateway at ${this.host}: ${reason}`, e);
    }
    if (!response.ok) {
      throw new GatewayHttpError(response.status);
    }
    return Buffer.from(responseBody);
  }

  // Gateway firmware versions use different encryption, try each known protocol and keep the one that works.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async detectProtocol(deadline: number): Promise<{ protocol: GatewayProtocol; response: any }> {
    let sawProtocolFrame = false;
    let httpError: GatewayHttpError | undefined;
    for (const protocol of getCandidateProtocols(this.eu_id)) {
      try {
        const response = await this.exchange(protocol, 'read', { 'requestAttr': 'readall' }, deadline);
        this.log?.info(`Connected to gateway using ${protocol.name} encryption`);
        return { protocol, response };
      } catch (e) {
        if (e instanceof GatewayConnectionError) {
          // network problem, trying other protocols won't help
          throw e;
        }
        if (e instanceof UnsupportedProtocolFrameError) {
          sawProtocolFrame = true;
        }
        if (e instanceof GatewayHttpError) {
          httpError = e;
        }
        this.log?.debug(`Gateway protocol ${protocol.name} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (sawProtocolFrame) {
      throw new Error('Gateway is reachable but none of the known encryption protocols worked. '
        + 'New gateway firmware requires the real eu_id from the bottom side of the gateway, check that it is set correctly');
    }
    if (httpError) {
      throw httpError;
    }
    throw new Error('Could not decrypt gateway response with any known encryption protocol, check that eu_id is set correctly');
  }

  isCorrectDevice(device: Device) {
    const modelName = device.modelIdentifier.toUpperCase();
    return this.thermostatModels.some((model) => {
      return modelName.includes(model);
    });
  }

  async getDevices(): Promise<DeviceWithProps[]> {
    const response = await this.makeEncryptedRequest('read',
      {
        'requestAttr': 'readall',
      });
    const allDevices = response.id || [];
    this.log?.debug(`retrieved ${allDevices.length} devices`);

    const result: DeviceWithProps[] = [];
    for (const element of allDevices) {
      // ugly, as it overrides some of the properties like deviceType, but makes it easy for the relevant props
      const props = flatten(element);
      if (!props.ModelIdentifier || !props.UniID) {
        this.log?.debug(`Skipping a device without model or id: ${JSON.stringify(element?.data)}`);
        continue;
      }
      const device = new Device(props.DeviceType, props.Endpoint, props.UniID, props.ModelIdentifier, this.getNiceName(props), element);
      if (this.isCorrectDevice(device)) {
        result.push(new DeviceWithProps(device, props));
      }
    }
    this.log?.debug(`(getDevices): Found ${result.length} supported devices`);
    return result;
  }

  // the name is either plain text or JSON like {"deviceName": "Living room"}
  private getNiceName(props: DeviceProps): string {
    let name = String(props.DeviceName || props.UniID);
    try {
      name = JSON.parse(name)?.deviceName || name;
    } catch {
      // plain text
    }
    // HomeKit does not accept an empty name
    return String(name).replaceAll('/', ' ').trim() || String(props.UniID);
  }

  async setProperty(device: Device, prop: Props, value: CharacteristicValue, deadline?: number): Promise<void> {
    const response = await this.makeEncryptedRequest('write',
      {
        'requestAttr': 'write',
        'id': [{
          'data': {
            'DeviceType': device.rawData.data.DeviceType,
            'Endpoint': device.rawData.data.Endpoint,
            'UniID': device.rawData.data.UniID,
          },
          'sIT600TH': {
            [prop]: value,
          },
        }],
      }, deadline);
    this.log?.debug(`Response: ${JSON.stringify(response, undefined, 4)}`);
  }
}
