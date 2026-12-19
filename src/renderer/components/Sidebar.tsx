import { useMemo, useState } from 'react';
import type { Flow } from '../../core/types';

interface Props {
  flows: Flow[];
  query: string;
  setQuery: (q: string) => void;
}

function hostToken(host: string) {
  return `host:${host}`;
}

export function Sidebar({ flows, query, setQuery }: Props) {
  const [search, setSearch] = useState('');
  const { hosts, ops } = useMemo(() => {
    const hosts = new Map<string, { count: number; errors: number }>();
    const ops = new Map<string, number>();
    for (const f of flows) {
      const h = hosts.get(f.host) ?? { count: 0, errors: 0 };
      h.count++;
      if (f.state === 'error' || (f.status ?? 0) >= 400) h.errors++;
      hosts.set(f.host, h);
      for (const o of f.graphql ?? []) if (o.operationName) ops.set(o.operationName, (ops.get(o.operationName) ?? 0) + 1);
    }
    return {
      hosts: [...hosts.entries()].sort((a, b) => b[1].count - a[1].count),
      ops: [...ops.entries()].sort((a, b) => b[1] - a[1]),
    };
  }, [flows]);

  const tokens = query.split(/\s+/).filter(Boolean);
  const toggleToken = (tok: string, exclude = false) => {
    const neg = `-${tok}`;
    const without = tokens.filter((t) => t !== tok && t !== neg);
    const had = tokens.includes(exclude ? neg : tok);
    setQuery((had ? without : [...without, exclude ? neg : tok]).join(' '));
  };
  const s = search.toLowerCase();

  return (
    <aside className="sidebar">
      <input className="side-search" placeholder="Find host or operation" value={search} onChange={(e) => setSearch(e.target.value)} />
      <div className="side-section">
        <div className="side-title">Hosts</div>
        {hosts.length === 0 && <div className="side-empty">No traffic yet</div>}
        {hosts
          .filter(([h]) => !s || h.toLowerCase().includes(s))
          .map(([h, info]) => {
            const active = tokens.includes(hostToken(h));
            const excluded = tokens.includes(`-${hostToken(h)}`);
            return (
              <div key={h} className={`side-item ${active ? 'active' : ''} ${excluded ? 'excluded' : ''}`}>
                <button className="side-label" onClick={() => toggleToken(hostToken(h))} title={`Show only ${h}`}>
                  {h}
                </button>
                {info.errors > 0 && <span className="side-err">{info.errors}</span>}
                <span className="side-count">{info.count}</span>
                <button className="side-hide" onClick={() => toggleToken(hostToken(h), true)} title={`Hide ${h}`}>
                  ⊘
                </button>
              </div>
            );
          })}
      </div>
      {ops.length > 0 && (
        <div className="side-section">
          <div className="side-title">GraphQL operations</div>
          {ops
            .filter(([o]) => !s || o.toLowerCase().includes(s))
            .map(([o, n]) => {
              const tok = `gql:/^${o}$/`;
              const active = tokens.includes(tok);
              return (
                <div key={o} className={`side-item ${active ? 'active' : ''}`}>
                  <button className="side-label gql" onClick={() => toggleToken(tok)}>
                    {o}
                  </button>
                  <span className="side-count">{n}</span>
                </div>
              );
            })}
        </div>
      )}
    </aside>
  );
}
