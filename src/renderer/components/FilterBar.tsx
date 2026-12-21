import { RefObject, useEffect, useState } from 'react';

export interface QuickFilters {
  methods: string[];
  statuses: string[];
  types: string[];
}

export const emptyQuick: QuickFilters = { methods: [], statuses: [], types: [] };

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const STATUSES = [
  { v: '2xx', label: '2xx' },
  { v: '3xx', label: '3xx' },
  { v: '4xx', label: '4xx' },
  { v: '5xx', label: '5xx' },
];
const TYPES = [
  { v: 'json', label: 'JSON' },
  { v: 'graphql', label: 'GraphQL' },
  { v: 'html', label: 'Doc' },
  { v: 'js,css', label: 'JS/CSS' },
  { v: 'image', label: 'Img' },
  { v: 'ws', label: 'WS' },
];

export function quickFiltersToQuery(q: QuickFilters): string {
  const parts: string[] = [];
  if (q.methods.length) parts.push(`method:${q.methods.join(',')}`);
  if (q.statuses.length) parts.push(`status:${q.statuses.join(',')}`);
  if (q.types.length) parts.push(`type:${q.types.join(',')}`);
  return parts.join(' ');
}

interface SavedFilter {
  name: string;
  query: string;
}

function loadSaved(): SavedFilter[] {
  try {
    return JSON.parse(localStorage.getItem('sieve.savedFilters') ?? '[]');
  } catch {
    return [];
  }
}

interface Props {
  inputRef: RefObject<HTMLInputElement | null>;
  query: string;
  setQuery: (q: string) => void;
  quick: QuickFilters;
  setQuick: (q: QuickFilters) => void;
  errors: string[];
  hideTunnels: boolean;
  setHideTunnels: (b: boolean) => void;
}

export function FilterBar({ inputRef, query, setQuery, quick, setQuick, errors, hideTunnels, setHideTunnels }: Props) {
  const [draft, setDraft] = useState(query);
  const [help, setHelp] = useState(false);
  const [saved, setSaved] = useState<SavedFilter[]>(loadSaved);

  useEffect(() => setDraft(query), [query]);
  useEffect(() => {
    const t = setTimeout(() => setQuery(draft), 120);
    return () => clearTimeout(t);
  }, [draft, setQuery]);

  const toggle = (key: keyof QuickFilters, v: string) => {
    const list = quick[key];
    setQuick({ ...quick, [key]: list.includes(v) ? list.filter((x) => x !== v) : [...list, v] });
  };
  const anyQuick = quick.methods.length + quick.statuses.length + quick.types.length > 0;

  const [naming, setNaming] = useState<string | null>(null);
  const currentQuery = [quickFiltersToQuery(quick), draft].filter(Boolean).join(' ').trim();
  const saveCurrent = (name: string) => {
    const q = currentQuery;
    setNaming(null);
    if (!q || !name.trim()) return;
    const next = [...saved.filter((s) => s.name !== name), { name, query: q }];
    setSaved(next);
    localStorage.setItem('sieve.savedFilters', JSON.stringify(next));
  };
  const removeSaved = (name: string) => {
    const next = saved.filter((s) => s.name !== name);
    setSaved(next);
    localStorage.setItem('sieve.savedFilters', JSON.stringify(next));
  };

  return (
    <div className="filterbar">
      <div className="filter-row">
        <div className={`filter-input ${errors.length ? 'invalid' : ''}`}>
          <span className="search-icon">⌕</span>
          <input
            ref={inputRef}
            value={draft}
            spellCheck={false}
            placeholder='Filter: text, /regex/, host:api.*  status:4xx  gql:GetUser  method:POST  -type:image  body:"token"'
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setDraft('');
            }}
          />
          {draft && (
            <button className="clear-x" onClick={() => setDraft('')} title="Clear filter (Esc)">
              ×
            </button>
          )}
          <button className="help-btn" onClick={() => setHelp(!help)} title="Filter syntax">
            ?
          </button>
        </div>
        {naming === null ? (
          <button className="small-btn" disabled={!currentQuery} onClick={() => setNaming(currentQuery.slice(0, 24))} title="Save this filter">
            Save
          </button>
        ) : (
          <input
            className="name-input"
            autoFocus
            value={naming}
            placeholder="Filter name"
            onChange={(e) => setNaming(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') saveCurrent(naming);
              if (e.key === 'Escape') setNaming(null);
            }}
            onBlur={() => setNaming(null)}
          />
        )}
      </div>
      {errors.length > 0 && <div className="filter-error">{errors.join(' · ')}</div>}
      <div className="chips">
        {METHODS.map((m) => (
          <button key={m} className={`chip ${quick.methods.includes(m) ? 'on' : ''}`} onClick={() => toggle('methods', m)}>
            {m}
          </button>
        ))}
        <span className="chip-sep" />
        {STATUSES.map((s) => (
          <button key={s.v} className={`chip status-${s.v} ${quick.statuses.includes(s.v) ? 'on' : ''}`} onClick={() => toggle('statuses', s.v)}>
            {s.label}
          </button>
        ))}
        <span className="chip-sep" />
        {TYPES.map((t) => (
          <button key={t.v} className={`chip ${quick.types.includes(t.v) ? 'on' : ''}`} onClick={() => toggle('types', t.v)}>
            {t.label}
          </button>
        ))}
        <span className="chip-sep" />
        <button className={`chip ${!hideTunnels ? 'on' : ''}`} onClick={() => setHideTunnels(!hideTunnels)} title="Show encrypted CONNECT tunnels that were not decrypted">
          Tunnels
        </button>
        {anyQuick && (
          <button className="chip ghost" onClick={() => setQuick(emptyQuick)}>
            Reset
          </button>
        )}
        {saved.length > 0 && <span className="chip-sep" />}
        {saved.map((s) => (
          <span key={s.name} className="chip saved" title={s.query}>
            <button onClick={() => setDraft(s.query)}>★ {s.name}</button>
            <button className="x" onClick={() => removeSaved(s.name)}>×</button>
          </span>
        ))}
      </div>
      {help && (
        <div className="filter-help" onClick={() => setHelp(false)}>
          <table>
            <tbody>
              {[
                ['login', 'URL, method or GraphQL operation contains "login"'],
                ['/users\\/\\d+$/', 'regex on the full URL'],
                ['host:*.example.com', 'wildcard host (or host:/regex/); several host: tokens match any of them'],
                ['path:/v2/', 'path contains (or path:/regex/)'],
                ['method:POST,PUT', 'any of these methods'],
                ['status:4xx  status:500-599  status:>=400', 'status class, range or comparison'],
                ['gql:GetUser  gql:/^Update/  gql:*', 'GraphQL operation name (gql:* = any GraphQL)'],
                ['gqltype:mutation', 'GraphQL operation type'],
                ['type:json,image', 'json html image js css xml font media graphql ws'],
                ['header:x-trace-id  header:auth=Bearer', 'request or response header present / contains'],
                ['body:"user_id"  reqbody:  resbody:', 'body contains (or /regex/)'],
                ['size:>100kb  duration:>800', 'response size, time in ms'],
                ['is:error is:mocked is:modified is:pending is:cert', 'state (is:cert = certificate check failed)'],
                ['-host:google', 'prefix any token with - to exclude'],
              ].map(([k, v]) => (
                <tr key={k}>
                  <td>
                    <code>{k}</code>
                  </td>
                  <td>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
