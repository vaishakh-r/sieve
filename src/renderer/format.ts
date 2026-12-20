import type { Flow, Headers } from '../core/types';

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return '';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString(undefined, { hour12: false }) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

export function statusClass(status: number | null, state: Flow['state']): string {
  if (state === 'error') return 's-err';
  if (state === 'tunnel') return 's-tunnel';
  if (state === 'paused') return 's-paused';
  if (status === null) return 's-pending';
  if (status >= 500) return 's-5xx';
  if (status >= 400) return 's-4xx';
  if (status >= 300) return 's-3xx';
  return 's-2xx';
}

export function headerEntries(h: Headers): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(h)) {
    if (Array.isArray(v)) v.forEach((x) => out.push([k, x]));
    else out.push([k, v]);
  }
  return out;
}

export function prettyBody(body: string | null, contentType: string | null): { text: string; json: boolean } {
  if (!body) return { text: '', json: false };
  const t = body.trimStart();
  if ((contentType ?? '').includes('json') || t.startsWith('{') || t.startsWith('[')) {
    try {
      return { text: JSON.stringify(JSON.parse(body), null, 2), json: true };
    } catch {
      /* not json */
    }
  }
  return { text: body, json: false };
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function toCurl(f: Flow): string {
  const parts = ['curl', '-X', f.method, shellQuote(f.url)];
  for (const [k, v] of headerEntries(f.requestHeaders)) {
    if (/^(host|content-length|connection|accept-encoding)$/i.test(k)) continue;
    parts.push('-H', shellQuote(`${k}: ${v}`));
  }
  if (f.requestBody && f.requestBodyEncoding === 'utf8') parts.push('--data-raw', shellQuote(f.requestBody));
  return parts.join(' ');
}

export function toHar(flows: Flow[]): string {
  const entries = flows
    .filter((f) => f.state !== 'tunnel')
    .map((f) => {
      const u = (() => {
        try {
          return new URL(f.url);
        } catch {
          return null;
        }
      })();
      return {
        startedDateTime: new Date(f.startedAt).toISOString(),
        time: f.duration ?? 0,
        request: {
          method: f.method,
          url: f.url,
          httpVersion: 'HTTP/1.1',
          headers: headerEntries(f.requestHeaders).map(([name, value]) => ({ name, value })),
          queryString: u ? [...u.searchParams.entries()].map(([name, value]) => ({ name, value })) : [],
          cookies: [],
          headersSize: -1,
          bodySize: f.requestSize,
          ...(f.requestBody
            ? { postData: { mimeType: String(f.requestHeaders['content-type'] ?? ''), text: f.requestBody, ...(f.requestBodyEncoding === 'base64' ? { encoding: 'base64' } : {}) } }
            : {}),
        },
        response: {
          status: f.status ?? 0,
          statusText: f.statusText ?? '',
          httpVersion: 'HTTP/1.1',
          headers: headerEntries(f.responseHeaders).map(([name, value]) => ({ name, value })),
          cookies: [],
          content: {
            size: f.responseSize,
            mimeType: f.contentType ?? '',
            ...(f.responseBody ? { text: f.responseBody } : {}),
            ...(f.responseBodyEncoding === 'base64' ? { encoding: 'base64' } : {}),
          },
          redirectURL: '',
          headersSize: -1,
          bodySize: f.responseSize,
        },
        cache: {},
        timings: { send: 0, wait: f.duration ?? 0, receive: 0 },
        ...(f.error ? { _error: f.error } : {}),
      };
    });
  return JSON.stringify({ log: { version: '1.2', creator: { name: 'Sieve', version: '0.1.0' }, entries } }, null, 2);
}

export function gqlLabel(f: Flow): string | null {
  if (!f.graphql) return null;
  const names = f.graphql.map((o) => o.operationName ?? '(anonymous)');
  return names.length > 2 ? `${names[0]} +${names.length - 1}` : names.join(', ');
}
