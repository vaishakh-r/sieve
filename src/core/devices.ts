import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { subjectHashOld } from './ca';
import type { AndroidDevice, IosSimulator, StepResult } from '../shared/device-types';
export type { AndroidDevice, IosSimulator, StepResult };

function run(cmd: string, args: string[], timeout = 20000): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === 'number' ? Number((err as NodeJS.ErrnoException).code) : 1) : 0;
      resolve({ stdout: String(stdout), stderr: String(stderr) || (err && !stderr ? err.message : ''), code });
    });
  });
}

// ---------------- macOS system proxy ----------------

export async function listNetworkServices(): Promise<string[]> {
  const r = await run('networksetup', ['-listallnetworkservices']);
  if (r.code !== 0) return [];
  return r.stdout
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('*'));
}

async function activeServices(): Promise<string[]> {
  const all = await listNetworkServices();
  const active: string[] = [];
  for (const svc of all) {
    const info = await run('networksetup', ['-getinfo', svc]);
    if (/IP address: \d/.test(info.stdout)) active.push(svc);
  }
  return active.length ? active : all;
}

async function networksetupBatch(commands: string[][]): Promise<StepResult> {
  const steps: StepResult['steps'] = [];
  let needsAdmin = false;
  for (const args of commands) {
    const r = await run('networksetup', args);
    const failed = r.code !== 0 || /requires admin|not authorized|Error/i.test(r.stdout + r.stderr);
    if (failed) {
      needsAdmin = true;
      break;
    }
    steps.push({ label: `networksetup ${args.join(' ')}`, ok: true });
  }
  if (!needsAdmin) return { ok: true, steps };
  // Retry everything with an admin prompt.
  const shell = commands.map((a) => ['/usr/sbin/networksetup', ...a].map(shQuote).join(' ')).join(' && ');
  const r = await run('osascript', ['-e', `do shell script ${appleScriptString(shell)} with administrator privileges`], 120000);
  return {
    ok: r.code === 0,
    steps: [{ label: 'Change macOS proxy settings (admin)', ok: r.code === 0, detail: r.code ? r.stderr.trim() : undefined }],
  };
}

export async function setMacSystemProxy(enabled: boolean, port: number): Promise<StepResult> {
  if (process.platform !== 'darwin') return { ok: false, steps: [{ label: 'macOS only', ok: false }] };
  const services = await activeServices();
  const cmds: string[][] = [];
  for (const svc of services) {
    if (enabled) {
      cmds.push(['-setwebproxy', svc, '127.0.0.1', String(port)]);
      cmds.push(['-setsecurewebproxy', svc, '127.0.0.1', String(port)]);
      cmds.push(['-setproxybypassdomains', svc, 'localhost', '127.0.0.1', '*.local', '169.254/16']);
    } else {
      cmds.push(['-setwebproxystate', svc, 'off']);
      cmds.push(['-setsecurewebproxystate', svc, 'off']);
    }
  }
  return networksetupBatch(cmds);
}

export async function getMacSystemProxy(port: number): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  const r = await run('scutil', ['--proxy']);
  return new RegExp(`HTTPSEnable : 1[\\s\\S]*HTTPSPort : ${port}\\b`).test(r.stdout) || new RegExp(`HTTPSPort : ${port}\\b[\\s\\S]*HTTPSEnable : 1`).test(r.stdout);
}

/** Add the CA to the login keychain as a trusted root (macOS shows a password prompt). */
export async function trustCaOnMac(certPath: string): Promise<StepResult> {
  const keychain = path.join(os.homedir(), 'Library/Keychains/login.keychain-db');
  const r = await run('security', ['add-trusted-cert', '-r', 'trustRoot', '-k', keychain, certPath], 120000);
  return { ok: r.code === 0, steps: [{ label: 'Trust Sieve CA in login keychain', ok: r.code === 0, detail: r.stderr.trim() || undefined }] };
}

