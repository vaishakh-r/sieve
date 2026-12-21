import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CertificateAuthority } from '../src/core/ca';
import { ProxyServer } from '../src/core/proxy';
import type { AccessRequest } from '../src/core/types';
import { startUpstream } from './helpers';

// Connecting to the proxy through this machine's LAN address makes the client look like another device.
const lanIp = Object.values(os.networkInterfaces())
  .flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

let proxy: ProxyServer;
let port: number;
let upstream: { port: number; close: () => Promise<void> };

function get(proxyHost: string, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: proxyHost, port, path: url, headers: { host: new URL(url).host }, agent: false }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sieve-access-'));
  proxy = new ProxyServer(CertificateAuthority.loadOrCreate(dir));
  port = await proxy.start(0, '0.0.0.0');
  upstream = await startUpstream((_req, res) => res.end('upstream ok'));
});

afterAll(async () => {
  await proxy.stop();
  await upstream.close();
});

describe.skipIf(!lanIp)('access control', () => {
  it('always lets localhost through', async () => {
    const r = await get('127.0.0.1', `http://127.0.0.1:${upstream.port}/`);
    expect(r.body).toBe('upstream ok');
  });

  it('holds an unknown device until allowed, then remembers it', async () => {
    const asked = new Promise<AccessRequest>((r) => proxy.once('access-request', r));
    const pending = get(lanIp!, `http://${lanIp}:${upstream.port}/`);
    const req = await asked;
    expect(req.ip).toBe(lanIp);
    expect(proxy.listAccessRequests()).toHaveLength(1);
    proxy.resolveAccess(req.ip, true);
    const r = await pending;
    // Allowed device, but the target is this machine itself, so it is refused.
    expect(r.status).toBe(403);
    expect(proxy.getSettings().accessAllow).toContain(lanIp);
    expect(proxy.listAccessRequests()).toHaveLength(0);
  });

  it('refuses remote clients reaching localhost', async () => {
    const r = await get(lanIp!, `http://localhost:${upstream.port}/`);
    expect(r.status).toBe(403);
    const r2 = await get(lanIp!, `http://127.0.0.1:${upstream.port}/`);
    expect(r2.status).toBe(403);
  });

  it('refuses CONNECT tunnels to localhost from remote clients', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: lanIp, port, method: 'CONNECT', path: `127.0.0.1:${upstream.port}`, agent: false });
      req.on('connect', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode ?? 0);
      });
      req.on('response', (res) => resolve(res.statusCode ?? 0));
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it('drops denied devices without asking', async () => {
    proxy.updateSettings({ accessAllow: [], accessDeny: [lanIp!] });
    let asked = false;
    const onAsk = () => (asked = true);
    proxy.on('access-request', onAsk);
    await expect(get(lanIp!, `http://example.invalid/`)).rejects.toThrow();
    proxy.off('access-request', onAsk);
    expect(asked).toBe(false);
  });

  it('drops connections when nobody answers in time', async () => {
    proxy.updateSettings({ accessAllow: [], accessDeny: [] });
    proxy.accessTimeoutMs = 150;
    await expect(get(lanIp!, `http://example.invalid/`)).rejects.toThrow();
    // Not remembered: the device is asked again next time.
    expect(proxy.getSettings().accessDeny).not.toContain(lanIp);
    proxy.accessTimeoutMs = 60_000;
  });
});
