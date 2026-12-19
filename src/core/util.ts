import type { Headers } from './types';

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `*` matches any run of characters, `?` one character. Case-insensitive. */
export function wildcardToRegex(pattern: string): RegExp {
  const src = pattern
    .split('')
    .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : escapeRegex(c)))
    .join('');
  return new RegExp(`^${src}$`, 'i');
}

export function hostMatches(host: string, patterns: string[]): boolean {
  return patterns.some((p) => {
    const re = wildcardToRegex(p);
    if (re.test(host)) return true;
    // `*.example.com` should also match `example.com`.
    if (p.startsWith('*.')) return host.toLowerCase() === p.slice(2).toLowerCase();
    return false;
  });
}

const regexCache = new Map<string, RegExp | null>();
/** Compile a user regex, caching results. Accepts `/body/flags` or a bare pattern. Returns null if invalid. */
export function compileRegex(input: string, defaultFlags = 'i'): RegExp | null {
  const key = `${defaultFlags}\u0000${input}`;
  if (regexCache.has(key)) return regexCache.get(key)!;
  let re: RegExp | null = null;
  try {
    const m = /^\/(.*)\/([dgimsuy]*)$/s.exec(input);
    re = m ? new RegExp(m[1], m[2]) : new RegExp(input, defaultFlags);
  } catch {
    re = null;
  }
  if (regexCache.size > 500) regexCache.clear();
  regexCache.set(key, re);
  return re;
}

export function getHeader(headers: Headers, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v.join(', ') : v;
  }
  return undefined;
}

export function setHeader(headers: Headers, name: string, value: string | string[]): void {
  deleteHeader(headers, name);
  headers[name] = value;
}

export function deleteHeader(headers: Headers, name: string): void {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) if (k.toLowerCase() === lower) delete headers[k];
}

/** RFC 7396 JSON Merge Patch. */
export function jsonMergePatch(target: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const base: Record<string, unknown> =
    target && typeof target === 'object' && !Array.isArray(target) ? { ...(target as Record<string, unknown>) } : {};
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (v === null) delete base[k];
    else base[k] = jsonMergePatch(base[k], v);
  }
  return base;
}

export const STATUS_TEXT: Record<number, string> = {
  100: 'Continue', 101: 'Switching Protocols',
  200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content', 206: 'Partial Content',
  301: 'Moved Permanently', 302: 'Found', 303: 'See Other', 304: 'Not Modified', 307: 'Temporary Redirect', 308: 'Permanent Redirect',
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed',
  408: 'Request Timeout', 409: 'Conflict', 410: 'Gone', 413: 'Payload Too Large', 415: 'Unsupported Media Type',
  422: 'Unprocessable Entity', 429: 'Too Many Requests',
  500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
};

export function isTextContentType(ct: string | null | undefined): boolean {
  if (!ct) return false;
  const c = ct.toLowerCase();
  return (
    c.startsWith('text/') ||
    c.includes('json') ||
    c.includes('xml') ||
    c.includes('javascript') ||
    c.includes('graphql') ||
    c.includes('x-www-form-urlencoded') ||
    c.includes('html')
  );
}
