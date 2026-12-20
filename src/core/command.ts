/**
 * Turns short plain-English instructions into rules, entirely offline (no LLM).
 *
 *   change status of this call to 500
 *   set response header "Cache-Control" to "no-store"
 *   set query param page to 2 and limit to 50 for /api/products
 *   set field data.user.isPremium to true for operation GetUserProfile
 *   delay /api/search by 3s
 *   block *analytics*
 *
 * A command is split into clauses ("and", ";" or new lines before a verb). Each clause is
 * matched against a list of intent patterns; the target (which requests) comes from the text
 * ("for /api/users", "on mutation UpdateCart", "matching /regex/") or, failing that, from the
 * request selected in Traffic.
 */
import type { Flow, HeaderEdit, Rule, RuleAction, RuleMatch } from './types';
import { escapeRegex, STATUS_TEXT } from './util';
import { newRuleId, regexForUrl } from './rules';

export interface CommandResult {
  rules: Rule[];
  /** Human readable summary of what was understood. */
  understood: string[];
  errors: string[];
}

type Side = 'request' | 'response';

interface Draft {
  breakpoint?: { request: boolean; response: boolean };
  mock?: { status: number; body?: string; headers: HeaderEdit[] };
  block?: { mode: 'reset' | 'status'; status?: number };
  status?: number;
  resSetHeaders: HeaderEdit[];
  resRemoveHeaders: string[];
  reqSetHeaders: HeaderEdit[];
  reqRemoveHeaders: string[];
  setQuery: HeaderEdit[];
  removeQuery: string[];
  resPatch: Record<string, unknown> | null;
  reqPatch: Record<string, unknown> | null;
  varsPatch: Record<string, unknown> | null;
  resReplace: { find: string; replace: string }[];
  resBody?: string;
  urlRewrite?: { find: string; replace: string };
  delayMs?: number;
}

const VERB = '(?:pause|intercept|breakpoint|set|change|modify|update|make|add|remove|delete|drop|strip|return|respond|reply|mock|fake|stub|fail|delay|slow|throttle|block|replace|redirect|rewrite|point|send|force|override|put)';

const STATUS_WORDS: [RegExp, number][] = [
  [/\bnot found\b/, 404],
  [/\bunauthori[sz]ed\b|\bunauthenticated\b/, 401],
  [/\bforbidden\b/, 403],
  [/\bbad request\b/, 400],
  [/\bconflict\b/, 409],
  [/\btoo many requests\b|\brate[- ]?limit(?:ed)?\b/, 429],
  [/\bunprocessable\b|\bvalidation error\b/, 422],
  [/\bbad gateway\b/, 502],
  [/\bservice unavailable\b|\bunavailable\b|\bmaintenance\b/, 503],
  [/\bgateway timeout\b|\btime ?out\b|\btimed out\b/, 504],
  [/\binternal server error\b|\bserver error\b|\bcrash\b/, 500],
  [/\bno content\b|\bempty response\b/, 204],
  [/\bsuccess\b|\bok\b/, 200],
];

