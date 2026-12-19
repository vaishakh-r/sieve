import type { HeaderEdit } from '../../core/types';

interface Props {
  headers: HeaderEdit[];
  onChange: (h: HeaderEdit[]) => void;
  label?: string;
}

const COMMON = ['Content-Type', 'Cache-Control', 'Authorization', 'Set-Cookie', 'Access-Control-Allow-Origin', 'Retry-After', 'Location'];

export function HeaderEditor({ headers, onChange, label = 'Add header' }: Props) {
  const update = (i: number, patch: Partial<HeaderEdit>) => onChange(headers.map((h, j) => (i === j ? { ...h, ...patch } : h)));
  return (
    <div className="header-editor">
      <datalist id="common-headers">
        {COMMON.map((h) => (
          <option key={h} value={h} />
        ))}
      </datalist>
      {headers.map((h, i) => (
        <div key={i} className="header-row">
          <input list="common-headers" placeholder="Name" value={h.name} onChange={(e) => update(i, { name: e.target.value })} />
          <input placeholder="Value" value={h.value} onChange={(e) => update(i, { value: e.target.value })} />
          <button className="x-btn" onClick={() => onChange(headers.filter((_, j) => j !== i))}>×</button>
        </div>
      ))}
      <button className="link-btn" onClick={() => onChange([...headers, { name: '', value: '' }])}>+ {label}</button>
    </div>
  );
}
