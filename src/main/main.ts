import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, shell } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CertificateAuthority, certFingerprintSha256 } from '../core/ca';
import {
  getMacSystemProxy,
  listAndroidDevices,
  listIosSimulators,
  localIPv4Addresses,
  setMacSystemProxy,
  setupAndroid,
  setupIosSimulator,
  teardownAndroid,
  trustCaOnMac,
} from '../core/devices';
import { ProxyServer } from '../core/proxy';
import type { Flow } from '../core/types';
import type { Channels, ProxyStatus, ThemeMode } from '../shared/api';
import { Store } from './store';

const userData = app.getPath('userData');
const store = new Store(userData);
const caDir = path.join(userData, 'ca');
const ca = CertificateAuthority.loadOrCreate(caDir);
const caPath = CertificateAuthority.certPath(caDir);
const caFingerprint = certFingerprintSha256(ca.certPem);
const proxy = new ProxyServer(ca, store.state.settings);
proxy.setRules(store.state.rules);

let win: BrowserWindow | null = null;
let lastError: string | null = null;
let systemProxyOn = false;

// Batch flow events to the renderer so heavy traffic doesn't flood IPC.
const pending = new Map<number, Flow>();
let flushTimer: NodeJS.Timeout | null = null;
function queueFlow(flow: Flow) {
  pending.set(flow.id, flow);
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      const batch = [...pending.values()];
      pending.clear();
      win?.webContents.send('flows', batch);
    }, 80);
  }
}
proxy.on('flow', queueFlow);
proxy.on('flow-update', queueFlow);
proxy.on('error', (err: Error) => console.error('[proxy]', err.message));
const pushBreakpoints = () => {
  win?.webContents.send('breakpoints', proxy.listBreakpoints());
  // Bring the window forward so a paused request isn't missed.
  if (win && proxy.listBreakpoints().length) {
    if (win.isMinimized()) win.restore();
    if (process.platform === 'darwin') app.dock?.bounce('informational');
  }
};
proxy.on('breakpoint', pushBreakpoints);
proxy.on('access-request', () => {
  win?.webContents.send('access', proxy.listAccessRequests());
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    if (process.platform === 'darwin') app.dock?.bounce('critical');
  }
});
proxy.on('access-resolved', () => win?.webContents.send('access', proxy.listAccessRequests()));
proxy.on('access-changed', () => {
  store.state.settings = proxy.getSettings();
  store.save();
});
proxy.on('breakpoint-resolved', () => win?.webContents.send('breakpoints', proxy.listBreakpoints()));

async function startProxy() {
  try {
    await proxy.start(store.state.settings.port);
    lastError = null;
  } catch (err) {
    lastError = `Could not listen on port ${store.state.settings.port}: ${(err as Error).message}`;
  }
}

async function status(): Promise<ProxyStatus> {
  systemProxyOn = await getMacSystemProxy(proxy.port).catch(() => false);
  return {
    running: proxy.running,
    port: proxy.port,
    recording: proxy.recording,
    settings: proxy.getSettings(),
    caPath,
    caFingerprint,
    addresses: localIPv4Addresses(),
    systemProxy: systemProxyOn,
    error: lastError,
    platform: process.platform,
  };
}

type Handler<K extends keyof Channels> = (...args: Parameters<Channels[K]>) => ReturnType<Channels[K]> | Promise<ReturnType<Channels[K]>>;
function handle<K extends keyof Channels>(channel: K, fn: Handler<K>) {
  ipcMain.handle(channel, (_e, ...args) => fn(...(args as Parameters<Channels[K]>)));
}

