import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import type { CertificateAuthority } from '../src/core/ca';

export function startUpstream(
  handler: http.RequestListener,
  opts?: { tls?: { cert: string; key: string } },
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = opts?.tls ? https.createServer(opts.tls, handler) : http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({ port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
    });
  });
}

export interface SimpleResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Plain HTTP request through the proxy (absolute-form URL). */
export function viaProxy(proxyPort: number, url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<SimpleResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: proxyPort, method: init.method ?? 'GET', path: url, headers: { host: new URL(url).host, ...init.headers }, agent: false },
      (res) => collect(res, resolve, reject),
    );
    req.on('error', reject);
    req.end(init.body);
  });
}

/** HTTPS request through the proxy using CONNECT, trusting the Sieve CA. */
export function viaProxyTls(
  proxyPort: number,
  ca: CertificateAuthority,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<SimpleResponse> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const connectReq = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: `${u.hostname}:${u.port || 443}`, agent: false });
    connectReq.on('connect', (_res, socket) => {
      const tlsSock = tls.connect({ socket, servername: net.isIP(u.hostname) ? undefined : u.hostname, ca: ca.certPem, checkServerIdentity: () => undefined });
      tlsSock.on('error', reject);
      const req = http.request(
        { createConnection: () => tlsSock, method: init.method ?? 'GET', path: u.pathname + u.search, headers: { host: u.host, ...init.headers } } as http.RequestOptions,
        (res) => collect(res, resolve, reject),
      );
      req.on('error', reject);
      req.end(init.body);
    });
    connectReq.on('error', reject);
    connectReq.end();
  });
}

function collect(res: http.IncomingMessage, resolve: (r: SimpleResponse) => void, reject: (e: Error) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
  res.on('error', reject);
}
