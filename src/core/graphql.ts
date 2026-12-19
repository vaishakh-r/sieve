import type { GraphQLOperation, GraphQLOperationType } from './types';

const OP_RE = /^\s*(?:#[^\n]*\n\s*)*(query|mutation|subscription)\b\s*([_A-Za-z][_0-9A-Za-z]*)?/;

/** Strip comments and string literals so we can scan for the first operation definition. */
function stripNoise(query: string): string {
  return query
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/#[^\n]*/g, '');
}

/**
 * Extract operation type and name from a GraphQL document.
 * When the document has several operations, `preferredName` selects one.
 */
export function parseOperation(
  query: string,
  preferredName?: string | null,
): { operationType: GraphQLOperationType; operationName: string | null } {
  const clean = stripNoise(query);
  const ops: { operationType: GraphQLOperationType; operationName: string | null }[] = [];
  // Walk top-level definitions by tracking brace depth.
  let depth = 0;
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === '{') {
      if (depth === 0) {
        // Anonymous shorthand `{ ... }` is a query.
        const before = clean.slice(0, i);
        const lastDef = before.lastIndexOf('}');
        const segment = before.slice(lastDef + 1);
        if (!/\b(query|mutation|subscription|fragment)\b/.test(segment)) {
          ops.push({ operationType: 'query', operationName: null });
        }
      }
      depth++;
      i++;
      continue;
    }
    if (ch === '}') {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth === 0) {
      const m = OP_RE.exec(clean.slice(i));
      if (m && (i === 0 || /[\s}]/.test(clean[i - 1]))) {
        ops.push({ operationType: m[1] as GraphQLOperationType, operationName: m[2] ?? null });
        i += m[0].length;
        continue;
      }
    }
    i++;
  }
  if (ops.length === 0) return { operationType: 'query', operationName: preferredName ?? null };
  if (preferredName) {
    const hit = ops.find((o) => o.operationName === preferredName);
    if (hit) return hit;
  }
  return ops[0];
}

function fromPayload(payload: unknown, index: number): GraphQLOperation | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  const query = typeof p.query === 'string' ? p.query : null;
  const explicitName = typeof p.operationName === 'string' && p.operationName ? p.operationName : null;
  const ext = p.extensions as Record<string, unknown> | undefined;
  const persisted = !!(ext && typeof ext === 'object' && 'persistedQuery' in ext);
  if (!query && !persisted && !explicitName) return null;
  if (!query && !persisted && !('variables' in p)) return null;
  let operationType: GraphQLOperationType | null = null;
  let operationName = explicitName;
  if (query) {
    const parsed = parseOperation(query, explicitName);
    operationType = parsed.operationType;
    operationName = explicitName ?? parsed.operationName;
  }
  return {
    operationName,
    operationType,
    query,
    variables: p.variables ?? null,
    index,
    persisted,
  };
}

/**
 * Detect GraphQL operations in a request. Supports JSON POST bodies (single and batched),
 * GET requests with ?query= / ?operationName=, persisted queries, and application/graphql bodies.
 */
export function detectGraphQL(
  method: string,
  url: string,
  contentType: string | null,
  body: string | null,
): GraphQLOperation[] | null {
  const ct = (contentType ?? '').toLowerCase();
  if (method === 'GET') {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    const q = u.searchParams.get('query');
    const name = u.searchParams.get('operationName');
    const ext = u.searchParams.get('extensions');
    if (!q && !(name && ext)) return null;
    let variables: unknown = null;
    const v = u.searchParams.get('variables');
    if (v) {
      try {
        variables = JSON.parse(v);
      } catch {
        variables = v;
      }
    }
    const parsed = q ? parseOperation(q, name) : null;
    return [
      {
        operationName: name ?? parsed?.operationName ?? null,
        operationType: parsed?.operationType ?? null,
        query: q,
        variables,
        index: 0,
        persisted: !q && !!ext,
      },
    ];
  }
  if (!body) return null;
  if (ct.includes('application/graphql')) {
    const parsed = parseOperation(body);
    return [{ ...parsed, query: body, variables: null, index: 0, persisted: false }];
  }
  const trimmed = body.trimStart();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return null;
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  if (Array.isArray(json)) {
    const ops = json.map((p, i) => fromPayload(p, i));
    if (ops.length === 0 || ops.some((o) => o === null)) return null;
    return ops as GraphQLOperation[];
  }
  const op = fromPayload(json, 0);
  return op ? [op] : null;
}
