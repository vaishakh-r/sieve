import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Flow, Rule } from '../../core/types';
import { formatBytes, formatDuration, formatTime, gqlLabel, statusClass } from '../format';

const ROW = 26;
const OVERSCAN = 12;

interface Props {
  flows: Flow[];
  selectedId: number | null;
  onSelect: (id: number | null) => void;
  rules: Rule[];
}

export function FlowTable({ flows, selectedId, onSelect, rules }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(600);
  const [follow, setFollow] = useState(true);
  const ruleNames = new Map(rules.map((r) => [r.id, r.name]));

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Auto-scroll to newest while the user is at the bottom.
  useEffect(() => {
    const el = ref.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [flows.length, follow]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'TEXTAREA') return;
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const i = flows.findIndex((f) => f.id === selectedId);
      const next = e.key === 'ArrowDown' ? Math.min(flows.length - 1, i + 1) : Math.max(0, i === -1 ? flows.length - 1 : i - 1);
      const f = flows[next];
      if (!f) return;
      onSelect(f.id);
      const el = ref.current!;
      const top = next * ROW;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + ROW > el.scrollTop + el.clientHeight - ROW) el.scrollTop = top - el.clientHeight + ROW * 2;
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [flows, selectedId, onSelect]);

  const start = Math.max(0, Math.floor(scrollTop / ROW) - OVERSCAN);
  const end = Math.min(flows.length, Math.ceil((scrollTop + height) / ROW) + OVERSCAN);
  const slice = flows.slice(start, end);

  return (
    <div className="flow-table">
      <div className="thead">
        <div className="c-id">#</div>
        <div className="c-status">Status</div>
        <div className="c-method">Method</div>
        <div className="c-host">Host</div>
        <div className="c-path">Path</div>
        <div className="c-type">Type</div>
        <div className="c-size">Size</div>
        <div className="c-time">Time</div>
        <div className="c-start">Started</div>
      </div>
      <div
        className="tbody"
        ref={ref}
        onScroll={(e) => {
          const el = e.currentTarget;
          setScrollTop(el.scrollTop);
          setFollow(el.scrollTop + el.clientHeight >= el.scrollHeight - ROW * 2);
        }}
      >
        {flows.length === 0 && (
          <div className="empty">
            <div className="empty-title">No requests match</div>
            <div>Point a device or simulator at this proxy from <b>Devices &amp; Setup</b>, or loosen the filter.</div>
          </div>
        )}
        <div style={{ height: flows.length * ROW, position: 'relative' }}>
          {slice.map((f, i) => {
            const gql = gqlLabel(f);
            return (
              <div
                key={f.id}
                className={`row ${f.id === selectedId ? 'selected' : ''} ${f.state === 'paused' ? 'paused' : ''} ${f.mocked ? 'mocked' : f.appliedRules.length ? 'modified' : ''}`}
                style={{ top: (start + i) * ROW, height: ROW }}
                onClick={() => onSelect(f.id === selectedId ? null : f.id)}
              >
                <div className="c-id">{f.id}</div>
                <div className={`c-status ${statusClass(f.status, f.state)}`}>
                  {f.state === 'error' ? 'ERR' : f.state === 'tunnel' ? 'TLS' : f.state === 'paused' ? '⏸' : (f.status ?? '…')}
                </div>
                <div className={`c-method m-${f.method.toLowerCase()}`}>{f.method}</div>
                <div className="c-host" title={f.host}>{f.host}</div>
                <div className="c-path" title={f.url}>
                  {gql && (
                    <span className={`gql-badge ${f.graphql?.[0]?.operationType ?? ''}`} title={`GraphQL ${f.graphql?.[0]?.operationType ?? ''}`}>
                      {gql}
                    </span>
                  )}
                  {f.certError && <span className="cert-badge" title={f.error ?? ''}>CERT</span>}
                  {f.appliedRules.length > 0 && (
                    <span className={`rule-badge ${f.mocked ? 'mock' : ''}`} title={f.appliedRules.map((id) => ruleNames.get(id) ?? id).join(', ')}>
                      {f.mocked ? 'MOCK' : 'RULE'}
                    </span>
                  )}
                  <span className="path-text">{f.path || '/'}</span>
                </div>
                <div className="c-type">{shortType(f)}</div>
                <div className="c-size">{formatBytes(f.responseSize || null)}</div>
                <div className="c-time">{formatDuration(f.duration)}</div>
                <div className="c-start">{formatTime(f.startedAt)}</div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function shortType(f: Flow): string {
  if (f.scheme === 'ws' || f.scheme === 'wss') return 'ws';
  if (f.graphql) return 'graphql';
  const ct = f.contentType ?? '';
  const m = /\/([\w.+-]+)/.exec(ct.split(';')[0]);
  return m ? m[1].replace(/^x-/, '').replace(/\+json$/, '') : '';
}
