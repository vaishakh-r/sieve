import type { Flow } from './types';
import { compileRegex, wildcardToRegex } from './util';

/**
 * Filter query language used by the filter bar.
 *
 *   free text            matches URL, method, GraphQL operation name (case-insensitive)
 *   /regex/              regex against the full URL
 *   host:api.*.com       wildcard host match
 *   path:/v1/users       substring of path (or /regex/)
 *   method:POST,PUT      one of the methods
 *   status:404  status:4xx  status:200-299  status:>=400
 *   gql:GetUser  op:GetUser  gql:/^Get/   GraphQL operation name (gql:* = any GraphQL)
 *   gqltype:mutation     GraphQL operation type
 *   type:json|html|image|js|css|xml|font|media|graphql|ws
 *   header:x-trace-id    request or response header present (header:name=value for substring)
 *   body:"some text"     request or response body contains
 *   size:>10kb  duration:>500   (ms)
 *   is:error is:mocked is:modified is:pending
 *   -token               negate any token
 *
 * Tokens are AND-ed, except several positive host: or gql: tokens, which are OR-ed. Values may be "quoted" to include spaces.
 */

export type FlowPredicate = (flow: Flow) => boolean;

export interface FilterParseResult {
  predicate: FlowPredicate;
  errors: string[];
  tokens: { raw: string; key: string | null; value: string; negate: boolean }[];
}

function tokenize(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote = false;
  let inRegex = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === '"' && !inRegex) {
      quote = !quote;
      continue;
    }
    if (c === '/' && !quote) {
      const atValueStart = cur === '' || cur === '-' || cur.endsWith(':');
      if (!inRegex && atValueStart) inRegex = true;
      else if (inRegex) {
        // closing slash: consume trailing flags
        cur += c;
        while (i + 1 < input.length && /[gimsuy]/.test(input[i + 1])) cur += input[++i];
        inRegex = false;
        continue;
      }
    }
    if (/\s/.test(c) && !quote && !inRegex) {
      if (cur) out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

function parseSize(v: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|k|mb|m)?$/i.exec(v);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = (m[2] ?? 'b').toLowerCase();
  return unit.startsWith('k') ? n * 1024 : unit.startsWith('m') ? n * 1024 * 1024 : n;
}

function numericCompare(v: string, parse: (s: string) => number | null): ((n: number | null) => boolean) | null {
  const m = /^(>=|<=|>|<|=)?(.+)$/.exec(v);
  if (!m) return null;
  const range = /^(.+)-(.+)$/.exec(m[2]);
  if (!m[1] && range) {
    const lo = parse(range[1]);
    const hi = parse(range[2]);
    if (lo === null || hi === null) return null;
    return (n) => n !== null && n >= lo && n <= hi;
  }
  const target = parse(m[2]);
  if (target === null) return null;
  switch (m[1]) {
    case '>':
      return (n) => n !== null && n > target;
    case '<':
      return (n) => n !== null && n < target;
    case '>=':
      return (n) => n !== null && n >= target;
    case '<=':
      return (n) => n !== null && n <= target;
    default:
      return (n) => n === target;
  }
}

export function flowKind(flow: Flow): string {
  if (flow.scheme === 'ws' || flow.scheme === 'wss' || flow.status === 101) return 'ws';
  if (flow.graphql) return 'graphql';
  const ct = (flow.contentType ?? '').toLowerCase();
  if (ct.includes('json')) return 'json';
  if (ct.includes('html')) return 'html';
  if (ct.startsWith('image/')) return 'image';
  if (ct.includes('javascript') || ct.includes('ecmascript')) return 'js';
  if (ct.includes('css')) return 'css';
  if (ct.includes('xml')) return 'xml';
  if (ct.includes('font')) return 'font';
  if (ct.startsWith('video/') || ct.startsWith('audio/')) return 'media';
  if (ct.startsWith('text/')) return 'text';
  return 'other';
}

