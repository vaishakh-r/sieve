import { useEffect, useState } from 'react';
import type { Flow, Rule } from '../../core/types';
import { regexForUrl, newRuleId } from '../../core/rules';
import { api } from '../api';
import { formatBytes, formatDuration, headerEntries, toCurl } from '../format';
import { BodyView } from './BodyView';

type Tab = 'request' | 'response' | 'graphql' | 'overview';

interface Props {
  flow: Flow;
  rules: Rule[];
  onClose: () => void;
  onCreateRule: (r: Rule) => void;
  notify: (m: string) => void;
  onSkipCertCheck: (host: string) => void;
}

function HeaderTable({ headers }: { headers: Flow['requestHeaders'] }) {
  const rows = headerEntries(headers);
  if (rows.length === 0) return <div className="body-empty">No headers</div>;
  return (
    <table className="kv">
      <tbody>
        {rows.map(([k, v], i) => (
          <tr key={i}>
            <td>{k}</td>
            <td>{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function QueryTable({ url }: { url: string }) {
  let params: [string, string][] = [];
  try {
    params = [...new URL(url).searchParams.entries()];
  } catch {
    /* ignore */
  }
  if (!params.length) return null;
  return (
    <>
      <div className="section-title">Query</div>
      <table className="kv">
        <tbody>
          {params.map(([k, v], i) => (
            <tr key={i}>
              <td>{k}</td>
              <td>{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function Inspector({ flow, rules, onClose, onCreateRule, notify, onSkipCertCheck }: Props) {
  const [tab, setTab] = useState<Tab>('response');
  const [menu, setMenu] = useState(false);
  useEffect(() => {
    if (tab === 'graphql' && !flow.graphql) setTab('response');
  }, [flow.id, flow.graphql, tab]);

  const op = flow.graphql?.[0];
  const ruleNames = flow.appliedRules.map((id) => rules.find((r) => r.id === id)?.name ?? id);

  const makeRule = (kind: 'mock' | 'modify' | 'block' | 'request' | 'breakpoint', scope: 'url' | 'gql') => {
    setMenu(false);
    const match: Rule['match'] =
      scope === 'gql' && op?.operationName
        ? { methods: [], url: flow.url.split("?")[0], urlMatchType: 'contains', graphql: { operationName: op.operationName, operationNameMatch: 'exact', operationType: op.operationType ?? 'any' } }
        : { methods: [flow.method], url: regexForUrl(flow.url), urlMatchType: 'regex' };
    const name = scope === 'gql' && op?.operationName ? op.operationName : `${flow.method} ${flow.path.split('?')[0]}`;
    let action: Rule['action'];
    switch (kind) {
      case 'mock': {
        const ct = Object.entries(flow.responseHeaders).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
        let body = flow.responseBodyEncoding === 'utf8' ? (flow.responseBody ?? '') : '';
        try {
          body = JSON.stringify(JSON.parse(body), null, 2);
        } catch {
          /* keep raw */
        }
        action = { type: 'mock', status: flow.status ?? 200, headers: ct ? [{ name: 'Content-Type', value: String(ct) }] : [], body };
        break;
      }
      case 'modify':
        action = { type: 'modifyResponse', status: undefined, setHeaders: [], removeHeaders: [], body: { mode: 'jsonMerge', patch: '{\n  \n}' } };
        break;
      case 'request':
        action = { type: 'modifyRequest', setHeaders: [], removeHeaders: [], body: { mode: 'none' } };
        break;
      case 'breakpoint':
        action = { type: 'breakpoint', request: true, response: true };
        break;
      default:
        action = { type: 'block', mode: 'status', status: 503 };
    }
    const prefix = { mock: 'Mock', modify: 'Modify', block: 'Block', request: 'Rewrite', breakpoint: 'Breakpoint' }[kind];
    onCreateRule({ id: newRuleId(), name: `${prefix} ${name}`, enabled: true, match, action });
  };

  const copy = async (text: string, what: string) => {
    await api.invoke('clipboard:write', text);
    notify(`${what} copied`);
  };

  return (
    <section className="inspector">
      <div className="insp-head">
        <div className="insp-url">
          <span className={`m-${flow.method.toLowerCase()}`}>{flow.method}</span> <span className="url-text" title={flow.url}>{flow.url}</span>
        </div>
        <div className="insp-actions">
          <div className="menu-wrap">
            <button className="primary-btn" onClick={() => setMenu(!menu)}>
              Create rule ▾
            </button>
            {menu && (
              <div className="menu" onMouseLeave={() => setMenu(false)}>
                {op?.operationName && <div className="menu-label">For GraphQL operation {op.operationName}</div>}
                {op?.operationName && (
                  <>
                    <button onClick={() => makeRule('mock', 'gql')}>Mock this operation's response</button>
                    <button onClick={() => makeRule('modify', 'gql')}>Modify this operation's response</button>
                    <button onClick={() => makeRule('request', 'gql')}>Modify this operation's request / variables</button>
                    <button onClick={() => makeRule('block', 'gql')}>Fail this operation with a status</button>
                    <button onClick={() => makeRule('breakpoint', 'gql')}>Breakpoint: pause this operation to edit it</button>
                  </>
                )}
                <div className="menu-label">For this URL</div>
                <button onClick={() => makeRule('mock', 'url')}>Mock response (start from this one)</button>
                <button onClick={() => makeRule('modify', 'url')}>Modify live response</button>
                <button onClick={() => makeRule('request', 'url')}>Modify request</button>
                <button onClick={() => makeRule('block', 'url')}>Return a status / block</button>
                <button onClick={() => makeRule('breakpoint', 'url')}>Breakpoint: pause to edit by hand</button>
              </div>
            )}
          </div>
          <button className="small-btn" onClick={() => copy(toCurl(flow), 'cURL')}>Copy cURL</button>
          <button className="small-btn" onClick={() => copy(flow.url, 'URL')}>Copy URL</button>
          <button className="close-btn" onClick={onClose} title="Close">×</button>
        </div>
      </div>
      <div className="insp-summary">
        <span className={`pill ${flow.state === 'error' || (flow.status && flow.status >= 400) ? 'bad' : 'ok'}`}>{flow.state === 'error' ? 'Error' : `${flow.status ?? '…'} ${flow.statusText ?? ''}`}</span>
        <span>{formatDuration(flow.duration)}</span>
        <span>{formatBytes(flow.responseSize)}</span>
        {op && (
          <span className="gql-badge">
            {op.operationType ?? 'graphql'} {op.operationName ?? '(anonymous)'}
            {flow.graphql!.length > 1 ? ` +${flow.graphql!.length - 1} batched` : ''}
            {op.persisted ? ' · persisted' : ''}
          </span>
        )}
        {ruleNames.length > 0 && <span className={`rule-badge ${flow.mocked ? 'mock' : ''}`}>{flow.mocked ? 'Mocked' : 'Modified'} by {ruleNames.join(', ')}</span>}
        {flow.error && !flow.certError && <span className="pill bad">{flow.error}</span>}
      </div>
      {flow.certError && (
        <div className="cert-banner">
          <div>
            <b>Blocked: {flow.certError.host} has an invalid certificate.</b> {flow.error?.replace(/^Certificate check failed for [^:]+: /, 'Reason: ')}
          </div>
          <div className="muted">
            This can mean someone is intercepting the connection between this Mac and the server. If it is your own staging server with a self-signed certificate, you can skip the check for this host only.
          </div>
          <button className="small-btn" onClick={() => onSkipCertCheck(flow.certError!.host)}>
            Skip certificate checks for {flow.certError.host}
          </button>
        </div>
      )}
      <div className="tabs">
        <button className={tab === 'request' ? 'active' : ''} onClick={() => setTab('request')}>Request</button>
        <button className={tab === 'response' ? 'active' : ''} onClick={() => setTab('response')}>Response</button>
        {flow.graphql && <button className={tab === 'graphql' ? 'active' : ''} onClick={() => setTab('graphql')}>GraphQL</button>}
        <button className={tab === 'overview' ? 'active' : ''} onClick={() => setTab('overview')}>Overview</button>
      </div>
      <div className="insp-body">
        {tab === 'request' && (
          <>
            <div className="section-title">Headers</div>
            <HeaderTable headers={flow.requestHeaders} />
            <QueryTable url={flow.url} />
            <div className="section-title">Body</div>
            <BodyView body={flow.requestBody} encoding={flow.requestBodyEncoding} contentType={String(flow.requestHeaders['content-type'] ?? flow.requestHeaders['Content-Type'] ?? '')} size={flow.requestSize} />
          </>
        )}
        {tab === 'response' && (
          <>
            <div className="section-title">Headers</div>
            <HeaderTable headers={flow.responseHeaders} />
            <div className="section-title">
              Body
              {flow.responseBody && flow.responseBodyEncoding === 'utf8' && (
                <button className="link-btn" onClick={() => copy(flow.responseBody!, 'Response body')}>copy</button>
              )}
            </div>
            <BodyView body={flow.responseBody} encoding={flow.responseBodyEncoding} contentType={flow.contentType} size={flow.responseSize} />
          </>
        )}
        {tab === 'graphql' && flow.graphql && (
          <>
            {flow.graphql.map((o) => (
              <div key={o.index} className="gql-op">
                <div className="section-title">
                  {flow.graphql!.length > 1 && `#${o.index} · `}
                  {o.operationType ?? 'operation'} {o.operationName ?? '(anonymous)'}
                </div>
                {o.query ? <pre className="code">{o.query}</pre> : <div className="body-empty">Persisted query (no document sent)</div>}
                <div className="section-title">Variables</div>
                <pre className="code">{JSON.stringify(o.variables, null, 2)}</pre>
              </div>
            ))}
          </>
        )}
        {tab === 'overview' && (
          <table className="kv">
            <tbody>
              {[
                ['URL', flow.url],
                ['Scheme', flow.scheme],
                ['Host', `${flow.host}:${flow.port}`],
                ['Client', flow.clientAddress ?? ''],
                ['Started', new Date(flow.startedAt).toLocaleString()],
                ['Duration', formatDuration(flow.duration)],
                ['Request size', formatBytes(flow.requestSize)],
                ['Response size', formatBytes(flow.responseSize)],
                ['Content type', flow.contentType ?? ''],
                ['State', flow.state],
              ].map(([k, v]) => (
                <tr key={k}>
                  <td>{k}</td>
                  <td>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
