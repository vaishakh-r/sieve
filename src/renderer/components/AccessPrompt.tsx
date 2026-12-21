import type { AccessRequest } from '../../core/types';
import type { ProxyStatus } from '../../shared/api';
import { api } from '../api';

interface Props {
  requests: AccessRequest[];
  onStatus: (s: ProxyStatus) => void;
}

/** Shown when a device other than this Mac tries to use the proxy. */
export function AccessPrompt({ requests, onStatus }: Props) {
  const req = requests[0];
  if (!req) return null;
  const decide = async (allow: boolean) => onStatus(await api.invoke('access:resolve', req.ip, allow));
  return (
    <div className="modal-backdrop">
      <div className="modal access-prompt" role="alertdialog" aria-labelledby="access-title">
        <div className="modal-head">
          <h2 id="access-title">Allow a device to use Sieve?</h2>
          {requests.length > 1 && <span className="count accent">{requests.length} waiting</span>}
        </div>
        <div className="modal-body">
          <p>
            A device at <code>{req.ip}</code> is trying to send its traffic through Sieve on this Mac.
          </p>
          <p className="muted">
            Allow it only if it is your phone or test device. If you don't recognise it, deny it: anyone allowed can use this Mac as a proxy, and their traffic appears in your session.
          </p>
          <p className="muted small">Sieve remembers your choice. Change it any time in Devices &amp; Setup › Access control. Unanswered requests are dropped after a minute.</p>
        </div>
        <div className="modal-foot">
          <div className="spacer" />
          <button className="small-btn danger" onClick={() => decide(false)}>Deny</button>
          <button className="primary-btn" onClick={() => decide(true)}>Allow</button>
        </div>
      </div>
    </div>
  );
}