function textMatcher(value: string): ((s: string | null | undefined) => boolean) | null {
  if (/^\/.*\/[gimsuy]*$/s.test(value) && value.length > 1) {
    const re = compileRegex(value);
    if (!re) return null;
    return (s) => !!s && re.test(s);
  }
  const lower = value.toLowerCase();
  return (s) => !!s && s.toLowerCase().includes(lower);
}

function headerHas(h: Flow['requestHeaders'], name: string, value?: string): boolean {
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() !== name.toLowerCase()) continue;
    if (value === undefined) return true;
    const s = Array.isArray(v) ? v.join(', ') : v;
    if (s.toLowerCase().includes(value.toLowerCase())) return true;
  }
  return false;
}

function buildToken(key: string | null, value: string): FlowPredicate | string {
  if (key === null) {
    const m = textMatcher(value);
    if (!m) return `Invalid regex: ${value}`;
    const isRegex = value.startsWith('/');
    return (f) =>
      m(f.url) ||
      (!isRegex && (m(f.method) || !!f.graphql?.some((o) => m(o.operationName))));
  }
  switch (key) {
    case 'host':
    case 'domain': {
      if (value.startsWith('/')) {
        const m = textMatcher(value);
        return m ? (f) => m(f.host) : `Invalid regex: ${value}`;
      }
      const matchers = value
        .split(',')
        .filter(Boolean)
        .map((v) => {
          const re = v.includes('*') || v.includes('?') ? wildcardToRegex(v) : null;
          return (h: string) => (re ? re.test(h) : h.toLowerCase().includes(v.toLowerCase()));
        });
      return (f) => matchers.some((m) => m(f.host));
    }
    case 'path':
    case 'url': {
      const m = textMatcher(value);
      if (!m) return `Invalid regex: ${value}`;
      return key === 'path' ? (f) => m(f.path) : (f) => m(f.url);
    }
    case 'method':
    case 'm': {
      const set = new Set(value.toUpperCase().split(',').filter(Boolean));
      return (f) => set.has(f.method.toUpperCase());
    }
    case 'status':
    case 's': {
      const parts = value.split(',').filter(Boolean);
      const preds: ((n: number | null) => boolean)[] = [];
      for (const p of parts) {
        const cls = /^([1-5])xx$/i.exec(p);
        if (cls) {
          const d = Number(cls[1]);
          preds.push((n) => n !== null && Math.floor(n / 100) === d);
          continue;
        }
        const c = numericCompare(p, (s) => (/^\d+$/.test(s) ? Number(s) : null));
        if (!c) return `Invalid status: ${p}`;
        preds.push(c);
      }
      return (f) => preds.some((p) => p(f.status));
    }
    case 'gql':
    case 'op':
    case 'graphql': {
      if (value === '*' || value === '') return (f) => !!f.graphql;
      const m = textMatcher(value);
      if (!m) return `Invalid regex: ${value}`;
      return (f) => !!f.graphql?.some((o) => m(o.operationName));
    }
    case 'gqltype': {
      const t = value.toLowerCase();
      return (f) => !!f.graphql?.some((o) => o.operationType === t);
    }
    case 'type':
    case 't': {
      const kinds = new Set(value.toLowerCase().split(','));
      return (f) => kinds.has(flowKind(f)) || (kinds.has('json') && flowKind(f) === 'graphql');
    }
    case 'header':
    case 'h': {
      const eq = value.indexOf('=');
      const name = eq === -1 ? value : value.slice(0, eq);
      const val = eq === -1 ? undefined : value.slice(eq + 1);
      return (f) => headerHas(f.requestHeaders, name, val) || headerHas(f.responseHeaders, name, val);
    }
    case 'reqheader':
      return (f) => headerHas(f.requestHeaders, value.split('=')[0], value.split('=')[1]);
    case 'resheader':
      return (f) => headerHas(f.responseHeaders, value.split('=')[0], value.split('=')[1]);
    case 'body': {
      const m = textMatcher(value);
      if (!m) return `Invalid regex: ${value}`;
      return (f) =>
        (f.requestBodyEncoding === 'utf8' && m(f.requestBody)) ||
        (f.responseBodyEncoding === 'utf8' && m(f.responseBody));
    }
    case 'reqbody': {
      const m = textMatcher(value);
      return m ? (f) => f.requestBodyEncoding === 'utf8' && m(f.requestBody) : `Invalid regex: ${value}`;
    }
    case 'resbody': {
      const m = textMatcher(value);
      return m ? (f) => f.responseBodyEncoding === 'utf8' && m(f.responseBody) : `Invalid regex: ${value}`;
    }
    case 'size': {
      const c = numericCompare(value, parseSize);
      return c ? (f) => c(f.responseSize) : `Invalid size: ${value}`;
    }
    case 'duration':
    case 'time': {
      const c = numericCompare(value.replace(/ms$/i, ''), (s) => (/^\d+(\.\d+)?$/.test(s) ? Number(s) : null));
      return c ? (f) => c(f.duration) : `Invalid duration: ${value}`;
    }
    case 'is': {
      switch (value.toLowerCase()) {
        case 'error':
          return (f) => f.state === 'error' || (f.status !== null && f.status >= 400);
        case 'failed':
          return (f) => f.state === 'error';
        case 'mocked':
          return (f) => f.mocked;
        case 'modified':
        case 'ruled':
          return (f) => f.appliedRules.length > 0;
        case 'pending':
          return (f) => f.state === 'pending';
        case 'https':
        case 'secure':
          return (f) => f.scheme === 'https' || f.scheme === 'wss';
        case 'tunnel':
          return (f) => f.state === 'tunnel';
        case 'cert':
        case 'certerror':
          return (f) => !!f.certError;
        default:
          return `Unknown is: value ${value}`;
      }
    }
    default:
      return `Unknown filter key: ${key}`;
  }
}

