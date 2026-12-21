export type Headers = Record<string, string | string[]>;

export type GraphQLOperationType = 'query' | 'mutation' | 'subscription';

export interface GraphQLOperation {
  operationName: string | null;
  operationType: GraphQLOperationType | null;
  query: string | null;
  variables: unknown;
  /** Index inside a batched request (array body). 0 for single operations. */
  index: number;
  persisted: boolean;
}

export type FlowState = 'pending' | 'paused' | 'complete' | 'error' | 'tunnel';

export interface Flow {
  id: number;
  startedAt: number;
  duration: number | null;
  state: FlowState;
  method: string;
  url: string;
  scheme: 'http' | 'https' | 'ws' | 'wss';
  host: string;
  port: number;
  path: string;
  requestHeaders: Headers;
  requestBody: string | null;
  requestBodyEncoding: 'utf8' | 'base64';
  requestSize: number;
  status: number | null;
  statusText: string | null;
  responseHeaders: Headers;
  responseBody: string | null;
  responseBodyEncoding: 'utf8' | 'base64';
  responseSize: number;
  contentType: string | null;
  graphql: GraphQLOperation[] | null;
  /** Ids of rules that changed this flow. */
  appliedRules: string[];
  mocked: boolean;
  error: string | null;
  /** Set when the upstream server's TLS certificate failed verification. */
  certError: { code: string; host: string } | null;
  clientAddress: string | null;
}

export type UrlMatchType = 'contains' | 'exact' | 'wildcard' | 'regex';

export interface RuleMatch {
  /** Empty or undefined means any method. */
  methods?: string[];
  url?: string;
  urlMatchType?: UrlMatchType;
  /** Match on GraphQL operations. When set, only GraphQL requests can match. */
  graphql?: {
    operationName?: string;
    operationNameMatch?: 'exact' | 'regex';
    operationType?: GraphQLOperationType | 'any';
  };
  /** Optional substring or /regex/ that must appear in the request body. */
  requestBody?: string;
}

export interface HeaderEdit {
  name: string;
  value: string;
}

export type BodyEdit =
  | { mode: 'none' }
  | { mode: 'replace'; body: string }
  | { mode: 'jsonMerge'; patch: string }
  | { mode: 'regexReplace'; find: string; replace: string; flags?: string };

export type RuleAction =
  | {
      type: 'mock';
      status: number;
      headers: HeaderEdit[];
      body: string;
    }
  | {
      type: 'modifyResponse';
      status?: number;
      setHeaders: HeaderEdit[];
      removeHeaders: string[];
      body: BodyEdit;
    }
  | {
      type: 'modifyRequest';
      /** Regex replace on the full URL: `find` -> `replace` ($1 etc supported). */
      urlRewrite?: { find: string; replace: string };
      /** Query parameters to set (added or replaced) and remove. */
      setQuery?: HeaderEdit[];
      removeQuery?: string[];
      setHeaders: HeaderEdit[];
      removeHeaders: string[];
      body: BodyEdit;
      /** JSON merge patch applied to GraphQL `variables` of matched operations. */
      graphqlVariables?: string;
    }
  | { type: 'block'; mode: 'reset' | 'status'; status?: number }
  | {
      type: 'breakpoint';
      /** Pause before the request is sent upstream. */
      request: boolean;
      /** Pause before the response is returned to the app. */
      response: boolean;
    };

export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  match: RuleMatch;
  action: RuleAction;
  /** Extra latency in ms before the response is sent. */
  delayMs?: number;
}

export interface PausedRequest {
  method: string;
  url: string;
  headers: Headers;
  /** UTF-8 text, or null when the body is binary (binary bodies can't be edited). */
  body: string | null;
}

export interface PausedResponse {
  status: number;
  headers: Headers;
  body: string | null;
}

export interface Breakpoint {
  id: string;
  flowId: number;
  phase: 'request' | 'response';
  ruleId: string;
  ruleName: string;
  pausedAt: number;
  request: PausedRequest;
  response?: PausedResponse;
}

export type BreakpointDecision =
  | { action: 'continue'; request?: PausedRequest; response?: PausedResponse }
  | { action: 'abort' };

export interface ThrottleSettings {
  /** Preset name, 'custom', or 'off'. */
  profile: string;
  /** Download bandwidth in kbit/s (0 = unlimited). */
  downKbps: number;
  /** Upload bandwidth in kbit/s (0 = unlimited). */
  upKbps: number;
  /** Extra round-trip latency per request. */
  latencyMs: number;
  /** Random extra latency, 0..jitterMs. */
  jitterMs: number;
  /** Percentage of requests that fail with a dropped connection. */
  lossPct: number;
  /** Only throttle these hosts (wildcards). Empty = all hosts. */
  hosts: string[];
}

export const THROTTLE_PROFILES: Record<string, Omit<ThrottleSettings, 'profile' | 'hosts'> & { label: string }> = {
  off: { label: 'No throttling', downKbps: 0, upKbps: 0, latencyMs: 0, jitterMs: 0, lossPct: 0 },
  lte: { label: '4G / LTE', downKbps: 12000, upKbps: 5000, latencyMs: 50, jitterMs: 20, lossPct: 0 },
  '3g': { label: '3G', downKbps: 1600, upKbps: 750, latencyMs: 300, jitterMs: 50, lossPct: 0 },
  slow3g: { label: 'Slow 3G', downKbps: 400, upKbps: 400, latencyMs: 2000, jitterMs: 200, lossPct: 0 },
  edge: { label: 'EDGE / 2G', downKbps: 240, upKbps: 200, latencyMs: 840, jitterMs: 150, lossPct: 0 },
  flaky: { label: 'Flaky (3G, 15% drops, jitter)', downKbps: 1600, upKbps: 750, latencyMs: 300, jitterMs: 1500, lossPct: 15 },
  offline: { label: 'Offline (all requests fail)', downKbps: 0, upKbps: 0, latencyMs: 0, jitterMs: 0, lossPct: 100 },
};

export interface ProxySettings {
  port: number;
  /** Decrypt HTTPS. When false, CONNECT tunnels are passed through untouched. */
  sslProxying: boolean;
  /** Hosts to decrypt (wildcards). Empty = all hosts. */
  sslInclude: string[];
  /** Hosts never decrypted (e.g. pinned apps). Wins over include. */
  sslExclude: string[];
  /** Verify upstream TLS certificates. */
  verifyUpstream: boolean;
  /** Hosts (wildcards) whose certificates are not checked, e.g. self-signed staging servers. */
  insecureHosts: string[];
  /** Max body size kept in memory for display (bytes). */
  maxBodyCapture: number;
  throttle: ThrottleSettings;
  /** Remote (non-localhost) client IPs allowed to use the proxy. */
  accessAllow: string[];
  /** Remote client IPs that are refused without asking. */
  accessDeny: string[];
}

export interface AccessRequest {
  ip: string;
  firstSeen: number;
  /** Connections waiting on the decision. */
  waiting: number;
}

export const DEFAULT_SETTINGS: ProxySettings = {
  port: 9090,
  sslProxying: true,
  sslInclude: [],
  sslExclude: ['*.apple.com', '*.icloud.com', '*.mzstatic.com'],
  verifyUpstream: true,
  insecureHosts: [],
  maxBodyCapture: 5 * 1024 * 1024,
  throttle: { profile: 'off', downKbps: 0, upKbps: 0, latencyMs: 0, jitterMs: 0, lossPct: 0, hosts: [] },
  accessAllow: [],
  accessDeny: [],
};
