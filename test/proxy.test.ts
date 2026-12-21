import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CertificateAuthority } from '../src/core/ca';
import { ProxyServer } from '../src/core/proxy';
import type { Flow, Rule } from '../src/core/types';
import { startUpstream, viaProxy, viaProxyTls } from './helpers';

let ca: CertificateAuthority;
let proxy: ProxyServer;
let proxyPort: number;
let http1: { port: number; close: () => Promise<void> };
let https1: { port: number; close: () => Promise<void> };
const flows = new Map<number, Flow>();

const handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.url?.startsWith('/gzip')) {
      const z = zlib.gzipSync(JSON.stringify({ hello: 'world', n: 1 }));
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': z.length });
      res.end(z);
      return;
    }
    if (req.url?.startsWith('/graphql')) {
      const payload = JSON.parse(body);
      const reply = (p: { operationName?: string; variables?: unknown }) => ({ data: { op: p.operationName ?? null, vars: p.variables ?? null } });
      const out = Array.isArray(payload) ? payload.map(reply) : reply(payload);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'yes' });
    res.end(JSON.stringify({ path: req.url, method: req.method, body, headers: req.headers }));
  });
};

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sieve-test-'));
  ca = CertificateAuthority.loadOrCreate(dir);
  const leaf = ca.issue('localhost');
  http1 = await startUpstream(handler);
  https1 = await startUpstream(handler, { tls: { cert: leaf.certPem, key: leaf.keyPem } });
  // The test upstream uses a certificate Node doesn't trust, so it is listed as a skip-check host.
  proxy = new ProxyServer(ca, { sslExclude: [], insecureHosts: ['localhost'] });
  proxy.on('flow', (f: Flow) => flows.set(f.id, f));
  proxy.on('flow-update', (f: Flow) => flows.set(f.id, f));
  proxyPort = await proxy.start(0, '127.0.0.1');
});

afterAll(async () => {
  await proxy.stop();
  await http1.close();
  await https1.close();
});

beforeEach(() => {
  proxy.setRules([]);
  flows.clear();
});

const lastFlow = () => [...flows.values()].sort((a, b) => b.id - a.id)[0];

function rule(partial: Partial<Rule> & Pick<Rule, 'match' | 'action'>): Rule {
  return { id: partial.id ?? 'r1', name: partial.name ?? 'test', enabled: true, ...partial };
}

describe('HTTP proxying', () => {
  it('forwards plain HTTP and records the flow', async () => {
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/hello?x=1`);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).path).toBe('/hello?x=1');
    const f = lastFlow();
    expect(f.method).toBe('GET');
    expect(f.status).toBe(200);
    expect(f.path).toBe('/hello?x=1');
    expect(f.state).toBe('complete');
  });

  it('decodes gzip for display but passes original bytes through', async () => {
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/gzip`, { headers: { 'accept-encoding': 'identity' } });
    expect(r.headers['content-encoding']).toBe('gzip');
    const f = lastFlow();
    expect(JSON.parse(f.responseBody!)).toEqual({ hello: 'world', n: 1 });
  });

  it('serves the CA certificate at /ssl', async () => {
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${proxyPort}/ssl`);
    expect(r.body).toContain('BEGIN CERTIFICATE');
  });
});

describe('HTTPS interception', () => {
  it('decrypts HTTPS via CONNECT with a generated certificate', async () => {
    const r = await viaProxyTls(proxyPort, ca, `https://localhost:${https1.port}/secure`);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).path).toBe('/secure');
    const f = lastFlow();
    expect(f.scheme).toBe('https');
    expect(f.host).toBe('localhost');
  });

  it('tunnels without decrypting excluded hosts', async () => {
    proxy.updateSettings({ sslExclude: ['localhost'] });
    try {
      await expect(viaProxyTls(proxyPort, ca, `https://localhost:${https1.port}/x`)).resolves.toBeTruthy();
      // The upstream cert is also issued by our CA, so the request succeeds, but the flow is a tunnel.
      await new Promise((r) => setTimeout(r, 50));
      const kinds = [...flows.values()].map((f) => f.method);
      expect(kinds).toContain('CONNECT');
    } finally {
      proxy.updateSettings({ sslExclude: [] });
    }
  });
});

