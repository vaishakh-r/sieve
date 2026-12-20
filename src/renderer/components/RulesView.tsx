import type { Flow, Rule } from '../../core/types';
import { CommandBox } from './CommandBox';
import { newRuleId } from '../../core/rules';

interface Props {
  rules: Rule[];
  hits: Map<string, number>;
  onChange: (rules: Rule[]) => void;
  onEdit: (r: Rule) => void;
  onNew: () => void;
  selected: Flow | null;
}

export function describeMatch(r: Rule): string {
  const m = r.match;
  const parts: string[] = [];
  if (m.methods?.length) parts.push(m.methods.join('/'));
  if (m.graphql) {
    const g = m.graphql;
    parts.push(
      `GraphQL ${g.operationType && g.operationType !== 'any' ? g.operationType + ' ' : ''}${
        g.operationName ? (g.operationNameMatch === 'regex' ? `/${g.operationName}/` : g.operationName) : 'any operation'
      }`,
    );
  }
  if (m.url) parts.push(`${m.urlMatchType === 'regex' ? 'URL ~ ' : m.urlMatchType === 'exact' ? 'URL = ' : m.urlMatchType === 'wildcard' ? 'URL like ' : 'URL contains '}${m.url}`);
  if (m.requestBody) parts.push(`body has ${m.requestBody}`);
  return parts.join(' · ') || 'Every request';
}

export function describeAction(r: Rule): string {
  const a = r.action;
  const delay = r.delayMs ? ` · +${r.delayMs} ms` : '';
  switch (a.type) {
    case 'mock':
      return `Mock ${a.status}${delay}`;
    case 'modifyResponse': {
      const bits = [a.status ? `status → ${a.status}` : null, a.setHeaders.length || a.removeHeaders.length ? 'headers' : null, a.body.mode !== 'none' ? `body (${a.body.mode})` : null].filter(Boolean);
      return `Modify response: ${bits.join(', ') || 'nothing yet'}${delay}`;
    }
    case 'modifyRequest': {
      const bits = [a.urlRewrite?.find ? 'URL' : null, a.setQuery?.length || a.removeQuery?.length ? 'query' : null, a.setHeaders.length || a.removeHeaders.length ? 'headers' : null, a.body.mode !== 'none' ? 'body' : null, a.graphqlVariables ? 'variables' : null].filter(Boolean);
      return `Modify request: ${bits.join(', ') || 'nothing yet'}${delay}`;
    }
    case 'block':
      return a.mode === 'reset' ? `Drop connection${delay}` : `Return ${a.status ?? 403}${delay}`;
    case 'breakpoint':
      return `Pause ${a.request && a.response ? 'request and response' : a.request ? 'request' : a.response ? 'response' : '(nothing selected)'}${delay}`;
  }
}

export function RulesView({ rules, hits, onChange, onEdit, onNew, selected }: Props) {
  const move = (i: number, d: number) => {
    const j = i + d;
    if (j < 0 || j >= rules.length) return;
    const next = rules.slice();
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  const allOn = rules.length > 0 && rules.every((r) => r.enabled);
  return (
    <div className="rules-view">
      <div className="rules-head">
        <div>
          <h2>Rules</h2>
          <p className="muted">Rules run top to bottom. Request rewrites apply first, then the first mock or block wins, then response edits stack.</p>
        </div>
        <div className="spacer" />
        {rules.length > 0 && (
          <button className="small-btn" onClick={() => onChange(rules.map((r) => ({ ...r, enabled: !allOn })))}>
            {allOn ? 'Disable all' : 'Enable all'}
          </button>
        )}
        <button className="primary-btn" onClick={onNew}>New rule</button>
      </div>
      <CommandBox selected={selected} onAdd={(added) => onChange([...rules, ...added])} onEdit={onEdit} />
      {rules.length === 0 && (
        <div className="empty">
          <div className="empty-title">No rules yet</div>
          <div>Type an instruction above, select a request in Traffic and choose <b>Create rule</b>, or start from scratch with ⌘N.</div>
        </div>
      )}
      <div className="rule-list">
        {rules.map((r, i) => (
          <div key={r.id} className={`rule-card ${r.enabled ? '' : 'disabled'}`}>
            <label className="switch">
              <input type="checkbox" checked={r.enabled} onChange={() => onChange(rules.map((x) => (x.id === r.id ? { ...x, enabled: !x.enabled } : x)))} />
              <span />
            </label>
            <div className="rule-main" onClick={() => onEdit(r)}>
              <div className="rule-name">
                <span className={`action-tag ${r.action.type}`}>{r.action.type === 'modifyResponse' ? 'response' : r.action.type === 'modifyRequest' ? 'request' : r.action.type}</span>
                {r.name}
              </div>
              <div className="rule-desc">{describeMatch(r)}</div>
              <div className="rule-desc strong">{describeAction(r)}</div>
            </div>
            <div className="rule-hits" title="Requests affected this session">{hits.get(r.id) ?? 0} hits</div>
            <div className="rule-btns">
              <button onClick={() => move(i, -1)} title="Move up">↑</button>
              <button onClick={() => move(i, 1)} title="Move down">↓</button>
              <button onClick={() => onChange([...rules.slice(0, i + 1), { ...structuredClone(r), id: newRuleId(), name: `${r.name} copy` }, ...rules.slice(i + 1)])} title="Duplicate">⧉</button>
              <button onClick={() => onChange(rules.filter((x) => x.id !== r.id))} title="Delete">🗑</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
