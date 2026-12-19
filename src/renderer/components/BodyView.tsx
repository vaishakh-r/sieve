import { useMemo, useState, type ReactNode } from 'react';
import { prettyBody } from '../format';

function highlightJson(text: string): (string | ReactNode)[] {
  const out: (string | ReactNode)[] = [];
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) {
      out.push(
        <span key={k++} className={m[2] ? 'j-key' : 'j-str'}>
          {m[1]}
        </span>,
      );
      if (m[2]) out.push(m[2]);
    } else if (m[3]) out.push(<span key={k++} className="j-lit">{m[3]}</span>);
    else if (m[4]) out.push(<span key={k++} className="j-num">{m[4]}</span>);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

interface Props {
  body: string | null;
  encoding: 'utf8' | 'base64';
  contentType: string | null;
  size: number;
}

export function BodyView({ body, encoding, contentType, size }: Props) {
  const [raw, setRaw] = useState(false);
  const [find, setFind] = useState('');
  const pretty = useMemo(() => prettyBody(encoding === 'utf8' ? body : null, contentType), [body, encoding, contentType]);

  if (!body) {
    return <div className="body-empty">{size > 0 ? `Body not captured (${size} bytes, over capture limit or streamed)` : 'No body'}</div>;
  }
  if (encoding === 'base64') {
    if ((contentType ?? '').startsWith('image/')) {
      return (
        <div className="body-image">
          <img src={`data:${contentType};base64,${body}`} alt="response" />
        </div>
      );
    }
    return <div className="body-empty">Binary content ({contentType ?? 'unknown type'}), {size} bytes</div>;
  }
  const text = raw ? body : pretty.text;
  const tooBig = text.length > 400_000;
  let content: (string | ReactNode)[] | string = pretty.json && !raw && !tooBig ? highlightJson(text) : text;
  let matches = 0;
  if (find && !tooBig) {
    const parts = text.split(find);
    matches = parts.length - 1;
    if (matches > 0)
      content = parts.flatMap((p, i) => (i === 0 ? [p] : [<mark key={`m${i}`}>{find}</mark>, p]));
  }
  return (
    <div className="body-view">
      <div className="body-tools">
        {pretty.json && (
          <div className="segmented tiny">
            <button className={!raw ? 'active' : ''} onClick={() => setRaw(false)}>Pretty</button>
            <button className={raw ? 'active' : ''} onClick={() => setRaw(true)}>Raw</button>
          </div>
        )}
        <input className="body-find" placeholder="Find in body" value={find} onChange={(e) => setFind(e.target.value)} />
        {find && <span className="muted">{matches} match{matches === 1 ? '' : 'es'}</span>}
      </div>
      <pre className="code">{content}</pre>
    </div>
  );
}
