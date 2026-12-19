import type { ProxyStatus } from '../../shared/api';
import type { View } from '../App';

interface Props {
  status: ProxyStatus | null;
  view: View;
  setView: (v: View) => void;
  ruleCount: number;
  onToggleRecording: () => void;
  onClear: () => void;
  onDevices: () => void;
  onExport: () => void;
  total: number;
  shown: number;
}

export function Toolbar({ status, view, setView, ruleCount, onToggleRecording, onClear, onDevices, onExport, total, shown }: Props) {
  const recording = status?.recording ?? true;
  return (
    <header className="toolbar">
      <div className="traffic-light-space" />
      <div className="brand">Sieve</div>
      <button className={`icon-btn rec ${recording ? 'on' : ''}`} onClick={onToggleRecording} title="Start/stop recording (⌘R)">
        <span className="dot" /> {recording ? 'Recording' : 'Paused'}
      </button>
      <button className="icon-btn" onClick={onClear} title="Clear session (⌘K)">Clear</button>
      <div className="segmented">
        <button className={view === 'traffic' ? 'active' : ''} onClick={() => setView('traffic')}>
          Traffic <span className="count">{shown === total ? total : `${shown}/${total}`}</span>
        </button>
        <button className={view === 'rules' ? 'active' : ''} onClick={() => setView('rules')}>
          Rules <span className={`count ${ruleCount ? 'accent' : ''}`}>{ruleCount}</span>
        </button>
      </div>
      <div className="spacer" />
      <button className="icon-btn" onClick={onExport} title="Export visible requests as HAR">Export HAR</button>
      <button className="icon-btn" onClick={onDevices} title="Devices, certificates and proxy settings (⌘D)">
        Devices &amp; Setup
      </button>
      <div className={`proxy-pill ${status?.running ? 'ok' : 'bad'}`} title={status?.addresses.join(', ')}>
        {status?.running ? `:${status.port}` : 'stopped'}
        {status?.systemProxy && <span className="sys">system</span>}
      </div>
    </header>
  );
}
