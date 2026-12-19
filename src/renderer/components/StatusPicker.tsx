import { STATUS_TEXT } from '../../core/util';

const GROUPS: { label: string; codes: number[] }[] = [
  { label: 'Success', codes: [200, 201, 202, 204] },
  { label: 'Redirect', codes: [301, 302, 304, 307] },
  { label: 'Client error', codes: [400, 401, 403, 404, 409, 413, 422, 429] },
  { label: 'Server error', codes: [500, 502, 503, 504] },
];

interface Props {
  value: number | undefined;
  onChange: (v: number | undefined) => void;
  allowKeep?: boolean;
}

export function StatusPicker({ value, onChange, allowKeep }: Props) {
  return (
    <div className="status-picker">
      {allowKeep && (
        <button className={`code-btn keep ${value === undefined ? 'on' : ''}`} onClick={() => onChange(undefined)}>
          Keep original
        </button>
      )}
      {GROUPS.map((g) => (
        <div key={g.label} className="code-group">
          <div className="code-group-label">{g.label}</div>
          <div className="code-row">
            {g.codes.map((c) => (
              <button
                key={c}
                className={`code-btn c${String(c)[0]} ${value === c ? 'on' : ''}`}
                onClick={() => onChange(c)}
                title={STATUS_TEXT[c]}
              >
                <b>{c}</b> <span>{STATUS_TEXT[c]}</span>
              </button>
            ))}
          </div>
        </div>
      ))}
      <label className="custom-code">
        Custom
        <input
          type="number"
          min={100}
          max={999}
          value={value ?? ''}
          placeholder="e.g. 418"
          onChange={(e) => onChange(e.target.value ? Number(e.target.value) : allowKeep ? undefined : 200)}
        />
      </label>
    </div>
  );
}
