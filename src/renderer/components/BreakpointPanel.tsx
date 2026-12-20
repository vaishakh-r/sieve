import { useEffect, useMemo, useState } from 'react';
import type { Breakpoint, Headers } from '../../core/types';
import { api } from '../api';
import { headerEntries } from '../format';
import { StatusPicker } from './StatusPicker';

function headersToText(h: Headers): string {
  return headerEntries(h)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

function textToHeaders(text: string): Headers {
  const out: Headers = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    const prev = out[k];
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return out;
}

function pretty(body: string | null): string {
  if (body === null) return '';
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

interface Props {
  breakpoints: Breakpoint[];
  onHide: () => void;
}

export function BreakpointPanel({ breakpoints, onHide }: Props) {
  const [currentId, setCurrentId] = useState<string | null>(breakpoints[0]?.id ?? null);
  const bp = breakpoints.find((b) => b.id === currentId) ?? breakpoints[0];

  const [method, setMethod] = useState('');
  const [url, setUrl] = useState('');
  const [status, setStatus] = useState<number | undefined>(200);
  const [headers, setHeaders] = useState('');
  const [body, setBody] = useState('');
  const [formatted, setFormatted] = useState(false);

  useEffect(() => {
    if (!bp) return;
    setCurrentId(bp.id);
    setMethod(bp.request.method);
    setUrl(bp.request.url);
    if (bp.phase === 'response' && bp.response) {
      setStatus(bp.response.status);
      setHeaders(headersToText(bp.response.headers));
      setBody(bp.response.body ?? '');
    } else {
      setHeaders(headersToText(bp.request.headers));
      setBody(bp.request.body ?? '');
    }
    setFormatted(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bp?.id]);

  const binary = bp ? (bp.phase === 'response' ? bp.response?.body === null : bp.request.body === null) : false;
  const original = useMemo(() => (bp ? (bp.phase === 'response' ? bp.response?.body ?? '' : bp.request.body ?? '') : ''), [bp]);
  const jsonError = useMemo(() => {
    const t = body.trim();
    if (!t || !(t.startsWith('{') || t.startsWith('['))) return null;
    try {
      JSON.parse(t);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  }, [body]);

  if (!bp) return null;

  const execute = () => {
    // Pretty-printing alone is not an edit: send the original bytes back in that case.
    const sentBody = binary ? null : formatted && pretty(original) === body ? original : body;
    if (bp.phase === 'request') {
      api.invoke('breakpoints:resolve', bp.id, {
        action: 'continue',
        request: { method: method.trim() || bp.request.method, url: url.trim() || bp.request.url, headers: textToHeaders(headers), body: sentBody },
      });
    } else {
      api.invoke('breakpoints:resolve', bp.id, {
        action: 'continue',
        response: { status: status ?? bp.response!.status, headers: textToHeaders(headers), body: sentBody },
      });
    }
  };

  return (
    <div className="modal-backdrop">
      <div
        className="modal breakpoint"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) execute();
        }}
      >
        <div className="modal-head">
          <span className={`bp-phase ${bp.phase}`}>⏸ {bp.phase === 'request' ? 'Request' : 'Response'} paused</span>
          <span className="muted">by rule "{bp.ruleName}"</span>
          <div className="spacer" />
          {breakpoints.length > 1 && <span className="count accent">{breakpoints.length} waiting</span>}
          <button className="small-btn" onClick={onHide} title="Hide this window; the requests stay paused">Hide</button>
        </div>
        {breakpoints.length > 1 && (
          <div className="bp-queue">
            {breakpoints.map((b) => (
              <button key={b.id} className={b.id === bp.id ? 'active' : ''} onClick={() => setCurrentId(b.id)}>
                <span className={`bp-dot ${b.phase}`} /> {b.request.method} {b.request.url.replace(/^https?:\/\/[^/]+/, '')}
              </button>
            ))}
          </div>
        )}
        <div className="modal-body bp-body">
          {bp.phase === 'request' ? (
            <div className="url-row">
              <input className="mono method-input" value={method} onChange={(e) => setMethod(e.target.value)} />
              <input className="mono" value={url} onChange={(e) => setUrl(e.target.value)} />
            </div>
          ) : (
            <>
              <div className="muted mono small-url">
                {bp.request.method} {bp.request.url}
              </div>
              <div className="field-label">Status</div>
              <StatusPicker value={status} onChange={setStatus} />
            </>
          )}
          <div className="field-label">Headers <span className="muted">(one per line, Name: value)</span></div>
          <textarea className="mono" rows={6} spellCheck={false} value={headers} onChange={(e) => setHeaders(e.target.value)} />
          <div className="field-label">
            Body
            {!binary && (
              <button
                className="link-btn"
                onClick={() => {
                  setBody(pretty(body));
                  setFormatted(true);
                }}
              >
                Format JSON
              </button>
            )}
            {jsonError && <span className="err"> JSON: {jsonError}</span>}
          </div>
          {binary ? (
            <div className="body-empty">Binary body, passed through unchanged.</div>
          ) : (
            <textarea className="mono" rows={14} spellCheck={false} value={body} onChange={(e) => setBody(e.target.value)} />
          )}
        </div>
        <div className="modal-foot">
          <button className="small-btn danger" onClick={() => api.invoke('breakpoints:resolve', bp.id, { action: 'abort' })}>Abort</button>
          {breakpoints.length > 1 && <button className="small-btn" onClick={() => api.invoke('breakpoints:continueAll')}>Continue all</button>}
          <div className="spacer" />
          <span className="muted">⌘↩ to execute</span>
          <button className="small-btn" onClick={() => api.invoke('breakpoints:resolve', bp.id, { action: 'continue' })}>Continue unchanged</button>
          <button className="primary-btn" onClick={execute}>Execute</button>
        </div>
      </div>
    </div>
  );
}
