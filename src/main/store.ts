import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ProxySettings, Rule } from '../core/types';
import { DEFAULT_SETTINGS } from '../core/types';

export interface StoredState {
  settings: ProxySettings;
  rules: Rule[];
  systemProxyOnStart: boolean;
  theme: 'system' | 'light' | 'dark';
}

export class Store {
  private file: string;
  state: StoredState;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'sieve-state.json');
    this.state = { settings: { ...DEFAULT_SETTINGS }, rules: [], systemProxyOnStart: false, theme: 'system' };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<StoredState>;
      this.state = {
        settings: { ...DEFAULT_SETTINGS, ...(raw.settings ?? {}) },
        rules: Array.isArray(raw.rules) ? raw.rules : [],
        systemProxyOnStart: !!raw.systemProxyOnStart,
        theme: raw.theme === 'light' || raw.theme === 'dark' ? raw.theme : 'system',
      };
      // Versions before per-host exceptions saved verifyUpstream=false by default; turn checking on once.
      if (raw.settings && !('insecureHosts' in raw.settings)) this.state.settings.verifyUpstream = true;
    } catch {
      /* first run */
    }
  }

  save(): void {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }
}