function unquote(s: string): string {
  const t = s.trim().replace(/[.,;]+$/, '');
  const m = /^(["'`])([\s\S]*)\1$/.exec(t);
  return m ? m[2] : t;
}

/** Parse a scalar the user typed: JSON literals stay typed, everything else is a string. */
function parseValue(raw: string): unknown {
  const t = raw.trim().replace(/[.,;]+$/, '');
  if (/^(["'`]).*\1$/s.test(t)) return t.slice(1, -1);
  if (/^(true|false|null)$/i.test(t)) return JSON.parse(t.toLowerCase());
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (/^[[{]/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      /* fall through */
    }
  }
  if (/^(empty|blank)( string)?$/i.test(t)) return '';
  if (/^empty (list|array)$/i.test(t)) return [];
  return t;
}

/** "data.user.isPremium" + true -> { data: { user: { isPremium: true } } }. Numeric segments are object keys. */
function pathToPatch(path: string, value: unknown): Record<string, unknown> {
  const parts = path.split('.').filter(Boolean);
  const root: Record<string, unknown> = {};
  let cur = root;
  parts.forEach((p, i) => {
    if (i === parts.length - 1) cur[p] = value;
    else {
      const next: Record<string, unknown> = {};
      cur[p] = next;
      cur = next;
    }
  });
  return root;
}

function deepMerge(a: Record<string, unknown> | null, b: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(a ?? {}) };
  for (const [k, v] of Object.entries(b)) {
    const prev = out[k];
    out[k] =
      v && typeof v === 'object' && !Array.isArray(v) && prev && typeof prev === 'object' && !Array.isArray(prev)
        ? deepMerge(prev as Record<string, unknown>, v as Record<string, unknown>)
        : v;
  }
  return out;
}

/** Parse "a=1&b=2", "a=1, b=2", "a to 1 and b to 2", "a: 1". */
function parsePairs(text: string): HeaderEdit[] {
  const t = text.trim().replace(/^[?&]/, '');
  const out: HeaderEdit[] = [];
  if (/[=:]/.test(t) && !/\bto\b/i.test(t)) {
    for (const part of t.split(/\s*(?:&|,|\band\b)\s*/i)) {
      const m = /^["']?([^=:"'\s]+)["']?\s*[=:]\s*(.*)$/.exec(part.trim());
      if (m) out.push({ name: m[1], value: unquote(m[2]) });
    }
    return out;
  }
  for (const part of t.split(/\s*(?:,|\band\b)\s*/i)) {
    const m = /^["']?([^"'\s]+)["']?\s+(?:to|as|=|with|into|equal to|equals)\s+(.+)$/i.exec(part.trim());
    if (m) out.push({ name: m[1], value: unquote(m[2]) });
  }
  return out;
}

function durationMs(text: string): number | null {
  const m = /(\d+(?:\.\d+)?)\s*(ms|millis(?:econds?)?|s|secs?|seconds?|m|mins?|minutes?)?\b/i.exec(text);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = (m[2] ?? (n >= 100 ? 'ms' : 's')).toLowerCase();
  if (unit.startsWith('ms') || unit.startsWith('milli')) return Math.round(n);
  if (unit.startsWith('m') && !unit.startsWith('ms')) return Math.round(n * 60_000);
  return Math.round(n * 1000);
}

// ---------------- target extraction ----------------

interface Target {
  match: RuleMatch;
  label: string;
  fromSelection: boolean;
}

const METHOD_RE = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/;

/** Pulls "for /api/x", "on mutation Foo", "matching /re/" etc. out of the text. Returns remaining text. */
export function extractTarget(input: string): { target: Omit<Target, 'fromSelection'> | null; rest: string } {
  let text = ` ${input} `;
  const match: RuleMatch = {};
  const labels: string[] = [];

  // Explicit regex: "matching /re/", "regex /re/", "urls like /re/"
  const re = /\s(?:matching|regex|regexp|pattern|urls? matching|urls? like)\s+\/(.+?)\/([gimsuy]*)(?=\s)/i.exec(text);
  if (re) {
    match.url = re[1];
    match.urlMatchType = 'regex';
    labels.push(`URL matches /${re[1]}/`);
    text = text.replace(re[0], ' ');
  }

  // GraphQL: "operation GetUser", "mutation UpdateCart", "gql GetUser", "query named Foo"
  const gql = /\s(?:for|on|of|to|in)?\s*(?:the\s+)?(?:graphql\s+|gql\s+)?(operation|op|query|mutation|subscription|gql|graphql)(?:\s+(?:named|called))?\s+["'`]?([A-Za-z_][\w]*)["'`]?(?=[\s,.;]|$)/i.exec(text);
  if (gql && !/^(param|params|parameter|parameters|string|value|values)$/i.test(gql[2]) && !(gql[1].toLowerCase() === 'query' && /^(param|string)/i.test(gql[2]))) {
    const kind = gql[1].toLowerCase();
    const type = kind === 'query' || kind === 'mutation' || kind === 'subscription' ? kind : 'any';
    match.graphql = { operationName: gql[2], operationNameMatch: 'exact', operationType: type as 'any' };
    labels.push(`GraphQL ${type === 'any' ? 'operation' : type} ${gql[2]}`);
    text = text.replace(gql[0], ' ');
  }

  // URL / path / host / wildcard after a preposition, or a bare http URL anywhere.
  if (!match.url) {
    const TARGET = /["'`]?((?:https?:\/\/|\/|\*)[^\s"'`]*|[\w*-]+(?:\.[\w*-]+)+(?:\/[^\s"'`]*)?)["'`]?(?=[\s,;]|$)/.source;
    const afterVerb = new RegExp(String.raw`^(\s(?:delay|block|mock|stub|fake|drop|slow down|slow|throttle|fail|kill|reject|cancel|pause|intercept|breakpoint|break on|add (?:a )?breakpoint (?:on|for|to))\s+(?:all\s+)?(?:(?:calls?|requests?)\s+to\s+)?)` + TARGET, 'i').exec(text);
    if (afterVerb) {
      let value = afterVerb[2].replace(/[.,;]+$/, '');
      const wildcard = value.includes('*');
      if (!wildcard && /^https?:\/\//i.test(value)) value = value.split('?')[0];
      match.url = value;
      match.urlMatchType = wildcard ? 'wildcard' : 'contains';
      labels.push(`URL ${wildcard ? 'like' : 'contains'} ${value}`);
      text = afterVerb[1] + text.slice(afterVerb[0].length);
    }
  }
  if (!match.url) {
    const url =
      /\s(?:for|on|of|to|in|from|at|calls? to|requests? to|endpoint|url|path|api)\s+(?:the\s+)?(?:url\s+|path\s+|endpoint\s+)?["'`]?((?:https?:\/\/|\/|\*)[^\s"'`]*|[\w*-]+(?:\.[\w*-]+)+(?:\/[^\s"'`]*)?)["'`]?(?=[\s,;]|$)/i.exec(text) ??
      /\s["'`]?(https?:\/\/[^\s"'`]+)["'`]?(?=[\s,;]|$)/i.exec(text);
    if (url) {
      let value = url[1].replace(/[.,;]+$/, '');
      const wildcard = value.includes('*');
      if (!wildcard && /^https?:\/\//i.test(value)) value = value.split('?')[0];
      match.url = value;
      match.urlMatchType = wildcard ? 'wildcard' : 'contains';
      labels.push(`URL ${wildcard ? 'like' : 'contains'} ${value}`);
      text = text.replace(url[0], ' ');
    }
  }

  const method = METHOD_RE.exec(text);
  if (method && (match.url || match.graphql || /\b(requests?|calls?)\b/i.test(text))) {
    match.methods = [method[1]];
    labels.unshift(method[1]);
    text = text.replace(method[0], ' ');
  }

  const has = !!(match.url || match.graphql);
  return { target: has ? { match, label: labels.join(' · ') } : null, rest: text.replace(/\s+/g, ' ').trim() };
}

function targetFromFlow(flow: Flow): Omit<Target, 'fromSelection'> {
  const op = flow.graphql?.length === 1 ? flow.graphql[0] : null;
  if (op?.operationName) {
    return {
      match: {
        url: flow.url.split('?')[0],
        urlMatchType: 'contains',
        graphql: { operationName: op.operationName, operationNameMatch: 'exact', operationType: op.operationType ?? 'any' },
      },
      label: `GraphQL ${op.operationType ?? 'operation'} ${op.operationName}`,
    };
  }
  return {
    match: { methods: [flow.method], url: regexForUrl(flow.url), urlMatchType: 'regex' },
    label: `${flow.method} ${flow.url.split('?')[0]}`,
  };
}

// ---------------- clause handling ----------------

function splitClauses(text: string): string[] {
  // Split on new lines / semicolons, and on "and"/"then"/", " when followed by a verb.
  const parts = text
    .split(/\n|;|\s+(?:and then|then|also)\s+/i)
    .flatMap((p) => p.split(new RegExp(`(?:,|\\s+and)\\s+(?=${VERB}\\b)`, 'i')));
  return parts.map((p) => p.trim()).filter(Boolean);
}

function sideOf(clause: string, fallback: Side): Side {
  if (/\brequest\b|\bsending\b|\boutgoing\b|\bsent\b/i.test(clause) && !/\bresponse\b/i.test(clause)) return 'request';
  if (/\bresponse\b|\breturned\b|\bincoming\b/i.test(clause)) return 'response';
  return fallback;
}

function statusFrom(clause: string): number | null {
  const num = /\b([1-5]\d\d)\b/.exec(clause);
  if (num) return Number(num[1]);
  const lower = clause.toLowerCase();
  for (const [re, code] of STATUS_WORDS) if (re.test(lower)) return code;
  return null;
}

function handleClause(clause: string, d: Draft, understood: string[], errors: string[]): void {
  const c = clause.trim();
  const lower = c.toLowerCase();
  let m: RegExpExecArray | null;

  // Delay (can appear alongside other things)
  if (/\b(delay|slow(?: down)?|throttle|latency|wait|lag)\b/i.test(c)) {
    const ms = durationMs(c.replace(/\b[1-5]\d\d\b(?!\s*(?:ms|s\b|sec|second|m\b|min))/g, ''));
    if (ms !== null) {
      d.delayMs = ms;
      understood.push(`Delay the response by ${ms >= 1000 ? `${ms / 1000}s` : `${ms} ms`}`);
      return;
    }
  }

  // Breakpoint: "pause /api/x", "breakpoint on the response of operation Foo", "intercept requests to ..."
  if (/\b(breakpoint|break ?point|pause|intercept|break on|stop at)\b/i.test(c)) {
    const sides = c.replace(/\b(?:calls?|requests?)\s+to\b/gi, ' ');
    const req = /\brequests?\b|\bbefore (it is |it's )?sent\b/i.test(sides);
    const res = /\bresponses?\b|\breply\b/i.test(sides);
    const both = (req && res) || (!req && !res) || /\bboth\b/i.test(sides);
    d.breakpoint = { request: both || req, response: both || res };
    understood.push(`Pause the ${both ? 'request and response' : req ? 'request' : 'response'} so you can edit it`);
    return;
  }

  // Block / drop
  if (/^(block|drop|kill|cancel|reject|disconnect|abort)\b/i.test(c) || /\b(drop|reset|close) the connection\b/i.test(c)) {
    const st = statusFrom(c);
    if (st && !/\b(drop|reset|close|kill|disconnect|abort)\b/i.test(c)) {
      d.block = { mode: 'status', status: st };
      understood.push(`Block and return ${st}`);
    } else {
      d.block = { mode: 'reset' };
      understood.push('Drop the connection');
    }
    return;
  }

  // Remove header
  if ((m = /\b(?:remove|delete|drop|strip|unset)\s+(?:the\s+)?(?:(request|response)\s+)?header(?:s)?\s+(.+)$/i.exec(c))) {
    const side = m[1] ? (m[1].toLowerCase() as Side) : sideOf(c, 'response');
    const names = m[2].replace(/\bfrom\s+(the\s+)?(request|response)\b/i, '').split(/\s*(?:,|\band\b)\s*/).map(unquote).filter(Boolean);
    (side === 'request' ? d.reqRemoveHeaders : d.resRemoveHeaders).push(...names);
    understood.push(`Remove ${side} header${names.length > 1 ? 's' : ''} ${names.join(', ')}`);
    return;
  }

  // Set header: "set header X to Y", "modify header value of X to Y", "add header X: Y"
  if (/\bheaders?\b/i.test(c) && /\b(set|change|modify|update|add|override|put|replace|make|force)\b/i.test(c)) {
    const side = sideOf(c, 'response');
    const body = c
      .replace(/^.*?\bheaders?\b\s*/i, '')
      .replace(/^(?:value\s+)?(?:of|for|named|called)\s+/i, '')
      .replace(/\b(?:in|on|of)\s+(?:the\s+)?(request|response)\b/gi, '')
      .trim();
    const pairs = parsePairs(body);
    if (pairs.length) {
      (side === 'request' ? d.reqSetHeaders : d.resSetHeaders).push(...pairs);
      understood.push(`Set ${side} header ${pairs.map((p) => `${p.name}: ${p.value}`).join(', ')}`);
    } else errors.push(`Couldn't read the header in "${c}". Try: set header "X-Debug" to "1"`);
    return;
  }

  // Remove query params
  if ((m = /\b(?:remove|delete|drop|strip|unset)\s+(?:the\s+)?(?:query\s+)?(?:param(?:eter)?s?|query string)\s*(.*)$/i.exec(c))) {
    const names = m[1].split(/\s*(?:,|\band\b)\s*/).map(unquote).filter(Boolean);
    if (names.length === 0 || /^(all|everything)$/i.test(names[0])) {
      d.urlRewrite = { find: '\\?.*$', replace: '' };
      understood.push('Remove the whole query string');
    } else {
      d.removeQuery.push(...names);
      understood.push(`Remove query parameter${names.length > 1 ? 's' : ''} ${names.join(', ')}`);
    }
    return;
  }

  // Set query params
  if (/\b(query|param|params|parameter|parameters|query string)\b/i.test(c) && /\b(set|change|modify|update|add|override|put|make|force|replace)\b/i.test(c)) {
    const body = c
      .replace(/^.*?\b(?:query\s+)?(?:param(?:eter)?s?|query string|query)\b\s*/i, '')
      .replace(/^(?:value(?:s)?\s+)?(?:of|for|named|called)\s+/i, '')
      .replace(/^(?:to|as|with)\s+/i, '')
      .trim();
    const pairs = parsePairs(body);
    if (pairs.length) {
      d.setQuery.push(...pairs);
      understood.push(`Set query ${pairs.map((p) => `${p.name}=${p.value}`).join('&')}`);
    } else errors.push(`Couldn't read the query parameters in "${c}". Try: set query param page to 2, or set query to page=2&limit=50`);
    return;
  }

  // GraphQL variables
  if (/\bvariables?\b/i.test(c) && /\b(set|change|modify|update|add|override|make|force)\b/i.test(c)) {
    const body = c.replace(/^.*?\bvariables?\b\s*/i, '').replace(/^(?:of|for|named|called)\s+/i, '').trim();
    const pairs = parsePairs(body);
    if (pairs.length) {
      let patch: Record<string, unknown> = {};
      for (const p of pairs) patch = deepMerge(patch, pathToPatch(p.name, parseValue(p.value)));
      d.varsPatch = deepMerge(d.varsPatch, patch);
      understood.push(`Set GraphQL variables ${JSON.stringify(patch)}`);
    } else errors.push(`Couldn't read the variable in "${c}". Try: set variable id to 42`);
    return;
  }

  // Redirect / rewrite host
  if ((m = /\b(?:redirect|rewrite|point|send|forward|route)\b.*?\bto\s+["'`]?((?:https?:\/\/)?[\w.-]+(?::\d+)?(?:\/[^\s"'`]*)?)["'`]?\s*$/i.exec(c))) {
    let dest = m[1];
    if (!/^https?:\/\//i.test(dest)) dest = `https://${dest}`;
    d.urlRewrite = { find: '^https?://[^/]+', replace: dest.replace(/\/$/, '') };
    understood.push(`Send the request to ${dest} instead`);
    return;
  }

  // JSON field: "set field data.user.isPremium to true", "set isPremium to true in response"
  if ((m = /\b(?:set|change|modify|update|make|force|override)\s+(?:the\s+)?(?:(request|response)\s+)?(?:json\s+)?(?:field|key|property|value of|attribute)?\s*["'`]?([\w$][\w$.\[\]-]*)["'`]?\s+(?:to|as|=|into)\s+(.+?)(?:\s+in\s+(?:the\s+)?(request|response)(?:\s+body)?)?$/i.exec(c)) && !/^(status|code|header|query|param)/i.test(m[2])) {
    const side: Side = (m[1] ?? m[4])?.toLowerCase() === 'request' ? 'request' : 'response';
    const path = m[2].replace(/\[(\d+)\]/g, '.$1');
    const value = parseValue(m[3]);
    const patch = pathToPatch(path, value);
    if (side === 'request') d.reqPatch = deepMerge(d.reqPatch, patch);
    else d.resPatch = deepMerge(d.resPatch, patch);
    understood.push(`Set ${side} JSON ${path} = ${JSON.stringify(value)}`);
    return;
  }

  // Remove JSON field
  if ((m = /\b(?:remove|delete|drop|strip)\s+(?:the\s+)?(?:json\s+)?(?:field|key|property)\s+["'`]?([\w$.\[\]-]+)["'`]?/i.exec(c))) {
    const path = m[1].replace(/\[(\d+)\]/g, '.$1');
    d.resPatch = deepMerge(d.resPatch, pathToPatch(path, null));
    understood.push(`Remove response JSON field ${path}`);
    return;
  }

  // Replace text in body: replace "a" with "b"
  if ((m = /\breplace\s+(["'`])(.+?)\1\s+with\s+(["'`])(.*?)\3/i.exec(c)) || (m = /\breplace\s+()(\S+)\s+with\s+()(\S+)/i.exec(c))) {
    d.resReplace.push({ find: escapeRegex(m[2]), replace: m[4] });
    understood.push(`Replace "${m[2]}" with "${m[4]}" in the response body`);
    return;
  }

  // Mock with a body: "mock it with {...}", "return {...}"
  if ((m = /\b(?:mock|stub|fake|return|respond(?: with)?|reply(?: with)?)\b[^{[]*?([{[][\s\S]*)$/i.exec(c))) {
    const body = m[1].trim();
    try {
      JSON.parse(body);
    } catch {
      errors.push('The JSON body is not valid JSON');
      return;
    }
    const st = statusFrom(c.slice(0, c.indexOf(body))) ?? d.status ?? 200;
    d.mock = { status: st, body, headers: [{ name: 'Content-Type', value: 'application/json' }] };
    understood.push(`Mock a ${st} response with the given JSON (server not called)`);
    return;
  }

  // Empty body
  if (/\b(empty|blank|clear)\b.*\b(body|response)\b|\b(body|response)\b.*\b(empty|blank)\b/i.test(c) && !statusFrom(c.replace(/\b(no content|empty response)\b/gi, ''))) {
    d.resBody = '';
    understood.push('Return an empty response body');
    return;
  }

  // Status: "change status to 500", "return 404", "fail with server error", "make it 401"
  if (/\b(status|code|return|respond|reply|fail|error|make|mock|fake|stub|force|change|set)\b/i.test(c)) {
    const st = statusFrom(c);
    if (st !== null) {
      if (st < 100 || st > 599) {
        errors.push(`${st} is not a valid HTTP status`);
        return;
      }
      const mockIt = /\b(mock|fake|stub|without (calling|hitting)|don'?t (call|hit)|offline)\b/i.test(lower);
      if (mockIt) {
        d.mock = { status: st, headers: [{ name: 'Content-Type', value: 'application/json' }], body: d.mock?.body ?? (st >= 400 ? JSON.stringify({ error: STATUS_TEXT[st] ?? 'Error' }) : '{}') };
        understood.push(`Mock a ${st} ${STATUS_TEXT[st] ?? ''} response (server not called)`.replace('  ', ' '));
      } else {
        d.status = st;
        understood.push(`Change the response status to ${st} ${STATUS_TEXT[st] ?? ''}`.trim());
      }
      return;
    }
  }

  errors.push(`Didn't understand "${c}"`);
}

/**
 * Parse a command into rules. `selected` is the request selected in Traffic, used when the
 * command doesn't name its own target ("this call").
 */
export function parseCommand(input: string, selected: Flow | null): CommandResult {
  const understood: string[] = [];
  const errors: string[] = [];
  const text = input.trim();
  if (!text) return { rules: [], understood, errors: ['Type an instruction'] };

  // Protect JSON literals from clause splitting and target extraction.
  const literals: string[] = [];
  const protectedText = text.replace(/[{[][\s\S]*[}\]]/g, (s) => {
    literals.push(s);
    return `\u0000${literals.length - 1}\u0000`;
  });
  const restore = (s: string) => s.replace(/\u0000(\d+)\u0000/g, (_, i) => literals[Number(i)]);

  // A redirect's destination ("... to staging.example.com") must not be read as the target.
  let redirectDest: string | null = null;
  const withDest = /\b(redirect|rewrite|point|forward|route|send)\b/i.test(protectedText)
    ? protectedText.replace(/\bto\s+["'`]?((?:https?:\/\/)?[\w.-]+\.[\w-]+(?::\d+)?(?:\/[^\s"'`]*)?|localhost(?::\d+)?(?:\/[^\s"'`]*)?)["'`]?\s*$/i, (_, dest: string) => {
        redirectDest = dest;
        return 'to \u0001';
      })
    : protectedText;
  const { target: explicit, rest } = extractTarget(withDest);
  let target: Target | null = explicit ? { ...explicit, fromSelection: false } : null;
  if (!target && selected) target = { ...targetFromFlow(selected), fromSelection: true };
  if (!target) {
    return {
      rules: [],
      understood,
      errors: ['Say which requests this is for (e.g. "for /api/users", "for operation GetUser", "matching /users\\/\\d+/"), or select a request in Traffic first.'],
    };
  }

  const cleaned = rest
    .replace(/\b(?:of|for|on|to)\s+(?:this|that|the selected|selected)\s+(?:call|request|api|endpoint|one|url)\b/gi, ' ')
    .replace(/\b(?:this|that) (?:call|request|api|endpoint|url)(?:'s)?\b/gi, ' ')
    .replace(/\bplease\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const d: Draft = {
    resSetHeaders: [], resRemoveHeaders: [], reqSetHeaders: [], reqRemoveHeaders: [],
    setQuery: [], removeQuery: [], resPatch: null, reqPatch: null, varsPatch: null, resReplace: [],
  };
  for (const clause of splitClauses(cleaned)) handleClause(restore(clause).replace('\u0001', redirectDest ?? ''), d, understood, errors);
  if (understood.length === 0) return { rules: [], understood, errors: errors.length ? errors : ["Didn't find anything to change"] };

  const short = target.label.length > 48 ? `${target.label.slice(0, 45)}…` : target.label;
  const base = (name: string, action: RuleAction): Rule => ({
    id: newRuleId(),
    name: `${name} · ${short}`,
    enabled: true,
    match: structuredClone(target!.match),
    action,
    ...(d.delayMs ? { delayMs: d.delayMs } : {}),
  });
  const rules: Rule[] = [];

  const hasRequestEdits =
    d.reqSetHeaders.length || d.reqRemoveHeaders.length || d.setQuery.length || d.removeQuery.length || d.reqPatch || d.varsPatch || d.urlRewrite;
  if (hasRequestEdits) {
    if (d.varsPatch && !target.match.graphql) target.match.graphql = { operationNameMatch: 'exact', operationType: 'any' };
    rules.push(
      base('Rewrite request', {
        type: 'modifyRequest',
        ...(d.urlRewrite ? { urlRewrite: d.urlRewrite } : {}),
        ...(d.setQuery.length ? { setQuery: d.setQuery } : {}),
        ...(d.removeQuery.length ? { removeQuery: d.removeQuery } : {}),
        setHeaders: d.reqSetHeaders,
        removeHeaders: d.reqRemoveHeaders,
        body: d.reqPatch ? { mode: 'jsonMerge', patch: JSON.stringify(d.reqPatch, null, 2) } : { mode: 'none' },
        ...(d.varsPatch ? { graphqlVariables: JSON.stringify(d.varsPatch, null, 2) } : {}),
      }),
    );
    rules[0].match = structuredClone(target.match);
  }

  if (d.breakpoint) {
    rules.push(base('Breakpoint', { type: 'breakpoint', ...d.breakpoint }));
  } else if (d.block) {
    rules.push(base(d.block.mode === 'reset' ? 'Drop' : `Block ${d.block.status}`, { type: 'block', ...d.block }));
  } else if (d.mock) {
    let body = d.mock.body ?? '';
    if (d.resPatch) body = JSON.stringify(deepMerge(safeParse(body), d.resPatch), null, 2);
    const headers = [...d.mock.headers.filter((h) => !d.resSetHeaders.some((s) => s.name.toLowerCase() === h.name.toLowerCase())), ...d.resSetHeaders];
    rules.push(base(`Mock ${d.status ?? d.mock.status}`, { type: 'mock', status: d.status ?? d.mock.status, headers, body }));
  } else {
    const hasResponseEdits =
      d.status !== undefined || d.resSetHeaders.length || d.resRemoveHeaders.length || d.resPatch || d.resReplace.length || d.resBody !== undefined;
    if (hasResponseEdits || (d.delayMs && !hasRequestEdits)) {
      const name = d.status !== undefined ? `Status ${d.status}` : d.delayMs && !hasResponseEdits ? `Delay ${d.delayMs} ms` : 'Modify response';
      rules.push(
        base(name, {
          type: 'modifyResponse',
          ...(d.status !== undefined ? { status: d.status } : {}),
          setHeaders: d.resSetHeaders,
          removeHeaders: d.resRemoveHeaders,
          body:
            d.resBody !== undefined
              ? { mode: 'replace', body: d.resBody }
              : d.resPatch
                ? { mode: 'jsonMerge', patch: JSON.stringify(d.resPatch, null, 2) }
                : d.resReplace.length
                  ? { mode: 'regexReplace', find: d.resReplace.map((r) => r.find).join('|'), replace: d.resReplace[0].replace }
                  : { mode: 'none' },
        }),
      );
      if (d.resReplace.length > 1) errors.push('Only one find & replace per rule is supported; the first replacement text is used for all matches.');
    }
  }
  // Only the last rule needs the delay when a request rewrite and a response rule are both made.
  if (rules.length > 1 && d.delayMs) delete rules[0].delayMs;

  understood.unshift(`For ${target.label}${target.fromSelection ? ' (selected request)' : ''}`);
  return { rules, understood, errors };
}

function safeParse(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
