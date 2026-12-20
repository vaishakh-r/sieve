import { useMemo, useState } from 'react';
import type { BodyEdit, Flow, Rule, RuleAction, UrlMatchType } from '../../core/types';
import { matchRule, validateRule } from '../../core/rules';
import { compileRegex } from '../../core/util';
import { HeaderEditor } from './HeaderEditor';
import { StatusPicker } from './StatusPicker';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

interface Props {
  rule: Rule;
  flows: Flow[];
  onSave: (r: Rule) => void;
  onCancel: () => void;
}

function defaultAction(type: RuleAction['type'], prev: RuleAction): RuleAction {
  const body = prev.type === 'mock' ? prev.body : '';
  switch (type) {
    case 'mock':
      return { type: 'mock', status: (prev.type === 'modifyResponse' && prev.status) || 200, headers: [{ name: 'Content-Type', value: 'application/json' }], body: body || '{\n  \n}' };
    case 'modifyResponse':
      return { type: 'modifyResponse', setHeaders: [], removeHeaders: [], body: { mode: 'jsonMerge', patch: '{\n  \n}' } };
    case 'modifyRequest':
      return { type: 'modifyRequest', setHeaders: [], removeHeaders: [], body: { mode: 'none' } };
    case 'block':
      return { type: 'block', mode: 'status', status: 503 };
    case 'breakpoint':
      return { type: 'breakpoint', request: true, response: true };
  }
}

function JsonField({ value, onChange, rows = 12, placeholder }: { value: string; onChange: (v: string) => void; rows?: number; placeholder?: string }) {
  let err: string | null = null;
  const trimmed = value.trim();
  if (trimmed && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try {
      JSON.parse(value);
    } catch (e) {
      err = (e as Error).message;
    }
  }
  return (
    <div className="json-field">
      <textarea spellCheck={false} rows={rows} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Tab') {
            e.preventDefault();
            const t = e.currentTarget;
            const s = t.selectionStart;
            onChange(value.slice(0, s) + '  ' + value.slice(t.selectionEnd));
            requestAnimationFrame(() => t.setSelectionRange(s + 2, s + 2));
          }
        }}
      />
      <div className="json-tools">
        {err ? <span className="err">JSON: {err}</span> : trimmed.startsWith('{') || trimmed.startsWith('[') ? <span className="ok">Valid JSON</span> : <span />}
        <button
          className="link-btn"
          disabled={!!err || !trimmed}
          onClick={() => {
            try {
              onChange(JSON.stringify(JSON.parse(value), null, 2));
            } catch {
              /* ignore */
            }
          }}
        >
          Format
        </button>
      </div>
    </div>
  );
}

function BodyEditor({ edit, onChange, allowNone }: { edit: BodyEdit; onChange: (b: BodyEdit) => void; allowNone?: boolean }) {
  return (
    <div>
      <div className="segmented">
        {allowNone && <button className={edit.mode === 'none' ? 'active' : ''} onClick={() => onChange({ mode: 'none' })}>Unchanged</button>}
        <button className={edit.mode === 'jsonMerge' ? 'active' : ''} onClick={() => onChange({ mode: 'jsonMerge', patch: edit.mode === 'jsonMerge' ? edit.patch : '{\n  \n}' })}>Merge JSON</button>
        <button className={edit.mode === 'regexReplace' ? 'active' : ''} onClick={() => onChange({ mode: 'regexReplace', find: '', replace: '' })}>Find &amp; replace</button>
        <button className={edit.mode === 'replace' ? 'active' : ''} onClick={() => onChange({ mode: 'replace', body: '' })}>Replace body</button>
      </div>
      {edit.mode === 'jsonMerge' && (
        <>
          <p className="hint">Deep-merged into the JSON body (RFC 7396). Set a key to <code>null</code> to delete it. For batched GraphQL, only the matching operations are patched.</p>
          <JsonField value={edit.patch} onChange={(patch) => onChange({ ...edit, patch })} placeholder='{ "data": { "user": { "isPremium": true } } }' />
        </>
      )}
      {edit.mode === 'regexReplace' && (
        <div className="grid2">
          <label>
            Find (regex)
            <input className={edit.find && !compileRegex(`/${edit.find}/g`) ? 'invalid' : ''} value={edit.find} onChange={(e) => onChange({ ...edit, find: e.target.value })} placeholder={'"price":\\s*\\d+'} />
          </label>
          <label>
            Replace with ($1 for groups)
            <input value={edit.replace} onChange={(e) => onChange({ ...edit, replace: e.target.value })} placeholder={'"price": 0'} />
          </label>
        </div>
      )}
      {edit.mode === 'replace' && <JsonField value={edit.body} onChange={(body) => onChange({ ...edit, body })} />}
    </div>
  );
}

