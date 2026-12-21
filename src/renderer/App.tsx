import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parseFilter } from '../core/filter';
import type { AccessRequest, Breakpoint, Flow, Rule, ThrottleSettings } from '../core/types';
import { AccessPrompt } from './components/AccessPrompt';
import { THROTTLE_PROFILES } from '../core/types';
import { BreakpointPanel } from './components/BreakpointPanel';
import type { ProxyStatus, ThemeMode } from '../shared/api';
import { api } from './api';
import { FilterBar, QuickFilters, quickFiltersToQuery, emptyQuick } from './components/FilterBar';
import { FlowTable } from './components/FlowTable';
import { Inspector } from './components/Inspector';
import { Sidebar } from './components/Sidebar';
import { RulesView } from './components/RulesView';
import { RuleEditor } from './components/RuleEditor';
import { DevicesPanel } from './components/DevicesPanel';
import { Toolbar } from './components/Toolbar';
import { toHar } from './format';
import { newRuleId } from '../core/rules';

const MAX_FLOWS = 50_000;

export type View = 'traffic' | 'rules';

export function App() {
  const [flows, setFlows] = useState<Flow[]>([]);
  const indexRef = useRef(new Map<number, number>());
  const [status, setStatus] = useState<ProxyStatus | null>(null);
  const [rules, setRules] = useState<Rule[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [quick, setQuick] = useState<QuickFilters>(emptyQuick);
  const [view, setView] = useState<View>('traffic');
  const [editing, setEditing] = useState<Rule | null>(null);
  const [showDevices, setShowDevices] = useState(false);
  const [hideTunnels, setHideTunnels] = useState(true);
  const [toast, setToast] = useState<string | null>(null);
  const [breakpoints, setBreakpoints] = useState<Breakpoint[]>([]);
  const [bpHidden, setBpHidden] = useState(false);
  const [access, setAccess] = useState<AccessRequest[]>([]);
  useEffect(() => {
    api.invoke('access:list').then(setAccess);
    return api.onAccess(setAccess);
  }, []);
  const seenBp = useRef(new Set<string>());
  const filterInputRef = useRef<HTMLInputElement>(null);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((t) => (t === msg ? null : t)), 2600);
  }, []);
  const [theme, setTheme] = useState<ThemeMode>('system');
  useEffect(() => {
    api.invoke('theme:get').then(setTheme);
  }, []);
  const cycleTheme = useCallback(async () => {
    const next: ThemeMode = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
    setTheme(await api.invoke('theme:set', next));
    notify(next === 'system' ? 'Appearance: match macOS' : `Appearance: ${next}`);
  }, [theme, notify]);

  useEffect(() => {
    api.invoke('status:get').then(setStatus);
    api.invoke('rules:get').then(setRules);
    const t = setInterval(() => api.invoke('status:get').then(setStatus), 5000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    api.invoke('breakpoints:list').then(setBreakpoints);
    return api.onBreakpoints((list) => {
      // A newly paused exchange always brings the editor back.
      if (list.some((b) => !seenBp.current.has(b.id))) setBpHidden(false);
      list.forEach((b) => seenBp.current.add(b.id));
      setBreakpoints(list);
    });
  }, []);

  const setThrottle = useCallback(
    async (profile: string) => {
      if (!status) return;
      const cur = status.settings.throttle;
      const preset = THROTTLE_PROFILES[profile];
      const next: ThrottleSettings = preset
        ? { profile, hosts: cur.hosts, downKbps: preset.downKbps, upKbps: preset.upKbps, latencyMs: preset.latencyMs, jitterMs: preset.jitterMs, lossPct: preset.lossPct }
        : { ...cur, profile: 'custom' };
      setStatus(await api.invoke('proxy:updateSettings', { throttle: next }));
      notify(profile === 'off' ? 'Throttling off' : `Network: ${preset?.label ?? 'Custom'}`);
    },
    [status, notify],
  );

  useEffect(
    () =>
      api.onFlows((batch) => {
        setFlows((prev) => {
          let next = prev;
          let copied = false;
          const idx = indexRef.current;
          for (const f of batch) {
            const at = idx.get(f.id);
            if (!copied) {
              next = prev.slice();
              copied = true;
            }
            if (at !== undefined && next[at]?.id === f.id) next[at] = f;
            else {
              idx.set(f.id, next.length);
              next.push(f);
            }
          }
          if (next.length > MAX_FLOWS) {
            next = next.slice(next.length - MAX_FLOWS);
            idx.clear();
            next.forEach((f, i) => idx.set(f.id, i));
          }
          return next;
        });
      }),
    [],
  );

  const clear = useCallback(() => {
    indexRef.current.clear();
    setFlows([]);
    setSelectedId(null);
  }, []);

  const toggleRecording = useCallback(async () => {
    if (!status) return;
    setStatus(await api.invoke('proxy:setRecording', !status.recording));
  }, [status]);

  const saveRules = useCallback(async (next: Rule[]) => {
    setRules(await api.invoke('rules:save', next));
  }, []);

  const upsertRule = useCallback(
    async (rule: Rule) => {
      const exists = rules.some((r) => r.id === rule.id);
      await saveRules(exists ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule]);
      setEditing(null);
      notify(exists ? 'Rule saved' : `Rule "${rule.name}" added`);
    },
    [rules, saveRules, notify],
  );

  const fullQuery = useMemo(() => [quickFiltersToQuery(quick), query].filter(Boolean).join(' '), [quick, query]);
  const parsed = useMemo(() => parseFilter(fullQuery), [fullQuery]);
  const visible = useMemo(
    () => flows.filter((f) => (!hideTunnels || f.state !== 'tunnel') && parsed.predicate(f)),
    [flows, parsed, hideTunnels],
  );
  const selected = useMemo(() => flows.find((f) => f.id === selectedId) ?? null, [flows, selectedId]);

  const ruleHits = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of flows) for (const id of f.appliedRules) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, [flows]);

  const exportHar = useCallback(async () => {
    const ok = await api.invoke('file:save', `sieve-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.har`, toHar(visible));
    if (ok) notify(`Exported ${visible.length} requests`);
  }, [visible, notify]);

  useEffect(
    () =>
      api.onMenu(async (action) => {
        if (action.startsWith('theme:')) {
          setTheme(action.slice(6) as ThemeMode);
          return;
        }
        switch (action) {
          case 'toggle-recording':
            toggleRecording();
            break;
          case 'clear':
            clear();
            break;
          case 'focus-filter':
            setView('traffic');
            setTimeout(() => filterInputRef.current?.focus(), 0);
            break;
          case 'new-rule':
            setEditing(blankRule());
            break;
          case 'devices':
            setShowDevices(true);
            break;
          case 'export-har':
            exportHar();
            break;
          case 'export-rules':
            if (await api.invoke('file:save', 'sieve-rules.json', JSON.stringify(rules, null, 2))) notify('Rules exported');
            break;
          case 'import-rules': {
            const text = await api.invoke('file:open');
            if (!text) break;
            try {
              const imported = JSON.parse(text) as Rule[];
              if (!Array.isArray(imported)) throw new Error('not a list');
              const fresh = imported.map((r) => ({ ...r, id: newRuleId() }));
              await saveRules([...rules, ...fresh]);
              notify(`Imported ${fresh.length} rules`);
            } catch (e) {
              notify(`Import failed: ${(e as Error).message}`);
            }
            break;
          }
        }
      }),
    [toggleRecording, clear, exportHar, rules, saveRules, notify],
  );

  return (
    <div className="app">
      <Toolbar
        status={status}
        view={view}
        setView={setView}
        ruleCount={rules.filter((r) => r.enabled).length}
        onToggleRecording={toggleRecording}
        onClear={clear}
        onDevices={() => setShowDevices(true)}
        onExport={exportHar}
        total={flows.length}
        shown={visible.length}
        paused={breakpoints.length}
        onShowPaused={() => setBpHidden(false)}
        onThrottle={setThrottle}
        onCustomThrottle={() => setShowDevices(true)}
        theme={theme}
        onCycleTheme={cycleTheme}
      />
      {status?.error && <div className="banner error">{status.error}. Change the port in Devices &amp; Setup.</div>}
      {view === 'traffic' ? (
        <div className="main">
          <Sidebar flows={flows} query={query} setQuery={setQuery} />
          <div className="center">
            <FilterBar
              inputRef={filterInputRef}
              query={query}
              setQuery={setQuery}
              quick={quick}
              setQuick={setQuick}
              errors={parsed.errors}
              hideTunnels={hideTunnels}
              setHideTunnels={setHideTunnels}
            />
            <div className={`split ${selected ? "has-inspector" : ""}`}>
              <FlowTable flows={visible} selectedId={selectedId} onSelect={setSelectedId} rules={rules} />
              {selected && (
                <Inspector
                  flow={selected}
                  rules={rules}
                  onClose={() => setSelectedId(null)}
                  onCreateRule={(r) => setEditing(r)}
                  notify={notify}
                  onSkipCertCheck={async (host) => {
                    if (!status) return;
                    const list = [...status.settings.insecureHosts.filter((h) => h !== host), host];
                    setStatus(await api.invoke('proxy:updateSettings', { insecureHosts: list }));
                    notify(`Certificate checks skipped for ${host}. Retry the request.`);
                  }}
                />
              )}
            </div>
          </div>
        </div>
      ) : (
        <RulesView
          rules={rules}
          hits={ruleHits}
          onChange={saveRules}
          onEdit={(r) => setEditing(r)}
          onNew={() => setEditing(blankRule())}
          selected={selected}
        />
      )}
      {editing && <RuleEditor rule={editing} flows={flows} onSave={upsertRule} onCancel={() => setEditing(null)} />}
      {showDevices && status && (
        <DevicesPanel status={status} onStatus={setStatus} onClose={() => setShowDevices(false)} notify={notify} />
      )}
      {breakpoints.length > 0 && !bpHidden && <BreakpointPanel breakpoints={breakpoints} onHide={() => setBpHidden(true)} />}
      {access.length > 0 && <AccessPrompt requests={access} onStatus={setStatus} />}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

export function blankRule(): Rule {
  return {
    id: newRuleId(),
    name: 'New rule',
    enabled: true,
    match: { url: '', urlMatchType: 'contains', methods: [] },
    action: { type: 'mock', status: 200, headers: [{ name: 'Content-Type', value: 'application/json' }], body: '{\n  \n}' },
  };
}
