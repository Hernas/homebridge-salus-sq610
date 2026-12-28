import type { CharacteristicValue, Logger } from 'homebridge';
import type { GatewayProtocol } from './GatewayProtocol';
import { UnsupportedProtocolFrameError, getCandidateProtocols, getFrame33Trailer } from './GatewayProtocol';
import { GatewayConnectionError, GatewayHttpError } from './errors';
import { RequestQueue } from './RequestQueue';

export function getKnownProperties(props: Map<string, CharacteristicValue>): Record<Props, CharacteristicValue> {
  return {
    [Props.Temperature]: props[Props.Temperature],
    [Props.Humidity]: props[Props.Humidity],
    [Props.HeatingSetpoint]: props[Props.HeatingSetpoint],
    [Props.CoolingSetpoint]: props[Props.CoolingSetpoint],
    [Props.RunningState]: props[Props.RunningState],
    [Props.HoldType]: props[Props.HoldType],
    [Props.SetHeatingSetpoint]: props[Props.SetHeatingSetpoint],
    [Props.SetCoolingSetpoint]: props[Props.SetCoolingSetpoint],
    [Props.SetHoldType]: props[Props.SetHoldType],
    [Props.SystemMode]: props[Props.SystemMode],
    [Props.OnlineStatus]: props[Props.OnlineStatus],
    [Props.BatteryLevel]: props[Props.BatteryLevel],
    [Props.BatteryError]: props[Props.BatteryError],
    [Props.MinHeatSetpoint]: props[Props.MinHeatSetpoint],
    [Props.MaxHeatSetpoint]: props[Props.MaxHeatSetpoint],
    [Props.MinCoolSetpoint]: props[Props.MinCoolSetpoint],
    [Props.MaxCoolSetpoint]: props[Props.MaxCoolSetpoint],
    [Props.FirmwareVersion]: props[Props.FirmwareVersion],
    [Props.SetAutoHeatingSetpoint]: props[Props.SetAutoHeatingSetpoint],
    [Props.SetAutoCoolingSetpoint]: props[Props.SetAutoCoolingSetpoint],
    [Props.SetSystemMode]: props[Props.SetSystemMode],
  };
}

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
  public readonly props: Map<string, CharacteristicValue>;
  public readonly device: Device;

  constructor(device: Device, props: Map<string, CharacteristicValue>) {
    this.device = device;
    this.props = props;
  }
}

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
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async makeEncryptedRequest(command: string, requestBody: any) {
    const attempt = () => this.queue.add(() => this.sendRequest(command, requestBody));
    try {
      return await attempt();
    } catch (e) {
      if (!(e instanceof GatewayConnectionError)) {
        throw e;
      }
      this.log?.debug(`${e.message}, trying again`);
      return attempt();
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async sendRequest(command: string, requestBody: any) {
    let responseJson;
    if (!this.protocol) {
      const detected = await this.detectProtocol();
      this.protocol = detected.protocol;
      if (command === 'read' && requestBody?.requestAttr === 'readall') {
        // detection already did this request
        responseJson = detected.response;
      }
    }

    try {
      responseJson ??= await this.exchange(this.protocol, command, requestBody);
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
  private async exchange(protocol: GatewayProtocol, command:string, requestBody:any) {
    const requestUrl = `http://${this.host}/deviceid/${command}`;
    const requestBodyJson = JSON.stringify(requestBody);

    //this.log?.debug(`Gateway request: POST ${requestUrl}\n${requestBodyJson}\n`);
    const data = protocol.encrypt(requestBodyJson);

    const responseBytes = await this.post(requestUrl, data);
    const trailer = getFrame33Trailer(responseBytes);
    if (trailer) {
      throw new UnsupportedProtocolFrameError(trailer);
    }
    const responseJsonString = protocol.decrypt(responseBytes);

    //this.log?.debug(`Gateway response:\n${responseJsonString}\n`);

    return JSON.parse(responseJsonString);
  }

  private async post(url: string, body: Buffer): Promise<Buffer> {
    let response: Response;
    let responseBody: ArrayBuffer;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(this.timeout), // also covers reading the body
      });
      responseBody = await response.arrayBuffer();
    } catch (e) {
      const reason = e instanceof Error && e.name === 'TimeoutError'
        ? `no answer within ${this.timeout / 1000}s`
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
  private async detectProtocol(): Promise<{ protocol: GatewayProtocol; response: any }> {
    let sawProtocolFrame = false;
    let httpError: GatewayHttpError | undefined;
    for (const protocol of getCandidateProtocols(this.eu_id)) {
      try {
        const response = await this.exchange(protocol, 'read', { 'requestAttr': 'readall' });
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

  async connect() {

    try {
      const allDevices = await this.makeEncryptedRequest('read',
        {
          'requestAttr': 'readall',
        });
      const gateway = allDevices.id.find(x => x.sGateway && x.sGateway.NetworkLANMAC && x.sGateway.NetworkLANMAC.length > 0) || null;

      if(!gateway) {
        throw new Error(
          'Error occurred while communicating with iT600 gateway: response did not contain gateway information',
        );
      }
      return gateway['sGateway']['NetworkLANMAC'];
    } catch (e) {
      this.log?.error(String(e));
      throw new Error(String(e));
    }
  }

  async getDevices(): Promise<DeviceWithProps[]> {
    const response = await this.makeEncryptedRequest('read',
      {
        'requestAttr': 'readall',
      });
    const allDevices = response.id || [];
    this.log?.debug(`retrieved ${allDevices.length} devices`);

    const result: DeviceWithProps[] = [];
    allDevices.forEach((element) => {

      // ugly, as it overrides some of the properties like deviceTyoe, but makes it easy for the relevant props
      const propslist = Object.assign({}, ...function _flatten(o) {
        return [].concat(...Object.keys(o).map(k => typeof o[k] === 'object' ? _flatten(o[k]) : ({[k]: o[k]})));
      }(element));
      let niceName:string = propslist.DeviceName || propslist.UniID;
      try {
        const deviceNameObj = JSON.parse(niceName);
        if(deviceNameObj.deviceName) {
          niceName = deviceNameObj.deviceName;
        }
      } catch(err) {
        this.log?.debug(String(err));
      }
      niceName = niceName.trim();
      niceName = niceName.replaceAll('/', ' ');

      const device = new Device(propslist.DeviceType, propslist.Endpoint,
        propslist.UniID, propslist.ModelIdentifier, niceName, element);
      if (this.isCorrectDevice(device)) {
        result.push(
          new DeviceWithProps(device,
            this.getAllPropertiesLocal(propslist),
          ),
        );
      }
    });
    this.log?.debug(`(getDevices): Found ${result.length} supported devices`);
    return result;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getAllPropertiesLocal(flatPropsList:any) {
    const props:Map<string, CharacteristicValue> = new Map();
    Object.keys(flatPropsList).forEach((key) => {
      props[key] = flatPropsList[key];
    });
    return props;
  }

  async setProperty(device: Device, prop: Props, value: CharacteristicValue): Promise<void> {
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
      });
    this.log?.debug(`Response: ${JSON.stringify(response, undefined, 4)}`);
  }
}

export function isEnumValue<T extends Record<string, string | number>>(
  enumObj: T,
  value: unknown,
): value is T[keyof T] {
  return Object.values(enumObj).includes(value as T[keyof T]);
}
