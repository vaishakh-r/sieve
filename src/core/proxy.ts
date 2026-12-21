import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as os from 'node:os';
import { Duplex } from 'node:stream';
import * as tls from 'node:tls';
import * as zlib from 'node:zlib';
import type { CertificateAuthority } from './ca';
import { detectGraphQL } from './graphql';
import { applyBodyEdit, applyHeaderEdits, applyQueryEdits, findMatchingRules, patchGraphQLVariables } from './rules';
import type { AccessRequest, Breakpoint, BreakpointDecision, Flow, Headers, PausedRequest, PausedResponse, ProxySettings, Rule, ThrottleSettings } from './types';
import { DEFAULT_SETTINGS } from './types';
import { deleteHeader, getHeader, hostMatches, isTextContentType, setHeader, STATUS_TEXT } from './util';

interface TargetInfo {
  host: string;
  port: number;
  secure: boolean;
}

type TaggedSocket = net.Socket & { __sieveTarget?: TargetInfo };

const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

export interface ProxyEvents {
  flow: (flow: Flow) => void;
  'flow-update': (flow: Flow) => void;
  error: (err: Error) => void;
}

function headersFromRaw(raw: string[]): Headers {
  const out: Headers = {};
  for (let i = 0; i < raw.length; i += 2) {
    const k = raw[i];
    const v = raw[i + 1];
    const existing = out[k];
    if (existing === undefined) out[k] = v;
    else out[k] = Array.isArray(existing) ? [...existing, v] : [existing, v];
  }
  return out;
}