describe('Rules', () => {
  it('mocks a REST response matched by URL regex with a chosen status', async () => {
    proxy.setRules([
      rule({
        match: { url: String.raw`/users/\d+$`, urlMatchType: 'regex', methods: ['GET'] },
        action: { type: 'mock', status: 418, headers: [{ name: 'x-mock', value: '1' }], body: '{"mock":true}' },
      }),
    ]);
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/api/users/42`);
    expect(r.status).toBe(418);
    expect(r.headers['x-mock']).toBe('1');
    expect(r.headers['content-type']).toBe('application/json');
    expect(JSON.parse(r.body)).toEqual({ mock: true });
    expect(lastFlow().mocked).toBe(true);

    const miss = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/api/users/abc`);
    expect(miss.status).toBe(200);
  });

  it('modifies a live REST response: status, headers and JSON merge', async () => {
    proxy.setRules([
      rule({
        match: { url: '/profile', urlMatchType: 'contains' },
        action: {
          type: 'modifyResponse',
          status: 503,
          setHeaders: [{ name: 'retry-after', value: '30' }],
          removeHeaders: ['x-upstream'],
          body: { mode: 'jsonMerge', patch: '{"method":null,"injected":{"ok":true}}' },
        },
      }),
    ]);
    const r = await viaProxyTls(proxyPort, ca, `https://localhost:${https1.port}/profile`);
    expect(r.status).toBe(503);
    expect(r.headers['retry-after']).toBe('30');
    expect(r.headers['x-upstream']).toBeUndefined();
    const json = JSON.parse(r.body);
    expect(json.method).toBeUndefined();
    expect(json.injected).toEqual({ ok: true });
    expect(json.path).toBe('/profile');
    expect(lastFlow().appliedRules).toContain('r1');
  });

  it('modifies a gzipped response', async () => {
    proxy.setRules([
      rule({ match: { url: '/gzip' }, action: { type: 'modifyResponse', setHeaders: [], removeHeaders: [], body: { mode: 'regexReplace', find: 'world', replace: 'sieve' } } }),
    ]);
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/gzip`);
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(r.body).hello).toBe('sieve');
  });

  it('rewrites request URL, headers and body', async () => {
    proxy.setRules([
      rule({
        match: { url: '/old' },
        action: {
          type: 'modifyRequest',
          urlRewrite: { find: '/old', replace: '/new' },
          setHeaders: [{ name: 'authorization', value: 'Bearer test' }],
          removeHeaders: [],
          body: { mode: 'jsonMerge', patch: '{"added":1}' },
        },
      }),
    ]);
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/old`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    });
    const json = JSON.parse(r.body);
    expect(json.path).toBe('/new');
    expect(json.headers.authorization).toBe('Bearer test');
    expect(JSON.parse(json.body)).toEqual({ a: 1, added: 1 });
  });

  it('matches GraphQL by operation name and mocks only that operation', async () => {
    proxy.setRules([
      rule({
        match: { url: '/graphql', graphql: { operationName: 'GetUser', operationNameMatch: 'exact' } },
        action: { type: 'mock', status: 200, headers: [], body: '{"data":{"user":{"id":"mocked"}}}' },
      }),
    ]);
    const hit = await viaProxyTls(proxyPort, ca, `https://localhost:${https1.port}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'query GetUser($id: ID!) { user(id: $id) { id } }', variables: { id: '1' } }),
    });
    expect(JSON.parse(hit.body).data.user.id).toBe('mocked');
    expect(lastFlow().graphql?.[0].operationName).toBe('GetUser');

    const miss = await viaProxyTls(proxyPort, ca, `https://localhost:${https1.port}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'query GetFeed { feed { id } }' }),
    });
    expect(JSON.parse(miss.body).data.op).toBeNull();
  });

  it('patches only the matching operation inside a batched GraphQL response', async () => {
    proxy.setRules([
      rule({
        match: { graphql: { operationName: '^Update', operationNameMatch: 'regex', operationType: 'mutation' } },
        action: { type: 'modifyResponse', setHeaders: [], removeHeaders: [], body: { mode: 'jsonMerge', patch: '{"errors":[{"message":"forced"}]}' } },
      }),
    ]);
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([
        { operationName: 'GetUser', query: 'query GetUser { me { id } }' },
        { operationName: 'UpdateName', query: 'mutation UpdateName { rename }' },
      ]),
    });
    const arr = JSON.parse(r.body);
    expect(arr[0].errors).toBeUndefined();
    expect(arr[1].errors[0].message).toBe('forced');
  });

  it('patches GraphQL variables on the request', async () => {
    proxy.setRules([
      rule({
        match: { graphql: { operationName: 'GetUser' } },
        action: { type: 'modifyRequest', setHeaders: [], removeHeaders: [], body: { mode: 'none' }, graphqlVariables: '{"id":"999"}' },
      }),
    ]);
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operationName: 'GetUser', query: 'query GetUser($id: ID) { u }', variables: { id: '1', keep: true } }),
    });
    expect(JSON.parse(r.body).data.vars).toEqual({ id: '999', keep: true });
  });

  it('blocks with a status and applies delay', async () => {
    proxy.setRules([rule({ match: { url: '/ads' }, delayMs: 120, action: { type: 'block', mode: 'status', status: 451 } })]);
    const t = Date.now();
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/ads/banner`);
    expect(r.status).toBe(451);
    expect(Date.now() - t).toBeGreaterThanOrEqual(110);
  });

  it('ignores disabled rules', async () => {
    proxy.setRules([rule({ enabled: false, match: { url: '/hello' }, action: { type: 'block', mode: 'status', status: 500 } })]);
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/hello`);
    expect(r.status).toBe(200);
  });
});