const KNOWN_KEYS = new Set([
  'host', 'domain', 'path', 'url', 'method', 'm', 'status', 's', 'gql', 'op', 'graphql', 'gqltype',
  'type', 't', 'header', 'h', 'reqheader', 'resheader', 'body', 'reqbody', 'resbody', 'size',
  'duration', 'time', 'is',
]);

/**
 * Positive tokens with these keys are OR-ed with each other (picking two hosts in the sidebar
 * shows traffic from either host). Everything else, including negated tokens, is AND-ed.
 */
const OR_GROUPS: Record<string, string> = { host: 'host', domain: 'host', gql: 'gql', op: 'gql', graphql: 'gql' };

export function parseFilter(input: string): FilterParseResult {
  const errors: string[] = [];
  const preds: FlowPredicate[] = [];
  const orGroups = new Map<string, FlowPredicate[]>();
  const tokens: FilterParseResult['tokens'] = [];
  for (const raw of tokenize(input.trim())) {
    let negate = false;
    let t = raw;
    if (t.startsWith('-') && t.length > 1) {
      negate = true;
      t = t.slice(1);
    }
    const colon = t.indexOf(':');
    let key: string | null = null;
    let value = t;
    if (colon > 0 && !t.startsWith('/')) {
      const k = t.slice(0, colon).toLowerCase();
      if (KNOWN_KEYS.has(k)) {
        key = k;
        value = t.slice(colon + 1);
      }
    }
    tokens.push({ raw, key, value, negate });
    const p = buildToken(key, value);
    if (typeof p === 'string') {
      errors.push(p);
      continue;
    }
    const group = key && !negate ? OR_GROUPS[key] : undefined;
    if (group) {
      const list = orGroups.get(group) ?? [];
      list.push(p);
      orGroups.set(group, list);
      continue;
    }
    preds.push(negate ? (f) => !p(f) : p);
  }
  for (const list of orGroups.values()) preds.push(list.length === 1 ? list[0] : (f) => list.some((p) => p(f)));
  return {
    predicate: (f) => preds.every((p) => p(f)),
    errors,
    tokens,
  };
}
