import type { BodyEdit, GraphQLOperation, Headers, HeaderEdit, Rule, RuleMatch } from './types';
import { compileRegex, deleteHeader, escapeRegex, jsonMergePatch, setHeader, wildcardToRegex } from './util';

export interface MatchInput {
  method: string;
  url: string;
  requestBody: string | null;
  graphql: GraphQLOperation[] | null;
}

export interface MatchResult {
  matched: boolean;
  /** GraphQL operations that matched (indexes into a batched request). */
  graphqlIndexes: number[];
}

export function urlMatches(url: string, pattern: string | undefined, type: RuleMatch['urlMatchType'] = 'contains'): boolean {
  if (!pattern) return true;
  switch (type) {
    case 'exact':
      return url === pattern || stripQuery(url) === pattern;
    case 'wildcard':
      return wildcardToRegex(pattern).test(url);
    case 'regex': {
      const re = compileRegex(pattern);
      return re ? re.test(url) : false;
    }
    case 'contains':
    default:
      return url.toLowerCase().includes(pattern.toLowerCase());
  }
}

function stripQuery(url: string): string {
  const i = url.indexOf('?');
  return i === -1 ? url : url.slice(0, i);
}

export function validateRule(rule: Rule): string | null {
  const m = rule.match;
  if (m.urlMatchType === 'regex' && m.url && !compileRegex(m.url)) return 'URL regex is invalid';
  if (m.graphql?.operationNameMatch === 'regex' && m.graphql.operationName && !compileRegex(m.graphql.operationName))
    return 'GraphQL operation regex is invalid';
  const a = rule.action;
  const bodyCheck = (b: BodyEdit): string | null => {
    if (b.mode === 'jsonMerge') {
      try {
        JSON.parse(b.patch);
      } catch {
        return 'JSON patch is not valid JSON';
      }
    }
    if (b.mode === 'regexReplace' && !compileRegex(`/${b.find}/${b.flags ?? 'g'}`)) return 'Body regex is invalid';
    return null;
  };
  if (a.type === 'breakpoint' && !a.request && !a.response) return 'Choose request, response or both to pause';
  if (a.type === 'mock' && (a.status < 100 || a.status > 999)) return 'Status must be 100–999';
  if (a.type === 'modifyResponse') {
    if (a.status !== undefined && (a.status < 100 || a.status > 999)) return 'Status must be 100–999';
    return bodyCheck(a.body);
  }
  if (a.type === 'modifyRequest') {
    if (a.urlRewrite && !compileRegex(a.urlRewrite.find)) return 'URL rewrite regex is invalid';
    if (a.graphqlVariables) {
      try {
        JSON.parse(a.graphqlVariables);
      } catch {
        return 'GraphQL variables patch is not valid JSON';
      }
    }
    return bodyCheck(a.body);
  }
  return null;
}

export function matchRule(rule: Rule, input: MatchInput): MatchResult {
  const no: MatchResult = { matched: false, graphqlIndexes: [] };
  if (!rule.enabled) return no;
  const m = rule.match;
  if (m.methods && m.methods.length > 0 && !m.methods.map((x) => x.toUpperCase()).includes(input.method.toUpperCase()))
    return no;
  if (!urlMatches(input.url, m.url, m.urlMatchType)) return no;
  if (m.requestBody) {
    const body = input.requestBody ?? '';
    const asRe = /^\/.*\/[a-z]*$/s.test(m.requestBody) ? compileRegex(m.requestBody) : null;
    if (asRe ? !asRe.test(body) : !body.includes(m.requestBody)) return no;
  }
  const g = m.graphql;
  const hasGqlCriteria = g && (g.operationName || (g.operationType && g.operationType !== 'any'));
  if (g) {
    if (!input.graphql || input.graphql.length === 0) return no;
    if (!hasGqlCriteria) return { matched: true, graphqlIndexes: input.graphql.map((o) => o.index) };
    const nameRe =
      g.operationName && g.operationNameMatch === 'regex' ? compileRegex(g.operationName) : null;
    const hits = input.graphql.filter((op) => {
      if (g.operationType && g.operationType !== 'any' && op.operationType && op.operationType !== g.operationType)
        return false;
      if (g.operationName) {
        if (!op.operationName) return false;
        if (g.operationNameMatch === 'regex') return nameRe ? nameRe.test(op.operationName) : false;
        return op.operationName === g.operationName;
      }
      return true;
    });
    if (hits.length === 0) return no;
    return { matched: true, graphqlIndexes: hits.map((h) => h.index) };
  }
  return { matched: true, graphqlIndexes: [] };
}