// ---------------- iOS Simulator ----------------

export async function listIosSimulators(): Promise<IosSimulator[]> {
  if (process.platform !== 'darwin') return [];
  const r = await run('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']);
  if (r.code !== 0) return [];
  try {
    const json = JSON.parse(r.stdout) as { devices: Record<string, { udid: string; name: string; state: string }[]> };
    const out: IosSimulator[] = [];
    for (const [runtime, list] of Object.entries(json.devices)) {
      for (const d of list) {
        if (d.state !== 'Booted') continue;
        out.push({ udid: d.udid, name: d.name, state: d.state, runtime: runtime.replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, '').replace(/-/g, ' ') });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * iOS simulators share the Mac's network stack, so they follow the macOS system proxy.
 * Setup = install the root CA into the simulator's trust store + turn on the system proxy.
 */
export async function setupIosSimulator(udid: string, certPath: string, port: number, enableSystemProxy = true): Promise<StepResult> {
  const steps: StepResult['steps'] = [];
  const r = await run('xcrun', ['simctl', 'keychain', udid, 'add-root-cert', certPath]);
  steps.push({ label: 'Install and trust Sieve CA in simulator', ok: r.code === 0, detail: r.code ? r.stderr.trim() : undefined });
  if (enableSystemProxy) {
    const p = await setMacSystemProxy(true, port);
    steps.push({ label: 'Route simulator traffic through Sieve (macOS proxy)', ok: p.ok, detail: p.steps.find((s) => !s.ok)?.detail });
  }
  return { ok: steps.every((s) => s.ok), steps };
}

// ---------------- Android emulator / device ----------------

export function findAdb(): string {
  const candidates = [
    process.env.ANDROID_HOME && path.join(process.env.ANDROID_HOME, 'platform-tools/adb'),
    process.env.ANDROID_SDK_ROOT && path.join(process.env.ANDROID_SDK_ROOT, 'platform-tools/adb'),
    path.join(os.homedir(), 'Library/Android/sdk/platform-tools/adb'),
    '/opt/homebrew/bin/adb',
    '/usr/local/bin/adb',
  ].filter(Boolean) as string[];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return 'adb';
}

export async function listAndroidDevices(): Promise<AndroidDevice[]> {
  const r = await run(findAdb(), ['devices', '-l']);
  if (r.code !== 0) return [];
  return r.stdout
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [serial, state, ...rest] = line.split(/\s+/);
      const model = rest.find((x) => x.startsWith('model:'))?.slice(6).replace(/_/g, ' ') ?? serial;
      return { serial, state, model, emulator: serial.startsWith('emulator-') };
    });
}

/**
 * Re-mount the system CA store as tmpfs with our cert added. On Android 14+ the store lives in the
 * Conscrypt APEX, which is mounted per process namespace, so it is bind-mounted into zygote and every app.
 * The changes last until the emulator reboots.
 */
export function androidInjectScript(hash: string): string {
  return `
set -e
CERT=/data/local/tmp/${hash}.0
SYS=/system/etc/security/cacerts
TMP=/data/local/tmp/sieve-cacerts
if ! mount | grep -q " $SYS type tmpfs"; then
  rm -rf $TMP; mkdir -p $TMP
  cp $SYS/* $TMP/
  if [ -d /apex/com.android.conscrypt/cacerts ]; then cp /apex/com.android.conscrypt/cacerts/* $TMP/; fi
  mount -t tmpfs tmpfs $SYS
  cp $TMP/* $SYS/
  rm -rf $TMP
fi
cp $CERT $SYS/${hash}.0
chown root:root $SYS/*
chmod 644 $SYS/*
chcon u:object_r:system_file:s0 $SYS/* 2>/dev/null || true
if [ -d /apex/com.android.conscrypt/cacerts ]; then
  ZYGOTES="$(pidof zygote || true) $(pidof zygote64 || true)"
  for Z in $ZYGOTES; do
    [ -n "$Z" ] && nsenter --mount=/proc/$Z/ns/mnt -- /bin/mount --bind $SYS /apex/com.android.conscrypt/cacerts || true
  done
  for Z in $ZYGOTES; do
    for P in $(ps -o PID -P $Z | grep -v PID); do
      nsenter --mount=/proc/$P/ns/mnt -- /bin/mount --bind $SYS /apex/com.android.conscrypt/cacerts 2>/dev/null || true
    done
  done
fi
echo SIEVE_OK
`;
}

