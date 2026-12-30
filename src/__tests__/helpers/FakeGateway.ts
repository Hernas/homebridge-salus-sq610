/* eslint-disable @typescript-eslint/no-explicit-any */
import http from 'http';
import type { AddressInfo } from 'net';
import { AesCbcProtocol } from '../../GatewayProtocol';

export const EU_ID = '0000000000000000';

export interface GatewayRequest {
  command: string;
  body: any;
}

/** A local HTTP server that behaves like a gateway with the original firmware. */
export class FakeGateway {
  public devices: any[] = [];
  public readonly requests: GatewayRequest[] = [];
  /** Number of requests that are dropped without an answer. */
  public failNext = 0;
  /** Number of requests that are left hanging until the client gives up. */
  public hangNext = 0;
  /** Drops the write requests with these thermostat values. */
  public failWrite?: (values: any) => boolean;
  public httpStatus = 200;
  public maxParallel = 0;

  private parallel = 0;
  private readonly protocol = new AesCbcProtocol(EU_ID);
  private readonly server = http.createServer((req, res) => {
    this.maxParallel = Math.max(this.maxParallel, ++this.parallel);
    res.on('close', () => this.parallel--);
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      let request: GatewayRequest;
      try {
        request = { command: req.url!.split('/').pop()!, body: JSON.parse(this.protocol.decrypt(Buffer.concat(chunks))) };
      } catch {
        // encrypted with another protocol
        res.statusCode = 500;
        res.end();
        return;
      }
      this.requests.push(request);
      if (request.command === 'write' && this.failWrite?.(request.body.id[0].sIT600TH)) {
        req.socket.destroy();
      } else if (this.failNext > 0) {
        this.failNext--;
        req.socket.destroy();
      } else if (this.hangNext > 0) {
        this.hangNext--;
      } else {
        res.statusCode = this.httpStatus;
        const id = request.command === 'read' ? this.devices : [];
        res.end(this.protocol.encrypt(JSON.stringify({ status: 'success', id })));
      }
    });
  });

  get reads() {
    return this.requests.filter(request => request.command === 'read');
  }

  /** The thermostat values of all write requests. */
  get writes() {
    return this.requests.filter(request => request.command === 'write').map(request => request.body.id[0].sIT600TH);
  }

  async start(): Promise<number> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }
}