describe('WebSocket upgrade', () => {
  it('passes a WebSocket handshake and frames through and records 101', async () => {
    const http = await import('node:http');
    const net = await import('node:net');
    const ws = http.createServer();
    ws.on('upgrade', (req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n');
      socket.on('data', (d: Buffer) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
    });
    await new Promise<void>((r) => ws.listen(0, '127.0.0.1', () => r()));
    const wsPort = (ws.address() as import('node:net').AddressInfo).port;
    const got = await new Promise<string>((resolve, reject) => {
      const s = net.connect(proxyPort, '127.0.0.1', () => {
        s.write(`GET http://127.0.0.1:${wsPort}/socket HTTP/1.1\r\nHost: 127.0.0.1:${wsPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: abc\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      let buf = '';
      s.on('data', (d) => {
        buf += d.toString();
        if (buf.includes('\r\n\r\n') && !buf.includes('echo:')) s.write('ping');
        if (buf.includes('echo:ping')) {
          s.destroy();
          resolve(buf);
        }
      });
      s.on('error', reject);
    });
    expect(got).toContain('101 Switching Protocols');
    expect(got).toContain('echo:ping');
    const f = [...flows.values()].find((x) => x.scheme === 'ws');
    expect(f?.status).toBe(101);
    ws.close();
  });
});

describe('Query parameter rules', () => {
  it('sets and removes query parameters before forwarding', async () => {
    proxy.setRules([
      rule({ match: { url: '/items' }, action: { type: 'modifyRequest', setQuery: [{ name: 'page', value: '5' }], removeQuery: ['debug'], setHeaders: [], removeHeaders: [], body: { mode: 'none' } } }),
    ]);
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/items?page=1&debug=1&keep=x`);
    expect(JSON.parse(r.body).path).toBe('/items?page=5&keep=x');
  });
});

describe('Breakpoints', () => {
  const bpRule = (request: boolean, response: boolean) =>
    rule({ id: 'bp', match: { url: '/pause' }, action: { type: 'breakpoint', request, response } });

  it('pauses a request, lets it be edited, and forwards the edit', async () => {
    proxy.setRules([bpRule(true, false)]);
    const seen = new Promise<import('../src/core/types').Breakpoint>((r) => proxy.once('breakpoint', r));
    const pending = viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/pause?x=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
    const bp = await seen;
    expect(bp.phase).toBe('request');
    expect(bp.request.body).toBe('{"a":1}');
    expect(proxy.listBreakpoints()).toHaveLength(1);
    expect(flows.get(bp.flowId)?.state).toBe('paused');
    proxy.resolveBreakpoint(bp.id, {
      action: 'continue',
      request: { ...bp.request, method: 'PUT', url: bp.request.url.replace('x=1', 'x=2'), headers: { ...bp.request.headers, 'x-edited': 'yes' }, body: '{"a":2}' },
    });
    const r = await pending;
    const json = JSON.parse(r.body);
    expect(json.method).toBe('PUT');
    expect(json.path).toBe('/pause?x=2');
    expect(json.headers['x-edited']).toBe('yes');
    expect(json.body).toBe('{"a":2}');
    expect(proxy.listBreakpoints()).toHaveLength(0);
  });

  it('pauses a response and returns the edited status, headers and body', async () => {
    proxy.setRules([bpRule(false, true)]);
    const seen = new Promise<import('../src/core/types').Breakpoint>((r) => proxy.once('breakpoint', r));
    const pending = viaProxyTls(proxyPort, ca, `https://localhost:${https1.port}/pause`);
    const bp = await seen;
    expect(bp.phase).toBe('response');
    expect(bp.response?.status).toBe(200);
    expect(JSON.parse(bp.response!.body!).path).toBe('/pause');
    proxy.resolveBreakpoint(bp.id, { action: 'continue', response: { status: 401, headers: { ...bp.response!.headers, 'x-bp': '1' }, body: '{"edited":true}' } });
    const r = await pending;
    expect(r.status).toBe(401);
    expect(r.headers['x-bp']).toBe('1');
    expect(JSON.parse(r.body)).toEqual({ edited: true });
  });

  it('aborts at a breakpoint', async () => {
    proxy.setRules([bpRule(true, false)]);
    proxy.once('breakpoint', (bp: import('../src/core/types').Breakpoint) => proxy.resolveBreakpoint(bp.id, { action: 'abort' }));
    await expect(viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/pause`)).rejects.toThrow();
  });

  it('continues unchanged', async () => {
    proxy.setRules([bpRule(true, true)]);
    const handler = (bp: import('../src/core/types').Breakpoint) => proxy.resolveBreakpoint(bp.id, { action: 'continue' });
    proxy.on('breakpoint', handler);
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/pause`);
    proxy.off('breakpoint', handler);
    expect(r.status).toBe(200);
  });
});

describe('Network throttling', () => {
  afterAll(() => proxy.updateSettings({ throttle: { profile: 'off', downKbps: 0, upKbps: 0, latencyMs: 0, jitterMs: 0, lossPct: 0, hosts: [] } }));

  it('adds latency and limits download bandwidth', async () => {
    // 80 kbit/s = 10 KB/s; the upstream reply is ~1 KB, so ~100 ms of transfer + 150 ms latency.
    proxy.updateSettings({ throttle: { profile: 'custom', downKbps: 80, upKbps: 0, latencyMs: 150, jitterMs: 0, lossPct: 0, hosts: [] } });
    const t = Date.now();
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/slow`, { headers: { 'x-pad': 'p'.repeat(800) } });
    const elapsed = Date.now() - t;
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).path).toBe('/slow');
    expect(elapsed).toBeGreaterThanOrEqual(200);
  });

  it('drops every request when offline', async () => {
    proxy.updateSettings({ throttle: { profile: 'offline', downKbps: 0, upKbps: 0, latencyMs: 0, jitterMs: 0, lossPct: 100, hosts: [] } });
    await expect(viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/x`)).rejects.toThrow();
    expect(lastFlow().error).toMatch(/Dropped/);
  });

  it('only throttles listed hosts', async () => {
    proxy.updateSettings({ throttle: { profile: 'offline', downKbps: 0, upKbps: 0, latencyMs: 0, jitterMs: 0, lossPct: 100, hosts: ['*.example.com'] } });
    const r = await viaProxy(proxyPort, `http://127.0.0.1:${http1.port}/x`);
    expect(r.status).toBe(200);
  });
});

describe('Upstream certificate verification', () => {
  afterAll(() => proxy.updateSettings({ insecureHosts: ['localhost'], verifyUpstream: true }));

  it('refuses servers with untrusted certificates by default and explains why', async () => {
    proxy.updateSettings({ insecureHosts: [] });
    const r = await viaProxyTls(proxyPort, ca, `https://localhost:${https1.port}/secret`);
    expect(r.status).toBe(502);
    expect(r.body).toMatch(/not valid/);
    const f = lastFlow();
    expect(f.state).toBe('error');
    expect(f.certError).toMatchObject({ host: 'localhost' });
    expect(f.error).toMatch(/Certificate check failed/);
  });

  it('allows per-host exceptions with wildcards', async () => {
    proxy.updateSettings({ insecureHosts: ['*.localhost'] });
    const r = await viaProxyTls(proxyPort, ca, `https://localhost:${https1.port}/ok`);
    expect(r.status).toBe(200);
  });

  it('can be turned off entirely', async () => {
    proxy.updateSettings({ insecureHosts: [], verifyUpstream: false });
    const r = await viaProxyTls(proxyPort, ca, `https://localhost:${https1.port}/ok`);
    expect(r.status).toBe(200);
  });
});