function readBody(stream: NodeJS.ReadableStream, limit = 200 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(c);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function decode(body: Buffer, encoding: string | undefined): Buffer {
  if (!encoding || body.length === 0) return body;
  try {
    switch (encoding.trim().toLowerCase()) {
      case 'gzip':
      case 'x-gzip':
        return zlib.gunzipSync(body);
      case 'deflate':
        try {
          return zlib.inflateSync(body);
        } catch {
          return zlib.inflateRawSync(body);
        }
      case 'br':
        return zlib.brotliDecompressSync(body);
      default:
        return body;
    }
  } catch {
    return body;
  }
}

function bodyForDisplay(buf: Buffer, contentType: string | null, max: number): { text: string | null; enc: 'utf8' | 'base64' } {
  if (buf.length === 0) return { text: null, enc: 'utf8' };
  if (buf.length > max) return { text: null, enc: 'utf8' };
  if (isTextContentType(contentType) || (!contentType && looksLikeText(buf))) return { text: buf.toString('utf8'), enc: 'utf8' };
  return { text: buf.toString('base64'), enc: 'base64' };
}

function looksLikeText(buf: Buffer): boolean {
  const sample = buf.subarray(0, 512);
  for (const b of sample) if (b === 0) return false;
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class ProxyServer extends EventEmitter {
  /** Parses HTTP; never listens itself. Connections reach it through `listener` after the access check. */
  private server: http.Server | null = null;
  private listener: net.Server | null = null;
  private accessPending = new Map<string, { req: AccessRequest; sockets: net.Socket[]; timer: NodeJS.Timeout }>();
  /** How long an unanswered device waits before its connections are dropped (not remembered). */
  accessTimeoutMs = 60_000;
  private rules: Rule[] = [];
  private settings: ProxySettings;
  private nextId = 1;
  private sockets = new Set<net.Socket>();
  private paused = new Map<string, { bp: Breakpoint; resolve: (d: BreakpointDecision) => void }>();
  private bpSeq = 1;
  recording = true;

  constructor(
    private readonly ca: CertificateAuthority,
    settings: Partial<ProxySettings> = {},
  ) {
    super();
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
  }

  get port(): number {
    const addr = this.listener?.address();
    return addr && typeof addr === 'object' ? addr.port : this.settings.port;
  }

  get running(): boolean {
    return !!this.listener?.listening;
  }

  setRules(rules: Rule[]): void {
    this.rules = rules;
  }

  getSettings(): ProxySettings {
    return { ...this.settings };
  }

  updateSettings(patch: Partial<ProxySettings>): void {
    this.settings = { ...this.settings, ...patch };
  }

  async start(port = this.settings.port, host = '0.0.0.0'): Promise<number> {
    if (this.server) await this.stop();
    const server = http.createServer();
    server.on('request', (req, res) => {
      this.handleRequest(req, res).catch((err) => {
        this.emit('error', err);
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'text/plain' });
        }
        res.end(`Sieve proxy error: ${err.message}`);
      });
    });
    server.on('connect', (req, socket: net.Socket, head) => this.handleConnect(req, socket, head));
    server.on('upgrade', (req, socket: net.Socket, head) => this.handleUpgrade(req, socket, head));
    server.on('connection', (s: net.Socket) => this.track(s));
    server.on('clientError', (_err, socket) => socket.destroy());
    this.server = server;
    const listener = net.createServer((sock) => this.admit(sock));
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(port, host, () => {
        listener.off('error', reject);
        resolve();
      });
    });
    this.listener = listener;
    this.settings.port = this.port;
    return this.port;
  }

  async stop(): Promise<void> {
    const l = this.listener;
    this.listener = null;
    this.server = null;
    for (const sock of this.sockets) sock.destroy();
    this.sockets.clear();
    for (const p of this.accessPending.values()) {
      clearTimeout(p.timer);
      p.sockets.forEach((s) => s.destroy());
    }
    this.accessPending.clear();
    if (l) await new Promise<void>((r) => l.close(() => r()));
  }

  // ---------- Access control ----------

  /** Gate every new TCP connection: localhost always, remembered devices per the lists, others wait for a decision. */
  private admit(sock: net.Socket) {
    sock.on('error', () => undefined);
    const ip = normalizeIp(sock.remoteAddress ?? '');
    if (isLoopback(ip) || this.settings.accessAllow.includes(ip)) {
      this.server?.emit('connection', sock);
      return;
    }
    if (this.settings.accessDeny.includes(ip)) {
      sock.destroy();
      return;
    }
    let p = this.accessPending.get(ip);
    if (!p) {
      const req: AccessRequest = { ip, firstSeen: Date.now(), waiting: 0 };
      const timer = setTimeout(() => this.resolveAccess(ip, false, false), this.accessTimeoutMs);
      p = { req, sockets: [], timer };
      this.accessPending.set(ip, p);
      p.sockets.push(sock);
      req.waiting = 1;
      this.emit('access-request', { ...req });
    } else {
      p.sockets.push(sock);
      p.req.waiting = p.sockets.length;
    }
    sock.on('close', () => {
      const cur = this.accessPending.get(ip);
      if (cur) cur.sockets = cur.sockets.filter((s) => s !== sock);
    });
  }

  listAccessRequests(): AccessRequest[] {
    return [...this.accessPending.values()].map((p) => ({ ...p.req, waiting: p.sockets.length }));
  }

  /** Allow or deny a device. `remember` adds it to the allow/deny list in settings. */
  resolveAccess(ip: string, allow: boolean, remember = true): void {
    const p = this.accessPending.get(ip);
    if (remember) {
      const allowList = this.settings.accessAllow.filter((x) => x !== ip);
      const denyList = this.settings.accessDeny.filter((x) => x !== ip);
      (allow ? allowList : denyList).push(ip);
      this.settings = { ...this.settings, accessAllow: allowList, accessDeny: denyList };
      this.emit('access-changed', this.getSettings());
    }
    if (!p) return;
    clearTimeout(p.timer);
    this.accessPending.delete(ip);
    for (const s of p.sockets) {
      if (s.destroyed) continue;
      if (allow) this.server?.emit('connection', s);
      else s.destroy();
    }
    this.emit('access-resolved', ip);
  }

  /** A remote client must not use Sieve to reach services on this Mac (or other loopback / link-local addresses). */
  private forbiddenForClient(clientIp: string | null | undefined, host: string): boolean {
    const ip = normalizeIp(clientIp ?? '');
    if (!ip || isLoopback(ip)) return false;
    const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (h === 'localhost' || h.endsWith('.localhost')) return true;
    const target = normalizeIp(h);
    if (isLoopback(target) || target === '0.0.0.0' || target === '::' || /^169\.254\./.test(target) || /^fe80:/i.test(target)) return true;
    return localInterfaceAddresses().includes(target);
  }

  private refuse(res: http.ServerResponse | null, socket: net.Socket, host: string) {
    const body = `Sieve: devices on the network can't use this proxy to reach ${host} on this Mac.`;
    if (res) {
      res.writeHead(403, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    } else {
      socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    }
  }

  private track(s: net.Socket) {
    this.sockets.add(s);
    s.on('close', () => this.sockets.delete(s));
    s.on('error', () => undefined);
  }

  private shouldDecrypt(host: string): boolean {
    const s = this.settings;
    if (!s.sslProxying) return false;
    if (s.sslExclude.length && hostMatches(host, s.sslExclude)) return false;
    if (s.sslInclude.length && !hostMatches(host, s.sslInclude)) return false;
    return true;
  }

  private newFlow(partial: Partial<Flow> & Pick<Flow, 'method' | 'url' | 'scheme' | 'host' | 'port' | 'path'>): Flow {
    return {
      id: this.nextId++,
      startedAt: Date.now(),
      duration: null,
      state: 'pending',
      requestHeaders: {},
      requestBody: null,
      requestBodyEncoding: 'utf8',
      requestSize: 0,
      status: null,
      statusText: null,
      responseHeaders: {},
      responseBody: null,
      responseBodyEncoding: 'utf8',
      responseSize: 0,
      contentType: null,
      graphql: null,
      appliedRules: [],
      mocked: false,
      error: null,
      certError: null,
      clientAddress: null,
      ...partial,
    };
  }

  private publish(flow: Flow, update = false) {
    if (!this.recording) return;
    this.emit(update ? 'flow-update' : 'flow', { ...flow });
  }

  private shouldVerify(host: string): boolean {
    if (!this.settings.verifyUpstream) return false;
    return !(this.settings.insecureHosts.length && hostMatches(host, this.settings.insecureHosts));
  }

  // ---------- Breakpoints ----------

  listBreakpoints(): Breakpoint[] {
    return [...this.paused.values()].map((p) => p.bp);
  }

  resolveBreakpoint(id: string, decision: BreakpointDecision): boolean {
    const p = this.paused.get(id);
    if (!p) return false;
    this.paused.delete(id);
    p.resolve(decision);
    this.emit('breakpoint-resolved', id);
    return true;
  }

  /** Continue every paused exchange unchanged (e.g. when breakpoints are switched off). */
  resolveAllBreakpoints(): void {
    for (const id of [...this.paused.keys()]) this.resolveBreakpoint(id, { action: 'continue' });
  }

  private pause(
    flow: Flow,
    phase: Breakpoint['phase'],
    rule: Rule,
    request: PausedRequest,
    response: PausedResponse | undefined,
    socket: net.Socket,
  ): Promise<BreakpointDecision> {
    const bp: Breakpoint = {
      id: `bp${this.bpSeq++}`,
      flowId: flow.id,
      phase,
      ruleId: rule.id,
      ruleName: rule.name,
      pausedAt: Date.now(),
      request,
      ...(response ? { response } : {}),
    };
    const prevState = flow.state;
    flow.state = 'paused';
    this.publish(flow, true);
    return new Promise<BreakpointDecision>((resolve) => {
      const onClose = () => this.resolveBreakpoint(bp.id, { action: 'abort' });
      socket.once('close', onClose);
      this.paused.set(bp.id, {
        bp,
        resolve: (d) => {
          socket.off('close', onClose);
          flow.state = prevState;
          resolve(d);
        },
      });
      this.emit('breakpoint', bp);
    });
  }

  // ---------- Throttling ----------

  private throttleFor(host: string): ThrottleSettings | null {
    const t = this.settings.throttle;
    if (!t || t.profile === 'off') return null;
    if (t.hosts.length && !hostMatches(host, t.hosts)) return null;
    if (!t.downKbps && !t.upKbps && !t.latencyMs && !t.jitterMs && !t.lossPct) return null;
    return t;
  }

  private async sendBody(res: http.ServerResponse, body: Buffer | undefined, t: ThrottleSettings | null): Promise<void> {
    if (!body || body.length === 0 || !t || !t.downKbps) {
      res.end(body);
      return;
    }
    const tickMs = 50;
    const perTick = Math.max(1, Math.floor((t.downKbps * 1000) / 8 / (1000 / tickMs)));
    for (let i = 0; i < body.length; i += perTick) {
      if (res.destroyed) return;
      res.write(body.subarray(i, i + perTick));
      if (i + perTick < body.length) await sleep(tickMs);
    }
    res.end();
  }

  // ---------- CONNECT (HTTPS / tunnels) ----------

  private handleConnect(req: http.IncomingMessage, socket: net.Socket, head: Buffer) {
    const [hostRaw, portRaw] = splitHostPort(req.url ?? '', 443);
    const host = hostRaw;
    const port = portRaw;
    if (this.forbiddenForClient(req.socket.remoteAddress, host)) {
      this.refuse(null, socket, host);
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\nProxy-agent: Sieve\r\n\r\n');

    const decrypt = this.shouldDecrypt(host);
    const onFirst = (first: Buffer) => {
      socket.pause();
      const isTls = first[0] === 0x16;
      if (isTls && decrypt) {
        this.mitmTls(prefixedStream(socket, first), host, port, socket);
      } else if (!isTls && first.length > 0 && /^[A-Z]+ /.test(first.subarray(0, 10).toString('latin1'))) {
        // Plain HTTP inside a CONNECT tunnel.
        const stream = prefixedStream(socket, first) as unknown as TaggedSocket;
        stream.__sieveTarget = { host, port, secure: false };
        Object.defineProperty(stream, 'remoteAddress', { value: socket.remoteAddress });
        (stream as unknown as { setTimeout: () => void }).setTimeout = () => stream;
        this.server!.emit('connection', stream);
      } else {
        socket.unshift(first);
        this.tunnel(socket, host, port, req);
      }
    };
    if (head && head.length) onFirst(head);
    else socket.once('data', onFirst);
  }

  private tunnel(socket: net.Socket, host: string, port: number, req: http.IncomingMessage) {
    const flow = this.newFlow({
      method: 'CONNECT',
      url: `https://${host}:${port}`,
      scheme: 'https',
      host,
      port,
      path: '',
      state: 'tunnel',
      clientAddress: req.socket.remoteAddress ?? null,
    });
    this.publish(flow);
    const upstream = net.connect(port, host, () => {
      socket.pipe(upstream);
      upstream.pipe(socket);
      socket.resume();
    });
    let up = 0;
    let down = 0;
    socket.on('data', (c) => (up += c.length));
    upstream.on('data', (c) => (down += c.length));
    const done = (err?: Error) => {
      if (flow.duration !== null) return;
      flow.duration = Date.now() - flow.startedAt;
      flow.requestSize = up;
      flow.responseSize = down;
      if (err) flow.error = err.message;
      this.publish(flow, true);
      socket.destroy();
      upstream.destroy();
    };
    upstream.on('error', done);
    upstream.on('close', () => done());
    socket.on('close', () => done());
  }

  private mitmTls(socket: Duplex, host: string, port: number, raw: net.Socket) {
    const isIp = net.isIP(host) !== 0;
    const tlsSocket = new tls.TLSSocket(socket as net.Socket, {
      isServer: true,
      ALPNProtocols: ['http/1.1'],
      secureContext: this.ca.secureContext(host),
      SNICallback: (servername, cb) => {
        try {
          cb(null, this.ca.secureContext(servername || host));
        } catch (e) {
          cb(e as Error);
        }
      },
    }) as TaggedSocket;
    tlsSocket.__sieveTarget = { host, port, secure: true };
    tlsSocket.on('secure', () => {
      const sni = (tlsSocket as unknown as { servername?: string }).servername;
      if (sni && isIp) tlsSocket.__sieveTarget = { host: sni, port, secure: true };
    });
    tlsSocket.on('error', () => raw.destroy());
    Object.defineProperty(tlsSocket, 'remoteAddress', { value: raw.remoteAddress, configurable: true });
    this.track(tlsSocket);
    this.server!.emit('connection', tlsSocket);
  }

  // ---------- WebSocket / upgrades ----------

  private handleUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer) {
    const target = this.resolveTarget(req);
    if (!target) {
      socket.destroy();
      return;
    }
    if (this.forbiddenForClient(req.socket.remoteAddress, target.host)) {
      this.refuse(null, socket, target.host);
      return;
    }
    const scheme = target.secure ? 'wss' : 'ws';
    const flow = this.newFlow({
      method: req.method ?? 'GET',
      url: `${scheme}://${target.hostHeader}${target.path}`,
      scheme,
      host: target.host,
      port: target.port,
      path: target.path,
      requestHeaders: headersFromRaw(req.rawHeaders),
      clientAddress: req.socket.remoteAddress ?? null,
    });
    this.publish(flow);
    const connectOpts = { host: target.host, port: target.port };
    const upstream: net.Socket = target.secure
      ? tls.connect({ ...connectOpts, servername: net.isIP(target.host) ? undefined : target.host, rejectUnauthorized: this.shouldVerify(target.host), ca: upstreamCAs() })
      : net.connect(connectOpts);
    const onReady = () => {
      const lines = [`${req.method} ${target.path} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        if (/^proxy-/i.test(k)) continue;
        lines.push(`${k}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) upstream.write(head);
      let headerBuf = Buffer.alloc(0);
      const onData = (c: Buffer) => {
        headerBuf = Buffer.concat([headerBuf, c]);
        const idx = headerBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        upstream.off('data', onData);
        const headText = headerBuf.subarray(0, idx).toString('latin1');
        const [statusLine, ...hdrs] = headText.split('\r\n');
        const m = /^HTTP\/\d\.\d (\d{3}) ?(.*)$/.exec(statusLine);
        flow.status = m ? Number(m[1]) : null;
        flow.statusText = m ? m[2] : null;
        const rh: string[] = [];
        for (const h of hdrs) {
          const c2 = h.indexOf(':');
          if (c2 > 0) rh.push(h.slice(0, c2).trim(), h.slice(c2 + 1).trim());
        }
        flow.responseHeaders = headersFromRaw(rh);
        flow.state = 'complete';
        flow.duration = Date.now() - flow.startedAt;
        this.publish(flow, true);
        socket.write(headerBuf);
        upstream.pipe(socket);
        socket.pipe(upstream);
      };
      upstream.on('data', onData);
    };
    upstream.once(target.secure ? 'secureConnect' : 'connect', onReady);
    upstream.on('error', (err) => {
      flow.state = 'error';
      flow.error = err.message;
      const cert = certProblem(err);
      if (cert) {
        flow.certError = { code: cert.code, host: target.host };
        flow.error = `Certificate check failed for ${target.host}: ${cert.text}`;
      }
      this.publish(flow, true);
      socket.destroy();
    });
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
  }

  private resolveTarget(req: http.IncomingMessage):
    | { host: string; port: number; secure: boolean; path: string; hostHeader: string }
    | null {
    const tagged = (req.socket as TaggedSocket).__sieveTarget;
    const url = req.url ?? '/';
    if (tagged) {
      const hostHeader = req.headers.host ?? (tagged.port === (tagged.secure ? 443 : 80) ? tagged.host : `${tagged.host}:${tagged.port}`);
      const [hhHost] = splitHostPort(hostHeader, tagged.port);
      // Prefer the Host header when the CONNECT target was an IP.
      const host = net.isIP(tagged.host) && hhHost ? hhHost : tagged.host;
      return { host, port: tagged.port, secure: tagged.secure, path: url, hostHeader };
    }
    if (/^(https?|wss?):\/\//i.test(url)) {
      const u = new URL(url);
      const secure = u.protocol === 'https:' || u.protocol === 'wss:';
      const port = u.port ? Number(u.port) : secure ? 443 : 80;
      return { host: u.hostname.replace(/^\[|\]$/g, ''), port, secure, path: u.pathname + u.search, hostHeader: u.host };
    }
    // Transparent / direct request: rely on Host header.
    const hostHeader = req.headers.host;
    if (!hostHeader) return null;
    const [host, port] = splitHostPort(hostHeader, 80);
    if (this.isSelf(host, port)) return null;
    return { host, port, secure: false, path: url, hostHeader };
  }

  private isSelf(host: string, port: number): boolean {
    return port === this.port && ['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(host);
  }

  // ---------- HTTP request handling ----------

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    const target = this.resolveTarget(req);
    if (!target) {
      this.serveInfo(req, res);
      return;
    }
    if (this.forbiddenForClient(req.socket.remoteAddress, target.host)) {
      this.refuse(res, req.socket, target.host);
      return;
    }
    const scheme = target.secure ? 'https' : 'http';
    const defaultPort = target.secure ? 443 : 80;
    const authority = target.port === defaultPort ? target.host : `${target.host}:${target.port}`;
    let url = `${scheme}://${authority}${target.path}`;
    let method = (req.method ?? 'GET').toUpperCase();
    let reqHeaders = headersFromRaw(req.rawHeaders);
    for (const h of HOP_BY_HOP) if (h !== 'transfer-encoding') deleteHeader(reqHeaders, h);

    let reqBody = await readBody(req);
    const reqEncoding = getHeader(reqHeaders, 'content-encoding');
    let decodedReq = decode(reqBody, reqEncoding);
    const reqCt = getHeader(reqHeaders, 'content-type') ?? null;
    let reqText = isTextContentType(reqCt) || looksLikeText(decodedReq) ? decodedReq.toString('utf8') : null;
    const graphql = detectGraphQL(method, url, reqCt, reqText);

    const flow = this.newFlow({
      method,
      url,
      scheme,
      host: target.host,
      port: target.port,
      path: target.path,
      requestHeaders: { ...reqHeaders },
      requestSize: reqBody.length,
      graphql,
      clientAddress: req.socket.remoteAddress ?? null,
    });
    const shownReq = bodyForDisplay(decodedReq, reqCt, this.settings.maxBodyCapture);
    flow.requestBody = shownReq.text;
    flow.requestBodyEncoding = shownReq.enc;

    const matches = findMatchingRules(this.rules, { method, url, requestBody: reqText, graphql });
    let delay = 0;
    let reqModified = false;

    // 1. Request-side rules
    for (const { rule, result } of matches) {
      delay = Math.max(delay, rule.delayMs ?? 0);
      const a = rule.action;
      if (a.type !== 'modifyRequest') continue;
      flow.appliedRules.push(rule.id);
      if (a.urlRewrite?.find) {
        try {
          const re = new RegExp(a.urlRewrite.find, 'i');
          url = url.replace(re, a.urlRewrite.replace);
        } catch {
          /* validated in UI */
        }
      }
      url = applyQueryEdits(url, a.setQuery, a.removeQuery);
      reqHeaders = applyHeaderEdits(reqHeaders, a.setHeaders, a.removeHeaders);
      if (reqText !== null) {
        let next = applyBodyEdit(reqText, a.body);
        if (a.graphqlVariables) next = patchGraphQLVariables(next, a.graphqlVariables, result.graphqlIndexes);
        if (next !== reqText) {
          reqText = next;
          reqModified = true;
        }
      } else if (a.body.mode === 'replace') {
        reqText = a.body.body;
        reqModified = true;
      }
    }
    if (reqModified && reqText !== null) {
      decodedReq = Buffer.from(reqText, 'utf8');
      reqBody = decodedReq;
      deleteHeader(reqHeaders, 'content-encoding');
      deleteHeader(reqHeaders, 'transfer-encoding');
      setHeader(reqHeaders, 'content-length', String(reqBody.length));
    }
    if (flow.appliedRules.length) {
      flow.url = url;
      try {
        const u = new URL(url);
        flow.host = u.hostname;
        flow.path = u.pathname + u.search;
      } catch {
        /* keep original */
      }
      flow.requestHeaders = { ...reqHeaders };
      const shown = bodyForDisplay(decodedReq, reqCt, this.settings.maxBodyCapture);
      flow.requestBody = shown.text;
      flow.requestBodyEncoding = shown.enc;
    }
    this.publish(flow);

    // Network conditions: dropped requests, latency, upload bandwidth.
    const throttle = this.throttleFor(target.host);
    if (throttle) {
      if (throttle.lossPct > 0 && Math.random() * 100 < throttle.lossPct) {
        await sleep(Math.min(throttle.latencyMs, 3000));
        flow.state = 'error';
        flow.error = `Dropped by network profile (${throttle.profile})`;
        flow.duration = Date.now() - flow.startedAt;
        this.publish(flow, true);
        req.socket.destroy();
        return;
      }
      const wait = throttle.latencyMs + Math.random() * throttle.jitterMs + (throttle.upKbps ? (reqBody.length * 8) / throttle.upKbps : 0);
      if (wait > 0) await sleep(wait);
    }

    const bpRule = matches.find((m) => m.rule.action.type === 'breakpoint')?.rule;
    const bpAction = bpRule?.action.type === 'breakpoint' ? bpRule.action : null;
    if (bpRule && bpAction?.request) {
      if (!flow.appliedRules.includes(bpRule.id)) flow.appliedRules.push(bpRule.id);
      const decision = await this.pause(
        flow,
        'request',
        bpRule,
        { method, url, headers: { ...reqHeaders }, body: reqText },
        undefined,
        req.socket,
      );
      if (decision.action === 'abort') {
        flow.state = 'error';
        flow.error = 'Aborted at breakpoint';
        flow.duration = Date.now() - flow.startedAt;
        this.publish(flow, true);
        req.socket.destroy();
        return;
      }
      if (decision.request) {
        const e = decision.request;
        method = e.method.toUpperCase();
        url = e.url;
        reqHeaders = { ...e.headers };
        if (e.body !== null && e.body !== reqText) {
          reqText = e.body;
          decodedReq = Buffer.from(e.body, 'utf8');
          reqBody = decodedReq;
          deleteHeader(reqHeaders, 'content-encoding');
          setHeader(reqHeaders, 'content-length', String(reqBody.length));
        }
        flow.method = method;
        flow.url = url;
        try {
          const u = new URL(url);
          flow.host = u.hostname;
          flow.path = u.pathname + u.search;
        } catch {
          /* keep */
        }
        flow.requestHeaders = { ...reqHeaders };
        const shown = bodyForDisplay(decodedReq, reqCt, this.settings.maxBodyCapture);
        flow.requestBody = shown.text;
        flow.requestBodyEncoding = shown.enc;
      }
      this.publish(flow, true);
    }

    // Response breakpoint: lets the user edit status, headers and body before the app sees them.
    const pauseResponse = async (status: number, headers: Headers, body: Buffer, ct: string | null) => {
      if (!bpRule || !bpAction?.response) return { status, headers, body, edited: false, aborted: false };
      if (!flow.appliedRules.includes(bpRule.id)) flow.appliedRules.push(bpRule.id);
      const text = isTextContentType(ct) || looksLikeText(body) ? body.toString('utf8') : null;
      const decision = await this.pause(
        flow,
        'response',
        bpRule,
        { method, url, headers: { ...reqHeaders }, body: reqText },
        { status, headers: { ...headers }, body: text },
        req.socket,
      );
      if (decision.action === 'abort') return { status, headers, body, edited: false, aborted: true };
      const r = decision.response;
      if (!r) return { status, headers, body, edited: false, aborted: false };
      const newBody = r.body !== null && r.body !== text ? Buffer.from(r.body, 'utf8') : body;
      return { status: r.status, headers: { ...r.headers }, body: newBody, edited: true, aborted: false };
    };
    const abortAtResponse = () => {
      flow.state = 'error';
      flow.error = 'Aborted at breakpoint';
      flow.duration = Date.now() - flow.startedAt;
      this.publish(flow, true);
      req.socket.destroy();
    };

    // 2. Block / mock short-circuit
    const blocking = matches.find((m) => m.rule.action.type === 'block' || m.rule.action.type === 'mock');
    if (blocking) {
      const a = blocking.rule.action as Extract<Rule["action"], { type: "mock" | "block" }>;
      flow.appliedRules.push(blocking.rule.id);
      if (delay) await sleep(delay);
      if (a.type === 'block' && a.mode === 'reset') {
        flow.state = 'error';
        flow.error = 'Blocked by rule (connection reset)';
        flow.duration = Date.now() - flow.startedAt;
        this.publish(flow, true);
        req.socket.destroy();
        return;
      }
      const status = a.type === 'mock' ? a.status : (a.status ?? 403);
      const headers: Headers = {};
      let body = Buffer.alloc(0);
      if (a.type === 'mock') {
        for (const h of a.headers) if (h.name.trim()) setHeader(headers, h.name.trim(), h.value);
        body = Buffer.from(a.body, 'utf8');
        if (!getHeader(headers, 'content-type')) {
          const t = a.body.trimStart();
          setHeader(headers, 'content-type', t.startsWith('{') || t.startsWith('[') ? 'application/json' : 'text/plain; charset=utf-8');
        }
      }
      setHeader(headers, 'x-sieve-mocked', blocking.rule.name || blocking.rule.id);
      flow.mocked = true;
      let finalStatus = status;
      let finalHeaders = headers;
      const paused = await pauseResponse(status, headers, body, getHeader(headers, 'content-type') ?? null);
      if (paused.aborted) return abortAtResponse();
      if (paused.edited) {
        finalStatus = paused.status;
        finalHeaders = paused.headers;
        body = Buffer.from(paused.body);
      }
      setHeader(finalHeaders, 'content-length', String(body.length));
      this.finishFlow(flow, finalStatus, STATUS_TEXT[finalStatus] ?? '', finalHeaders, body);
      res.writeHead(finalStatus, STATUS_TEXT[finalStatus] ?? '', finalHeaders as http.OutgoingHttpHeaders);
      await this.sendBody(res, body, throttle);
      return;
    }

    // 3. Forward upstream
    let upstreamUrl: URL;
    try {
      upstreamUrl = new URL(url);
    } catch {
      throw new Error(`Invalid URL after rewrite: ${url}`);
    }
    const isHttps = upstreamUrl.protocol === 'https:';
    const outHeaders: Headers = { ...reqHeaders };
    if (url !== flow.url || flow.appliedRules.length) setHeader(outHeaders, 'host', upstreamUrl.host);
    if (!getHeader(outHeaders, 'host')) setHeader(outHeaders, 'host', upstreamUrl.host);
    deleteHeader(outHeaders, 'transfer-encoding');
    if (reqBody.length || ['POST', 'PUT', 'PATCH'].includes(method)) setHeader(outHeaders, 'content-length', String(reqBody.length));

    const respRules = matches.filter((m) => m.rule.action.type === 'modifyResponse');

    const upstreamReq = (isHttps ? https : http).request({
      protocol: upstreamUrl.protocol,
      hostname: upstreamUrl.hostname.replace(/^\[|\]$/g, ''),
      port: upstreamUrl.port || (isHttps ? 443 : 80),
      method,
      path: upstreamUrl.pathname + upstreamUrl.search,
      headers: outHeaders as http.OutgoingHttpHeaders,
      rejectUnauthorized: this.shouldVerify(upstreamUrl.hostname),
      ca: isHttps ? upstreamCAs() : undefined,
      servername: isHttps && !net.isIP(upstreamUrl.hostname) ? upstreamUrl.hostname : undefined,
      agent: false,
    });

    await new Promise<void>((resolve) => {
      upstreamReq.on('error', (err) => {
        flow.state = 'error';
        flow.error = err.message;
        flow.duration = Date.now() - flow.startedAt;
        const cert = certProblem(err);
        if (cert) {
          flow.certError = { code: cert.code, host: upstreamUrl.hostname };
          flow.error = `Certificate check failed for ${upstreamUrl.hostname}: ${cert.text}. Sieve stopped the request because the connection may not be private.`;
        }
        this.publish(flow, true);
        if (!res.headersSent) {
          const body = cert
            ? `Sieve refused to connect to ${upstreamUrl.hostname}: its TLS certificate is not valid (${cert.text}). If this is a staging server with a self-signed certificate, add it to "Skip certificate checks" in Sieve.`
            : `Sieve could not reach ${upstreamUrl.host}: ${err.message}`;
          res.writeHead(502, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) });
          res.end(body);
        } else res.destroy();
        resolve();
      });
      upstreamReq.on('response', async (up) => {
        try {
          const status = up.statusCode ?? 502;
          let headers = headersFromRaw(up.rawHeaders);
          for (const h of HOP_BY_HOP) deleteHeader(headers, h);
          const ct = getHeader(headers, 'content-type') ?? null;

          // Stream server-sent events and other long-lived bodies untouched when no rule needs the body.
          const streaming = (ct ?? '').includes('text/event-stream') || (ct ?? '').includes('multipart/x-mixed-replace');
          if (streaming && respRules.length === 0) {
            this.finishFlow(flow, status, up.statusMessage ?? '', headers, Buffer.alloc(0), true);
            res.writeHead(status, up.statusMessage, headers as http.OutgoingHttpHeaders);
            up.pipe(res);
            up.on('end', resolve);
            up.on('error', () => resolve());
            return;
          }

          const raw = await readBody(up);
          let finalStatus = status;
          let finalStatusText = up.statusMessage ?? '';
          let outBody = raw;
          const enc = getHeader(headers, 'content-encoding');
          let decoded = decode(raw, enc);

          if (respRules.length) {
            let text = decoded.toString('utf8');
            for (const { rule, result } of respRules) {
              const a = rule.action;
              if (a.type !== 'modifyResponse') continue;
              flow.appliedRules.push(rule.id);
              if (a.status) {
                finalStatus = a.status;
                finalStatusText = STATUS_TEXT[a.status] ?? '';
              }
              headers = applyHeaderEdits(headers, a.setHeaders, a.removeHeaders);
              text = applyBodyEdit(text, a.body, result.graphqlIndexes);
            }
            decoded = Buffer.from(text, 'utf8');
            outBody = decoded;
            deleteHeader(headers, 'content-encoding');
          }
          const paused = await pauseResponse(finalStatus, headers, decoded, getHeader(headers, 'content-type') ?? null);
          if (paused.aborted) {
            abortAtResponse();
            resolve();
            return;
          }
          if (paused.edited) {
            finalStatus = paused.status;
            finalStatusText = STATUS_TEXT[finalStatus] ?? '';
            headers = paused.headers;
            if (paused.body !== decoded) {
              decoded = paused.body;
              outBody = decoded;
              deleteHeader(headers, 'content-encoding');
              setHeader(headers, 'content-length', String(outBody.length));
            }
          }
          if (delay) await sleep(delay);
          if (outBody !== raw || respRules.length) setHeader(headers, 'content-length', String(outBody.length));
          else if (!getHeader(headers, 'content-length')) setHeader(headers, 'content-length', String(outBody.length));

          flow.contentType = ct;
          this.finishFlow(flow, finalStatus, finalStatusText, headers, decoded, false, raw.length);
          res.writeHead(finalStatus, finalStatusText, headers as http.OutgoingHttpHeaders);
          await this.sendBody(res, method === 'HEAD' ? undefined : outBody, throttle);
        } catch (err) {
          flow.state = 'error';
          flow.error = (err as Error).message;
          this.publish(flow, true);
          res.destroy();
        }
        resolve();
      });
      upstreamReq.end(reqBody);
    });
  }

  private finishFlow(
    flow: Flow,
    status: number,
    statusText: string,
    headers: Headers,
    decodedBody: Buffer,
    streaming = false,
    wireSize?: number,
  ) {
    flow.status = status;
    flow.statusText = statusText;
    flow.responseHeaders = { ...headers };
    flow.contentType = getHeader(headers, 'content-type') ?? null;
    flow.responseSize = wireSize ?? decodedBody.length;
    if (!streaming) {
      const shown = bodyForDisplay(decodedBody, flow.contentType, this.settings.maxBodyCapture);
      flow.responseBody = shown.text;
      flow.responseBodyEncoding = shown.enc;
    }
    flow.state = 'complete';
    flow.duration = Date.now() - flow.startedAt;
    this.publish(flow, true);
  }

  /** Requests sent directly to the proxy (e.g. http://localhost:9090/ssl from a device) serve the CA cert. */
  private serveInfo(req: http.IncomingMessage, res: http.ServerResponse) {
    const p = (req.url ?? '/').split('?')[0];
    if (p === '/ssl' || p === '/cert' || p === '/sieve-ca.pem' || p === '/sieve-ca.crt') {
      const body = this.ca.certPem;
      res.writeHead(200, {
        'content-type': p.endsWith('.pem') ? 'application/x-pem-file' : 'application/x-x509-ca-cert',
        'content-disposition': 'attachment; filename="sieve-ca.crt"',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    const body = `<!doctype html><meta name=viewport content="width=device-width"><title>Sieve</title>
<body style="font-family:-apple-system,sans-serif;padding:24px"><h2>Sieve proxy is running</h2>
<p><a href="/ssl">Download the Sieve root certificate</a></p></body>`;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  }
}

/**
 * Wrap a socket in a JS Duplex that replays `first` before the rest of the socket's data.
 * (TLSSocket reads straight from a net.Socket's native handle, which would skip unshifted bytes.)
 */
function prefixedStream(socket: net.Socket, first: Buffer): Duplex {
  const duplex = new Duplex({
    read() {
      socket.resume();
    },
    write(chunk, enc, cb) {
      socket.write(chunk, enc, cb);
    },
    final(cb) {
      socket.end();
      cb();
    },
    destroy(err, cb) {
      socket.destroy();
      cb(err);
    },
  });
  socket.on('data', (d: Buffer) => {
    if (!duplex.push(d)) socket.pause();
  });
  socket.on('end', () => duplex.push(null));
  socket.on('close', () => duplex.destroy());
  socket.on('error', (e) => duplex.destroy(e));
  duplex.push(first);
  return duplex;
}

let caCache: string[] | undefined;
/**
 * Node's bundled Mozilla roots plus the OS trust store (macOS Keychain), so servers signed by a
 * company CA that the Mac trusts also pass. Falls back to Node's default when unavailable.
 */
function upstreamCAs(): string[] | undefined {
  if (caCache !== undefined) return caCache.length ? caCache : undefined;
  const get = (tls as unknown as { getCACertificates?: (t: string) => string[] }).getCACertificates;
  try {
    caCache = get ? [...new Set([...get('default'), ...get('system')])] : [];
  } catch {
    caCache = [];
  }
  return caCache.length ? caCache : undefined;
}

const CERT_ERRORS: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: 'self-signed certificate',
  SELF_SIGNED_CERT_IN_CHAIN: 'self-signed certificate in the chain',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'issuer is not trusted',
  UNABLE_TO_GET_ISSUER_CERT: 'issuer is not trusted',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'issuer is not trusted',
  CERT_UNTRUSTED: 'certificate is not trusted',
  CERT_HAS_EXPIRED: 'certificate has expired',
  CERT_NOT_YET_VALID: 'certificate is not valid yet',
  ERR_TLS_CERT_ALTNAME_INVALID: 'certificate is for a different host name',
  CERT_REVOKED: 'certificate was revoked',
  INVALID_CA: 'invalid certificate authority',
};

function certProblem(err: Error): { code: string; text: string } | null {
  const code = (err as NodeJS.ErrnoException).code ?? '';
  return CERT_ERRORS[code] ? { code, text: CERT_ERRORS[code] } : null;
}

export function normalizeIp(ip: string): string {
  return ip.replace(/^::ffff:/i, '').toLowerCase();
}

export function isLoopback(ip: string): boolean {
  const n = normalizeIp(ip);
  return n === '::1' || /^127\./.test(n);
}

function localInterfaceAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) for (const i of list ?? []) out.push(normalizeIp(i.address));
  return out;
}

export function splitHostPort(input: string, defaultPort: number): [string, number] {
  if (input.startsWith('[')) {
    const end = input.indexOf(']');
    const host = input.slice(1, end);
    const rest = input.slice(end + 1);
    return [host, rest.startsWith(':') ? Number(rest.slice(1)) : defaultPort];
  }
  const idx = input.lastIndexOf(':');
  if (idx > -1 && input.indexOf(':') === idx) return [input.slice(0, idx), Number(input.slice(idx + 1)) || defaultPort];
  return [input, defaultPort];
}
