/* eslint-disable @typescript-eslint/no-explicit-any */

/** Anonymized gateway data of a SQ610RF, override single values of the thermostat with `values`. */
export function thermostat(id: number, values: Record<string, unknown> = {}, { online = 1, model = 'SQ610RFNH(WB)' } = {}): any {
  const uniID = `001e5e09000000${id.toString(16).padStart(2, '0')}`;
  return {
    data: { DeviceType: 100, Endpoint: 9, UniID: uniID },
    sZDOInfo: { JoinConfigEnd: 1, OnlineStatus_i: online },
    sZDO: { FirmwareVersion: '00000047', DeviceName: `{"deviceName": "Room ${id}", "ShortID_d": ${id}}` },
    sBasicS: { ModelIdentifier: model, HardwareVersion: '32' },
    sEndpt: { DeviceType: 66, Endpoint_i: 9 },
    sIT600TH: {
      SystemMode: 4,
      RunningState: 0,
      HoldType: 0,
      LocalTemperature_x100: 2050,
      SunnySetpoint_x100: 53,
      HeatingSetpoint_x100: 1800,
      CoolingSetpoint_x100: 1800,
      MinHeatSetpoint_x100: 500,
      MaxHeatSetpoint_x100: 3500,
      MinCoolSetpoint_x100: 500,
      MaxCoolSetpoint_x100: 4000,
      BatteryLevel: 4,
      Error01: 0,
      Error32: 0,
      ...values,
    },
    status: 'success',
  };
}

/** A wiring center, not a thermostat. */
export function wiringCenter(): any {
  return {
    data: { DeviceType: 100, Endpoint: 9, UniID: '001e5e0900000fff' },
    sZDOInfo: { OnlineStatus_i: 1 },
    sZDO: { DeviceName: '{"deviceName": "Wiring center"}' },
    sBasicS: { ModelIdentifier: 'SAU2AG1-ZC' },
  };
}