export function findMatchingRules(rules: Rule[], input: MatchInput): { rule: Rule; result: MatchResult }[] {
  const out: { rule: Rule; result: MatchResult }[] = [];
  for (const rule of rules) {
    const result = matchRule(rule, input);
    if (result.matched) out.push({ rule, result });
  }
  return out;
}

export function applyHeaderEdits(headers: Headers, set: HeaderEdit[], remove: string[]): Headers {
  const out: Headers = { ...headers };
  for (const name of remove) if (name.trim()) deleteHeader(out, name.trim());
  for (const h of set) if (h.name.trim()) setHeader(out, h.name.trim(), h.value);
  return out;
}

/**
 * Apply a body edit. For JSON merge on a batched GraphQL response (array), the patch
 * is applied only to the elements at `graphqlIndexes` (when given).
 */
export function applyBodyEdit(body: string, edit: BodyEdit, graphqlIndexes?: number[]): string {
  switch (edit.mode) {
    case 'none':
      return body;
    case 'replace':
      return edit.body;
    case 'regexReplace': {
      const re = compileRegex(`/${edit.find}/${edit.flags ?? 'g'}`);
      return re ? body.replace(re, edit.replace) : body;
    }
    case 'jsonMerge': {
      let patch: unknown;
      let target: unknown;
      try {
        patch = JSON.parse(edit.patch);
      } catch {
        return body;
      }
      try {
        target = body.trim() ? JSON.parse(body) : {};
      } catch {
        return body;
      }
      if (Array.isArray(target) && !Array.isArray(patch)) {
        const idx = graphqlIndexes && graphqlIndexes.length ? new Set(graphqlIndexes) : null;
        return JSON.stringify(target.map((el, i) => (idx && !idx.has(i) ? el : jsonMergePatch(el, patch))));
      }
      return JSON.stringify(jsonMergePatch(target, patch));
    }
  }
}

/** Merge a JSON patch into the `variables` of matched GraphQL operations in a request body. */
export function patchGraphQLVariables(body: string, patchJson: string, indexes: number[]): string {
  let patch: unknown;
  let json: unknown;
  try {
    patch = JSON.parse(patchJson);
    json = JSON.parse(body);
  } catch {
    return body;
  }
  const apply = (op: Record<string, unknown>) => ({ ...op, variables: jsonMergePatch(op.variables ?? {}, patch) });
  if (Array.isArray(json)) {
    const idx = new Set(indexes);
    return JSON.stringify(json.map((op, i) => (idx.has(i) ? apply(op) : op)));
  }
  if (json && typeof json === 'object') return JSON.stringify(apply(json as Record<string, unknown>));
  return body;
}

export function newRuleId(): string {
  return `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Build a regex that matches exactly this URL ignoring the query string. */
export function regexForUrl(url: string, ignoreQuery = true): string {
  const base = ignoreQuery ? stripQuery(url) : url;
  return `^${escapeRegex(base)}${ignoreQuery ? '(\\?.*)?' : ''}$`;
}

/** Set and remove query parameters on a URL. Unparseable URLs are returned unchanged. */
export function applyQueryEdits(url: string, set: HeaderEdit[] = [], remove: string[] = []): string {
  if (!set.length && !remove.length) return url;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  for (const name of remove) if (name.trim()) u.searchParams.delete(name.trim());
  for (const q of set) if (q.name.trim()) u.searchParams.set(q.name.trim(), q.value);
  return u.toString();
}