export async function setupAndroid(serial: string, certPath: string, port: number): Promise<StepResult> {
  const adb = findAdb();
  const a = (...args: string[]) => run(adb, ['-s', serial, ...args], 60000);
  const steps: StepResult['steps'] = [];

  // 1. Route traffic: adb reverse maps device localhost:PORT -> Mac localhost:PORT (works for emulators and USB devices).
  const rev = await a('reverse', `tcp:${port}`, `tcp:${port}`);
  steps.push({ label: `adb reverse tcp:${port}`, ok: rev.code === 0, detail: rev.code ? rev.stderr.trim() : undefined });
  const prox = await a('shell', 'settings', 'put', 'global', 'http_proxy', `127.0.0.1:${port}`);
  steps.push({ label: 'Set device HTTP proxy', ok: prox.code === 0, detail: prox.code ? prox.stderr.trim() : undefined });

  // 2. Certificate: as a system CA if we can get root (emulator images without Play Store), else user CA.
  const certPem = fs.readFileSync(certPath, 'utf8');
  const hash = subjectHashOld(certPem);
  const tmpFile = path.join(os.tmpdir(), `${hash}.0`);
  fs.writeFileSync(tmpFile, certPem);

  let rooted = (await a('shell', 'id', '-u')).stdout.trim() === '0';
  if (!rooted) {
    await a('root');
    await a('wait-for-device');
    rooted = (await a('shell', 'id', '-u')).stdout.trim() === '0';
  }
  let manual: string | undefined;
  if (rooted) {
    await a('push', tmpFile, `/data/local/tmp/${hash}.0`);
    const inj = await a('shell', androidInjectScript(hash));
    const ok = inj.stdout.includes('SIEVE_OK');
    steps.push({ label: 'Install Sieve CA as a system certificate', ok, detail: ok ? undefined : (inj.stderr || inj.stdout).trim().slice(-400) });
    if (!ok) rooted = false;
  }
  if (!rooted) {
    const push = await a('push', tmpFile, '/sdcard/Download/sieve-ca.crt');
    steps.push({ label: 'Copy Sieve CA to Downloads (manual install needed)', ok: push.code === 0, detail: push.code ? push.stderr.trim() : undefined });
    await a('shell', 'am', 'start', '-a', 'android.settings.SECURITY_SETTINGS');
    manual =
      'This device does not allow root (Google Play images). On the device open Settings › Security › Encryption & credentials › Install a certificate › CA certificate and pick Downloads/sieve-ca.crt. ' +
      'Apps only trust user CAs when their network_security_config allows it: add <certificates src="user" /> to debug builds (see README).';
  }
  return { ok: steps.every((s) => s.ok) && !manual, steps, manual };
}

export async function teardownAndroid(serial: string, port: number): Promise<StepResult> {
  const adb = findAdb();
  const r1 = await run(adb, ['-s', serial, 'shell', 'settings', 'put', 'global', 'http_proxy', ':0']);
  const r2 = await run(adb, ['-s', serial, 'reverse', '--remove', `tcp:${port}`]);
  return {
    ok: r1.code === 0,
    steps: [
      { label: 'Clear device HTTP proxy', ok: r1.code === 0 },
      { label: 'Remove adb reverse', ok: r2.code === 0 },
    ],
  };
}

// ---------------- helpers ----------------

export function localIPv4Addresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function appleScriptString(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
