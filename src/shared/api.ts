import type { AccessRequest, Breakpoint, BreakpointDecision, Flow, ProxySettings, Rule } from '../core/types';
import type { AndroidDevice, IosSimulator, StepResult } from './device-types';

export interface ProxyStatus {
  running: boolean;
  port: number;
  recording: boolean;
  settings: ProxySettings;
  caPath: string;
  caFingerprint: string;
  addresses: string[];
  systemProxy: boolean;
  error: string | null;
  platform: string;
}

export interface Channels {
  'status:get': () => ProxyStatus;
  'proxy:setRecording': (on: boolean) => ProxyStatus;
  'proxy:updateSettings': (patch: Partial<ProxySettings>) => ProxyStatus;
  'rules:get': () => Rule[];
  'rules:save': (rules: Rule[]) => Rule[];
  'devices:list': () => { ios: IosSimulator[]; android: AndroidDevice[] };
  'devices:ios:setup': (udid: string) => StepResult;
  'devices:android:setup': (serial: string) => StepResult;
  'devices:android:teardown': (serial: string) => StepResult;
  'systemProxy:set': (on: boolean) => StepResult;
  'ca:trustMac': () => StepResult;
  'ca:reveal': () => void;
  'file:save': (defaultName: string, content: string) => boolean;
  'file:open': () => string | null;
  'clipboard:write': (text: string) => void;
  'breakpoints:list': () => Breakpoint[];
  'breakpoints:resolve': (id: string, decision: BreakpointDecision) => boolean;
  'breakpoints:continueAll': () => void;
  'access:list': () => AccessRequest[];
  'access:resolve': (ip: string, allow: boolean) => ProxyStatus;
  'theme:get': () => ThemeMode;
  'theme:set': (mode: ThemeMode) => ThemeMode;
}

export type ThemeMode = 'system' | 'light' | 'dark';

export type ChannelName = keyof Channels;

export interface SieveApi {
  invoke<K extends ChannelName>(channel: K, ...args: Parameters<Channels[K]>): Promise<ReturnType<Channels[K]>>;
  onFlows(cb: (flows: Flow[]) => void): () => void;
  onMenu(cb: (action: string) => void): () => void;
  onBreakpoints(cb: (list: Breakpoint[]) => void): () => void;
  onAccess(cb: (list: AccessRequest[]) => void): () => void;
}