export function RuleEditor({ rule, flows, onSave, onCancel }: Props) {
  const [r, setR] = useState<Rule>(() => structuredClone(rule));
  const set = (patch: Partial<Rule>) => setR((cur) => ({ ...cur, ...patch }));
  const setMatch = (patch: Partial<Rule['match']>) => setR((cur) => ({ ...cur, match: { ...cur.match, ...patch } }));
  const setAction = (a: RuleAction) => setR((cur) => ({ ...cur, action: a }));
  const a = r.action;

  const error = validateRule(r);
  const gqlOn = !!r.match.graphql;

  const seenOps = useMemo(() => {
    const s = new Set<string>();
    for (const f of flows) for (const o of f.graphql ?? []) if (o.operationName) s.add(o.operationName);
    return [...s].sort();
  }, [flows]);

  const test = useMemo(() => {
    if (error) return null;
    const probe = { ...r, enabled: true };
    const hits = flows.filter((f) => f.state !== 'tunnel' && matchRule(probe, { method: f.method, url: f.url, requestBody: f.requestBodyEncoding === 'utf8' ? f.requestBody : null, graphql: f.graphql }).matched);
    return { count: hits.length, samples: hits.slice(-6).reverse() };
  }, [r, flows, error]);

  const urlRegexInvalid = r.match.urlMatchType === 'regex' && !!r.match.url && !compileRegex(r.match.url);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal rule-editor" onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !error) onSave(r);
      }}>
        <div className="modal-head">
          <input className="rule-title" value={r.name} onChange={(e) => set({ name: e.target.value })} />
          <label className="switch">
            <input type="checkbox" checked={r.enabled} onChange={() => set({ enabled: !r.enabled })} />
            <span />
          </label>
        </div>
        <div className="modal-body">
          <section>
            <h3>When a request matches</h3>
            <div className="field">
              <div className="field-label">Methods</div>
              <div className="chips">
                <button className={`chip ${!r.match.methods?.length ? 'on' : ''}`} onClick={() => setMatch({ methods: [] })}>Any</button>
                {METHODS.map((m) => {
                  const on = r.match.methods?.includes(m);
                  return (
                    <button key={m} className={`chip ${on ? 'on' : ''}`} onClick={() => setMatch({ methods: on ? r.match.methods!.filter((x) => x !== m) : [...(r.match.methods ?? []), m] })}>
                      {m}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="field">
              <div className="field-label">URL</div>
              <div className="url-row">
                <div className="segmented">
                  {(['contains', 'wildcard', 'regex', 'exact'] as UrlMatchType[]).map((t) => (
                    <button key={t} className={r.match.urlMatchType === t ? 'active' : ''} onClick={() => setMatch({ urlMatchType: t })}>
                      {t === 'contains' ? 'Contains' : t === 'wildcard' ? 'Wildcard' : t === 'regex' ? 'Regex' : 'Exact'}
                    </button>
                  ))}
                </div>
                <input
                  className={`mono ${urlRegexInvalid ? 'invalid' : ''}`}
                  value={r.match.url ?? ''}
                  spellCheck={false}
                  placeholder={r.match.urlMatchType === 'regex' ? '^https://api\\.example\\.com/v1/users/\\d+' : r.match.urlMatchType === 'wildcard' ? 'https://*.example.com/v1/*' : 'api.example.com/v1/users'}
                  onChange={(e) => setMatch({ url: e.target.value })}
                />
              </div>
              {urlRegexInvalid && <div className="err">Invalid regular expression</div>}
            </div>
            <div className="field">
              <label className="check">
                <input type="checkbox" checked={gqlOn} onChange={() => setMatch({ graphql: gqlOn ? undefined : { operationName: '', operationNameMatch: 'exact', operationType: 'any' } })} />
                Match GraphQL operation
              </label>
              {gqlOn && (
                <div className="gql-fields">
                  <datalist id="seen-ops">
                    {seenOps.map((o) => (
                      <option key={o} value={o} />
                    ))}
                  </datalist>
                  <div className="segmented">
                    {(['any', 'query', 'mutation', 'subscription'] as const).map((t) => (
                      <button key={t} className={(r.match.graphql?.operationType ?? 'any') === t ? 'active' : ''} onClick={() => setMatch({ graphql: { ...r.match.graphql, operationType: t } })}>
                        {t === 'any' ? 'Any type' : t}
                      </button>
                    ))}
                  </div>
                  <div className="url-row">
                    <div className="segmented">
                      <button className={r.match.graphql?.operationNameMatch !== 'regex' ? 'active' : ''} onClick={() => setMatch({ graphql: { ...r.match.graphql, operationNameMatch: 'exact' } })}>Exact</button>
                      <button className={r.match.graphql?.operationNameMatch === 'regex' ? 'active' : ''} onClick={() => setMatch({ graphql: { ...r.match.graphql, operationNameMatch: 'regex' } })}>Regex</button>
                    </div>
                    <input className="mono" list="seen-ops" placeholder="Operation name, e.g. GetUserProfile (empty = any)" value={r.match.graphql?.operationName ?? ''} onChange={(e) => setMatch({ graphql: { ...r.match.graphql, operationName: e.target.value } })} />
                  </div>
                </div>
              )}
            </div>
            <div className="field">
              <div className="field-label">Request body contains <span className="muted">(optional, text or /regex/)</span></div>
              <input className="mono" value={r.match.requestBody ?? ''} onChange={(e) => setMatch({ requestBody: e.target.value || undefined })} placeholder='"userId":"42"' />
            </div>
            <div className={`tester ${test && test.count ? 'hit' : ''}`}>
              {error ? (
                <span className="err">{error}</span>
              ) : (
                <>
                  <b>{test?.count ?? 0}</b> of {flows.length} captured requests match
                  {test && test.samples.length > 0 && (
                    <ul>
                      {test.samples.map((f) => (
                        <li key={f.id}>
                          <span className={`m-${f.method.toLowerCase()}`}>{f.method}</span> {f.graphql?.[0]?.operationName && <span className="gql-badge">{f.graphql[0].operationName}</span>} {f.url}
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          </section>

          <section>
            <h3>Do this</h3>
            <div className="segmented big">
              {([
                ['mock', 'Mock response'],
                ['modifyResponse', 'Modify response'],
                ['modifyRequest', 'Modify request'],
                ['block', 'Block / fail'],
                ['breakpoint', 'Breakpoint'],
              ] as const).map(([t, label]) => (
                <button key={t} className={a.type === t ? 'active' : ''} onClick={() => a.type !== t && setAction(defaultAction(t, a))}>
                  {label}
                </button>
              ))}
            </div>

            {a.type === 'mock' && (
              <>
                <p className="hint">Sieve answers directly; the real server is never called.</p>
                <div className="field-label">Status</div>
                <StatusPicker value={a.status} onChange={(s) => setAction({ ...a, status: s ?? 200 })} />
                <div className="field-label">Headers</div>
                <HeaderEditor headers={a.headers} onChange={(headers) => setAction({ ...a, headers })} />
                <div className="field-label">Body</div>
                <JsonField value={a.body} onChange={(body) => setAction({ ...a, body })} rows={14} />
              </>
            )}

            {a.type === 'modifyResponse' && (
              <>
                <p className="hint">The request goes to the real server; its response is edited before your app sees it.</p>
                <div className="field-label">Status</div>
                <StatusPicker allowKeep value={a.status} onChange={(s) => setAction({ ...a, status: s })} />
                <div className="field-label">Set headers</div>
                <HeaderEditor headers={a.setHeaders} onChange={(setHeaders) => setAction({ ...a, setHeaders })} />
                <div className="field-label">Remove headers</div>
                <input placeholder="Comma separated, e.g. Cache-Control, ETag" value={a.removeHeaders.join(', ')} onChange={(e) => setAction({ ...a, removeHeaders: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })} />
                <div className="field-label">Body</div>
                <BodyEditor allowNone edit={a.body} onChange={(body) => setAction({ ...a, body })} />
              </>
            )}

            {a.type === 'modifyRequest' && (
              <>
                <div className="field-label">Rewrite URL <span className="muted">(regex find → replace, e.g. send prod calls to staging)</span></div>
                <div className="grid2">
                  <input className="mono" placeholder="https://api\.example\.com" value={a.urlRewrite?.find ?? ''} onChange={(e) => setAction({ ...a, urlRewrite: { find: e.target.value, replace: a.urlRewrite?.replace ?? '' } })} />
                  <input className="mono" placeholder="https://staging.example.com" value={a.urlRewrite?.replace ?? ''} onChange={(e) => setAction({ ...a, urlRewrite: { find: a.urlRewrite?.find ?? '', replace: e.target.value } })} />
                </div>
                <div className="field-label">Set query parameters</div>
                <HeaderEditor label="Add parameter" headers={a.setQuery ?? []} onChange={(setQuery) => setAction({ ...a, setQuery })} />
                <div className="field-label">Remove query parameters</div>
                <input placeholder="Comma separated, e.g. debug, cacheBust" value={(a.removeQuery ?? []).join(', ')} onChange={(e) => setAction({ ...a, removeQuery: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })} />
                <div className="field-label">Set headers</div>
                <HeaderEditor headers={a.setHeaders} onChange={(setHeaders) => setAction({ ...a, setHeaders })} />
                <div className="field-label">Remove headers</div>
                <input placeholder="Comma separated" value={a.removeHeaders.join(', ')} onChange={(e) => setAction({ ...a, removeHeaders: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })} />
                {gqlOn && (
                  <>
                    <div className="field-label">GraphQL variables <span className="muted">(merged into the matched operation's variables)</span></div>
                    <JsonField rows={6} value={a.graphqlVariables ?? ''} placeholder='{ "id": "123" }' onChange={(v) => setAction({ ...a, graphqlVariables: v.trim() ? v : undefined })} />
                  </>
                )}
                <div className="field-label">Body</div>
                <BodyEditor allowNone edit={a.body} onChange={(body) => setAction({ ...a, body })} />
              </>
            )}

            {a.type === 'block' && (
              <>
                <div className="segmented">
                  <button className={a.mode === 'status' ? 'active' : ''} onClick={() => setAction({ ...a, mode: 'status', status: a.status ?? 503 })}>Return a status</button>
                  <button className={a.mode === 'reset' ? 'active' : ''} onClick={() => setAction({ ...a, mode: 'reset' })}>Drop the connection</button>
                </div>
                {a.mode === 'status' && <StatusPicker value={a.status} onChange={(s) => setAction({ ...a, status: s ?? 503 })} />}
              </>
            )}

            {a.type === 'breakpoint' && (
              <>
                <p className="hint">Matching calls pause in Sieve so you can edit them by hand, then Execute, Continue or Abort. The app waits while paused.</p>
                <label className="check">
                  <input type="checkbox" checked={a.request} onChange={() => setAction({ ...a, request: !a.request })} />
                  Pause the request before it is sent (edit method, URL, headers, body)
                </label>
                <label className="check">
                  <input type="checkbox" checked={a.response} onChange={() => setAction({ ...a, response: !a.response })} />
                  Pause the response before the app gets it (edit status, headers, body)
                </label>
              </>
            )}

            <div className="field">
              <div className="field-label">Delay <span className="muted">{r.delayMs ? `${r.delayMs} ms` : 'none'}</span></div>
              <div className="delay-row">
                <input type="range" min={0} max={10000} step={100} value={r.delayMs ?? 0} onChange={(e) => set({ delayMs: Number(e.target.value) || undefined })} />
                {[0, 500, 2000, 5000].map((d) => (
                  <button key={d} className={`chip ${(r.delayMs ?? 0) === d ? 'on' : ''}`} onClick={() => set({ delayMs: d || undefined })}>
                    {d ? `${d / 1000}s` : 'Off'}
                  </button>
                ))}
              </div>
            </div>
          </section>
        </div>
        <div className="modal-foot">
          <span className="muted">⌘↩ to save</span>
          <div className="spacer" />
          <button className="small-btn" onClick={onCancel}>Cancel</button>
          <button className="primary-btn" disabled={!!error} onClick={() => onSave(r)}>Save rule</button>
        </div>
      </div>
    </div>
  );
}
