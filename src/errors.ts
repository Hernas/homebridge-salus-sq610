/** The gateway could not be reached: network error or timeout. */
export class GatewayConnectionError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = 'GatewayConnectionError';
  }
}

/** The gateway was reached but answered with an HTTP error status. */
export class GatewayHttpError extends Error {
  constructor(public readonly status: number) {
    super(`gateway answered with HTTP status ${status}`);
    this.name = 'GatewayHttpError';
  }
}

/** A thermostat did not accept a change. */
export class ThermostatError extends Error {
  constructor(public readonly reason: 'unreachable' | 'not-allowed', message: string) {
    super(message);
    this.name = 'ThermostatError';
  }
}
