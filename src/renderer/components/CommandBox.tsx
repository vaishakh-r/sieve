import { useMemo, useState } from 'react';
import { parseCommand } from '../../core/command';
import type { Flow, Rule } from '../../core/types';
import { describeAction, describeMatch } from './RulesView';

const EXAMPLES = [
  'change status of this call to 500',
  'set header "key1" to "val1"',
  'set query param page to 2 and limit to 50',
  'set field data.user.isPremium to true for query GetUserProfile',
  'mock 401 for /api/v1/me',
  'delay /api/search by 3s',
  'set request header Authorization to "Bearer test"',
  'redirect https://api.example.com to staging.example.com',
  'block *analytics*',
];

interface Props {
  selected: Flow | null;
  onAdd: (rules: Rule[]) => void;
  onEdit: (rule: Rule) => void;
}

export function CommandBox({ selected, onAdd, onEdit }: Props) {
  const [text, setText] = useState('');
  const [showExamples, setShowExamples] = useState(false);
  const result = useMemo(() => (text.trim() ? parseCommand(text, selected) : null), [text, selected]);
  const ok = !!result && result.rules.length > 0;

  const add = () => {
    if (!ok) return;
    onAdd(result!.rules);
    setText('');
  };

  return (
    <div className="command-box">
      <div className="command-row">
        <span className="command-icon">›</span>
        <input
          value={text}
          spellCheck={false}
          placeholder='Describe a rule, e.g. "change status of this call to 500" or "set header key1 to val1 for /api/users"'
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add();
            if (e.key === 'Escape') setText('');
          }}
        />
        <button className="small-btn" onClick={() => setShowExamples(!showExamples)}>Examples</button>
        <button className="primary-btn" disabled={!ok} onClick={add}>Add rule{ok && result!.rules.length > 1 ? 's' : ''}</button>
      </div>
      <div className="command-target muted">
        {selected ? (
          <>
            "This call" means the request selected in Traffic: <span className={`m-${selected.method.toLowerCase()}`}>{selected.method}</span>{' '}
            {selected.graphql?.[0]?.operationName ? <span className="gql-badge">{selected.graphql[0].operationName}</span> : null} <code>{selected.url.split('?')[0]}</code>
          </>
        ) : (
          <>No request selected in Traffic, so say which calls: "for /api/users", "for operation GetUser", "matching /users\/\d+/"</>
        )}
      </div>
      {showExamples && (
        <div className="chips">
          {EXAMPLES.map((ex) => (
            <button key={ex} className="chip" onClick={() => setText(ex)}>{ex}</button>
          ))}
        </div>
      )}
      {result && (
        <div className={`command-preview ${ok ? 'ok' : 'bad'}`}>
          {result.understood.length > 0 && (
            <ul className="understood">
              {result.understood.map((u, i) => (
                <li key={i}>✓ {u}</li>
              ))}
            </ul>
          )}
          {result.errors.map((e, i) => (
            <div key={i} className="err">{e}</div>
          ))}
          {result.rules.map((r) => (
            <div key={r.id} className="preview-rule">
              <span className={`action-tag ${r.action.type}`}>{r.action.type === 'modifyResponse' ? 'response' : r.action.type === 'modifyRequest' ? 'request' : r.action.type}</span>
              <div className="preview-text">
                <div className="rule-desc">{describeMatch(r)}</div>
                <div className="rule-desc strong">{describeAction(r)}</div>
              </div>
              <button className="link-btn" onClick={() => onEdit(r)}>Edit before adding</button>
            </div>
          ))}
          {ok && <div className="muted small">Press Enter to add</div>}
        </div>
      )}
    </div>
  );
}