handle('status:get', status);
handle('proxy:setRecording', async (on) => {
  proxy.recording = on;
  return status();
});
handle('proxy:updateSettings', async (patch) => {
  const portChanged = patch.port !== undefined && patch.port !== proxy.port;
  proxy.updateSettings(patch);
  store.state.settings = proxy.getSettings();
  store.save();
  if (portChanged) {
    const wasSystem = systemProxyOn;
    await startProxy();
    if (wasSystem) await setMacSystemProxy(true, proxy.port);
  }
  return status();
});
handle('rules:get', () => store.state.rules);
handle('rules:save', (rules) => {
  store.state.rules = rules;
  store.save();
  proxy.setRules(rules);
  // Release anything paused by a breakpoint rule that is now gone or disabled.
  const live = new Set(rules.filter((r) => r.enabled && r.action.type === 'breakpoint').map((r) => r.id));
  for (const bp of proxy.listBreakpoints()) if (!live.has(bp.ruleId)) proxy.resolveBreakpoint(bp.id, { action: 'continue' });
  return rules;
});
handle('devices:list', async () => ({ ios: await listIosSimulators(), android: await listAndroidDevices() }));
handle('devices:ios:setup', (udid) => setupIosSimulator(udid, caPath, proxy.port));
handle('devices:android:setup', (serial) => setupAndroid(serial, caPath, proxy.port));
handle('devices:android:teardown', (serial) => teardownAndroid(serial, proxy.port));
handle('systemProxy:set', async (on) => {
  const r = await setMacSystemProxy(on, proxy.port);
  if (r.ok) systemProxyOn = on;
  return r;
});
handle('ca:trustMac', () => trustCaOnMac(caPath));
handle('ca:reveal', () => shell.showItemInFolder(caPath));
handle('file:save', async (defaultName, content) => {
  const r = await dialog.showSaveDialog(win!, { defaultPath: defaultName });
  if (r.canceled || !r.filePath) return false;
  fs.writeFileSync(r.filePath, content);
  return true;
});
handle('file:open', async () => {
  const r = await dialog.showOpenDialog(win!, { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  return fs.readFileSync(r.filePaths[0], 'utf8');
});
handle('clipboard:write', (text) => clipboard.writeText(text));
function applyTheme(mode: ThemeMode) {
  // Drives prefers-color-scheme in the renderer and the native title bar / menus.
  nativeTheme.themeSource = mode;
  win?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#15171c' : '#ffffff');
}
applyTheme(store.state.theme);
handle('theme:get', () => store.state.theme);
handle('theme:set', (mode) => {
  store.state.theme = mode;
  store.save();
  applyTheme(mode);
  buildMenu();
  return mode;
});
handle('access:list', () => proxy.listAccessRequests());
handle('access:resolve', async (ip, allow) => {
  proxy.resolveAccess(ip, allow, true);
  return status();
});
handle('breakpoints:list', () => proxy.listBreakpoints());
handle('breakpoints:resolve', (id, decision) => proxy.resolveBreakpoint(id, decision));
handle('breakpoints:continueAll', () => proxy.resolveAllBreakpoints());

function sendMenu(action: string) {
  win?.webContents.send('menu', action);
}

function buildMenu() {
  const template: Electron.MenuItemConstructorOptions[] = [
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        { label: 'Export Session as HAR…', accelerator: 'CmdOrCtrl+Shift+E', click: () => sendMenu('export-har') },
        { label: 'Export Rules…', click: () => sendMenu('export-rules') },
        { label: 'Import Rules…', click: () => sendMenu('import-rules') },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'Proxy',
      submenu: [
        { label: 'Start/Stop Recording', accelerator: 'CmdOrCtrl+R', click: () => sendMenu('toggle-recording') },
        { label: 'Clear Session', accelerator: 'CmdOrCtrl+K', click: () => sendMenu('clear') },
        { label: 'Focus Filter', accelerator: 'CmdOrCtrl+F', click: () => sendMenu('focus-filter') },
        { label: 'New Rule', accelerator: 'CmdOrCtrl+N', click: () => sendMenu('new-rule') },
        { type: 'separator' },
        { label: 'Devices & Certificates…', accelerator: 'CmdOrCtrl+D', click: () => sendMenu('devices') },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Appearance',
          submenu: (['system', 'light', 'dark'] as ThemeMode[]).map((mode) => ({
            label: mode === 'system' ? 'Match macOS' : mode === 'light' ? 'Light' : 'Dark',
            type: 'radio' as const,
            checked: store.state.theme === mode,
            click: () => {
              store.state.theme = mode;
              store.save();
              applyTheme(mode);
              sendMenu(`theme:${mode}`);
            },
          })),
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1000,
    minHeight: 600,
    title: 'Sieve',
    titleBarStyle: 'hiddenInset',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#15171c' : '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  const dev = process.env.SIEVE_DEV_SERVER;
  if (dev) win.loadURL(dev);
  else win.loadFile(path.join(__dirname, '../../renderer/index.html'));
  win.on('closed', () => (win = null));
}

app.whenReady().then(async () => {
  buildMenu();
  await startProxy();
  if (store.state.systemProxyOnStart) await setMacSystemProxy(true, proxy.port);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

let quitting = false;
app.on('before-quit', async (e) => {
  if (quitting) return;
  // Never leave the Mac pointing at a dead proxy.
  if (systemProxyOn) {
    e.preventDefault();
    quitting = true;
    await setMacSystemProxy(false, proxy.port).catch(() => undefined);
    await proxy.stop();
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
