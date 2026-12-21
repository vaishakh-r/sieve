import { useCallback, useEffect, useState } from 'react';
import type { AndroidDevice, IosSimulator, StepResult } from '../../shared/device-types';
import type { ProxyStatus } from '../../shared/api';
import type { ThrottleSettings } from '../../core/types';
import { THROTTLE_PROFILES } from '../../core/types';
import { api } from '../api';

interface Props {
  status: ProxyStatus;
  onStatus: (s: ProxyStatus) => void;
  onClose: () => void;
  notify: (m: string) => void;
}

function Result({ r }: { r: StepResult | undefined }) {
  if (!r) return null;
  return (
    <div className={`step-result ${r.ok ? 'ok' : 'bad'}`}>
      {r.steps.map((s, i) => (
        <div key={i}>
          {s.ok ? '✓' : '✗'} {s.label}
          {s.detail && <span className="muted"> · {s.detail}</span>}
        </div>
      ))}
      {r.manual && <div className="manual">{r.manual}</div>}
    </div>
  );
}

export function DevicesPanel({ status, onStatus, onClose, notify }: Props) {
  const [ios, setIos] = useState<IosSimulator[]>([]);
  const [android, setAndroid] = useState<AndroidDevice[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, StepResult>>({});
  const [port, setPort] = useState(String(status.port));
  const [include, setInclude] = useState(status.settings.sslInclude.join(', '));
  const [exclude, setExclude] = useState(status.settings.sslExclude.join(', '));
  const [insecure, setInsecure] = useState(status.settings.insecureHosts.join(', '));
  const [newIp, setNewIp] = useState('');
  const setLists = async (accessAllow: string[], accessDeny: string[]) => onStatus(await api.invoke('proxy:updateSettings', { accessAllow, accessDeny }));
  const [net, setNet] = useState<ThrottleSettings>(status.settings.throttle);
  const [netHosts, setNetHosts] = useState(status.settings.throttle.hosts.join(', '));
  const saveNet = async (next: ThrottleSettings) => {
    setNet(next);
    onStatus(await api.invoke('proxy:updateSettings', { throttle: next }));
  };
  const numField = (key: 'downKbps' | 'upKbps' | 'latencyMs' | 'jitterMs' | 'lossPct', label: string, max: number) => (
    <label>
      {label}
      <input
        type="number"
        min={0}
        max={max}
        value={net[key]}
        onChange={(e) => setNet({ ...net, profile: 'custom', [key]: Math.max(0, Math.min(max, Number(e.target.value) || 0)) })}
      />
    </label>
  );

  const refresh = useCallback(async () => {
    const d = await api.invoke('devices:list');
    setIos(d.ios);
    setAndroid(d.android);
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 4000);
    return () => clearInterval(t);
  }, [refresh]);

  const runStep = async (key: string, fn: () => Promise<StepResult>) => {
    setBusy(key);
    try {
      const r = await fn();
      setResults((cur) => ({ ...cur, [key]: r }));
      notify(r.ok ? 'Done' : r.manual ? 'One manual step left' : 'Some steps failed');
    } finally {
      setBusy(null);
      onStatus(await api.invoke('status:get'));
    }
  };

  const saveSettings = async () => {
    const split = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
    const p = Number(port);
    onStatus(
      await api.invoke('proxy:updateSettings', {
        ...(p >= 1 && p <= 65535 ? { port: p } : {}),
        sslInclude: split(include),
        sslExclude: split(exclude),
        insecureHosts: split(insecure),
      }),
    );
    notify('Proxy settings saved');
  };

  const isMac = status.platform === 'darwin';
  const lan = status.addresses[0] ?? 'your-mac-ip';

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal devices" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
        <div className="modal-head">
          <h2>Devices &amp; Setup</h2>
          <div className="spacer" />
          <button className="close-btn" onClick={onClose}>×</button>
        </div>
        <div className="modal-body">
          <section>
            <h3>iOS Simulator</h3>
            <p className="hint">Simulators use the Mac's network settings. One click installs and trusts the Sieve certificate in the simulator and routes the Mac's traffic through Sieve.</p>
            {!isMac && <p className="err">Only available on macOS.</p>}
            {isMac && ios.length === 0 && <p className="muted">No booted simulators. Boot one from Xcode or <code>xcrun simctl boot</code>; it appears here automatically.</p>}
            {ios.map((d) => (
              <div key={d.udid} className="device-row">
                <div>
                  <b>{d.name}</b> <span className="muted">{d.runtime}</span>
                </div>
                <button className="primary-btn" disabled={busy !== null} onClick={() => runStep(d.udid, () => api.invoke('devices:ios:setup', d.udid))}>
                  {busy === d.udid ? 'Setting up…' : 'Set up'}
                </button>
                <Result r={results[d.udid]} />
              </div>
            ))}
          </section>

          <section>
            <h3>Android Emulator</h3>
            <p className="hint">
              Uses <code>adb reverse</code> so the emulator reaches Sieve on its own localhost, and sets the device proxy. On emulator images without Google Play the certificate is installed as a
              system CA, so every app trusts it with no code change (Android 7 to 15).
            </p>
            {android.length === 0 && <p className="muted">No devices found by adb. Start an emulator (or plug in a phone with USB debugging); it appears here automatically.</p>}
            {android.map((d) => (
              <div key={d.serial} className="device-row">
                <div>
                  <b>{d.model}</b> <span className="muted">{d.serial} · {d.state}</span>
                </div>
                <div className="row-btns">
                  <button className="primary-btn" disabled={busy !== null || d.state !== 'device'} onClick={() => runStep(d.serial, () => api.invoke('devices:android:setup', d.serial))}>
                    {busy === d.serial ? 'Setting up…' : 'Set up'}
                  </button>
                  <button className="small-btn" disabled={busy !== null} onClick={() => runStep(`${d.serial}-off`, () => api.invoke('devices:android:teardown', d.serial))}>
                    Remove proxy
                  </button>
                </div>
                <Result r={results[d.serial] ?? results[`${d.serial}-off`]} />
              </div>
            ))}
          </section>

          <section>
            <h3>This Mac</h3>
            <div className="device-row">
              <div>
                <b>macOS system proxy</b> <span className="muted">{status.systemProxy ? `On, pointing at 127.0.0.1:${status.port}` : 'Off'}</span>
              </div>
              <button className="small-btn" disabled={!isMac || busy !== null} onClick={() => runStep('sys', () => api.invoke('systemProxy:set', !status.systemProxy))}>
                {status.systemProxy ? 'Turn off' : 'Turn on'}
              </button>
              <Result r={results.sys} />
            </div>
            <div className="device-row">
              <div>
                <b>Trust certificate on this Mac</b> <span className="muted">needed for browsers and desktop apps</span>
              </div>
              <button className="small-btn" disabled={!isMac || busy !== null} onClick={() => runStep('trust', () => api.invoke('ca:trustMac'))}>
                Trust
              </button>
              <Result r={results.trust} />
            </div>
          </section>

          <section>
            <h3>Physical phone on Wi-Fi</h3>
            <ol className="steps">
              <li>
                Set the phone's Wi-Fi HTTP proxy to <code>{lan}</code> port <code>{status.port}</code>.
              </li>
              <li>Approve the phone when Sieve asks (or pre-approve its IP under Access control).</li>
              <li>
                Open <code>http://{lan}:{status.port}/ssl</code> on the phone to download the certificate.
              </li>
              <li>iOS: install the profile, then enable it in Settings › General › About › Certificate Trust Settings.</li>
              <li>Android: install it as a CA certificate; your debug build needs a network security config that trusts user CAs (see README).</li>
            </ol>
          </section>

          <section>
            <h3>Access control</h3>
            <p className="hint">This Mac (localhost), simulators and emulators set up through <code>adb reverse</code> are always allowed. Any other device must be approved the first time it connects. Approved devices still can't use Sieve to reach services running on this Mac.</p>
            {status.settings.accessAllow.length === 0 && status.settings.accessDeny.length === 0 && <p className="muted">No other devices yet.</p>}
            {status.settings.accessAllow.map((ip) => (
              <div key={`a${ip}`} className="device-row">
                <div>
                  <code>{ip}</code> <span className="ok">allowed</span>
                </div>
                <div className="row-btns">
                  <button className="small-btn" onClick={() => setLists(status.settings.accessAllow.filter((x) => x !== ip), [...status.settings.accessDeny, ip])}>Deny</button>
                  <button className="small-btn" onClick={() => setLists(status.settings.accessAllow.filter((x) => x !== ip), status.settings.accessDeny)}>Forget</button>
                </div>
              </div>
            ))}
            {status.settings.accessDeny.map((ip) => (
              <div key={`d${ip}`} className="device-row">
                <div>
                  <code>{ip}</code> <span className="err">denied</span>
                </div>
                <div className="row-btns">
                  <button className="small-btn" onClick={() => setLists([...status.settings.accessAllow, ip], status.settings.accessDeny.filter((x) => x !== ip))}>Allow</button>
                  <button className="small-btn" onClick={() => setLists(status.settings.accessAllow, status.settings.accessDeny.filter((x) => x !== ip))}>Forget</button>
                </div>
              </div>
            ))}
            <div className="url-row">
              <input className="mono" placeholder="Pre-approve a device IP, e.g. 192.168.1.42" value={newIp} onChange={(e) => setNewIp(e.target.value.trim())} />
              <button
                className="small-btn"
                disabled={!/^(\d{1,3}\.){3}\d{1,3}$|^[0-9a-f:]+$/i.test(newIp)}
                onClick={() => {
                  setLists([...status.settings.accessAllow.filter((x) => x !== newIp), newIp], status.settings.accessDeny.filter((x) => x !== newIp));
                  setNewIp('');
                }}
              >
                Allow
              </button>
            </div>
          </section>

          <section>
            <h3>Network conditions</h3>
            <p className="hint">Simulate slow or unreliable networks for decrypted traffic. Pick a preset in the toolbar, or set your own values here. 0 means unlimited.</p>
            <div className="chips">
              {Object.entries(THROTTLE_PROFILES).map(([k, p]) => (
                <button
                  key={k}
                  className={`chip ${net.profile === k ? 'on' : ''}`}
                  onClick={() => saveNet({ profile: k, hosts: net.hosts, downKbps: p.downKbps, upKbps: p.upKbps, latencyMs: p.latencyMs, jitterMs: p.jitterMs, lossPct: p.lossPct })}
                >
                  {k === 'off' ? 'Off' : p.label}
                </button>
              ))}
              {net.profile === 'custom' && <span className="chip on">Custom</span>}
            </div>
            <div className="grid2" style={{ marginTop: 10 }}>
              {numField('downKbps', 'Download (kbit/s)', 1_000_000)}
              {numField('upKbps', 'Upload (kbit/s)', 1_000_000)}
              {numField('latencyMs', 'Added latency (ms)', 60_000)}
              {numField('jitterMs', 'Random extra latency up to (ms)', 60_000)}
              {numField('lossPct', 'Requests that fail (%)', 100)}
              <label>
                Only these hosts <span className="muted">(empty = all)</span>
                <input value={netHosts} onChange={(e) => setNetHosts(e.target.value)} placeholder="*.mycompany.com" />
              </label>
            </div>
            <button className="primary-btn" onClick={() => saveNet({ ...net, hosts: netHosts.split(',').map((x) => x.trim()).filter(Boolean) }).then(() => notify('Network conditions saved'))}>
              Apply network conditions
            </button>
          </section>

          <section>
            <h3>Proxy settings</h3>
            <div className="grid2">
              <label>
                Port
                <input value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} />
              </label>
              <label className="check inline">
                <input type="checkbox" checked={status.settings.sslProxying} onChange={async (e) => onStatus(await api.invoke('proxy:updateSettings', { sslProxying: e.target.checked }))} />
                Decrypt HTTPS
              </label>
              <label>
                Decrypt only these hosts <span className="muted">(empty = all, wildcards ok)</span>
                <input value={include} onChange={(e) => setInclude(e.target.value)} placeholder="*.mycompany.com, api.example.com" />
              </label>
              <label>
                Never decrypt <span className="muted">(certificate-pinned hosts)</span>
                <input value={exclude} onChange={(e) => setExclude(e.target.value)} />
              </label>
              <label className="check inline">
                <input type="checkbox" checked={status.settings.verifyUpstream} onChange={async (e) => onStatus(await api.invoke('proxy:updateSettings', { verifyUpstream: e.target.checked }))} />
                Check real servers' certificates (recommended)
              </label>
              <label>
                Skip certificate checks for <span className="muted">(self-signed staging servers, wildcards ok)</span>
                <input value={insecure} onChange={(e) => setInsecure(e.target.value)} placeholder="staging.mycompany.com, *.dev.local" disabled={!status.settings.verifyUpstream} />
              </label>
            </div>
            <button className="primary-btn" onClick={saveSettings}>Save settings</button>
            <div className="ca-info">
              <div>
                Root certificate SHA-256: <code>{status.caFingerprint}</code>
              </div>
              <button className="link-btn" onClick={() => api.invoke('ca:reveal')}>Show certificate in Finder</button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
