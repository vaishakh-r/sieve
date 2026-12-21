import type { ProxyStatus } from '../../shared/api';
import type { View } from '../App';
import type { ThemeMode } from '../../shared/api';
import { THROTTLE_PROFILES } from '../../core/types';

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
  paused: number;
  onShowPaused: () => void;
  onThrottle: (profile: string) => void;
  onCustomThrottle: () => void;
  theme: ThemeMode;
  onCycleTheme: () => void;
}

export function Toolbar({ status, view, setView, ruleCount, onToggleRecording, onClear, onDevices, onExport, total, shown, paused, onShowPaused, onThrottle, onCustomThrottle, theme, onCycleTheme }: Props) {
  const throttle = status?.settings.throttle?.profile ?? 'off';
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
      {paused > 0 && (
        <button className="paused-pill" onClick={onShowPaused} title="Show paused requests">
          ⏸ {paused} paused
        </button>
      )}
      <select
        className={`throttle-select ${throttle !== 'off' ? 'on' : ''}`}
        value={throttle}
        title="Simulate network conditions"
        onChange={(e) => (e.target.value === 'custom' ? onCustomThrottle() : onThrottle(e.target.value))}
      >
        {Object.entries(THROTTLE_PROFILES).map(([k, p]) => (
          <option key={k} value={k}>
            {k === 'off' ? 'Network: normal' : p.label}
          </option>
        ))}
        <option value="custom">Custom…</option>
      </select>
      <button className="icon-btn" onClick={onExport} title="Export visible requests as HAR">Export HAR</button>
      <button className="icon-btn" onClick={onDevices} title="Devices, certificates and proxy settings (⌘D)">
        Devices &amp; Setup
      </button>
      <button
        className="icon-btn theme-btn"
        onClick={onCycleTheme}
        title={`Appearance: ${theme === 'system' ? 'match macOS' : theme} (click to change)`}
      >
        {theme === 'system' ? 'Auto' : theme === 'light' ? '☀' : '☾'}
      </button>
      <div className={`proxy-pill ${status?.running ? 'ok' : 'bad'}`} title={status?.addresses.join(', ')}>
        {status?.running ? `:${status.port}` : 'stopped'}
        {status?.systemProxy && <span className="sys">system</span>}
      </div>
    </header>
  );
}
