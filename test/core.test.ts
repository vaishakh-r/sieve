import { describe, expect, it } from 'vitest';
import { detectGraphQL, parseOperation } from '../src/core/graphql';
import { parseFilter } from '../src/core/filter';
import { applyBodyEdit, matchRule, regexForUrl, urlMatches, validateRule } from '../src/core/rules';
import { subjectHashOld, generateCA } from '../src/core/ca';
import type { Flow } from '../src/core/types';

describe('GraphQL detection', () => {
  it('parses named operations, skipping fragments and comments', () => {
    expect(parseOperation('# comment\nfragment F on User { id }\nmutation SaveUser($i: In!) { save(i: $i) { ...F } }')).toEqual({
      operationType: 'mutation',
      operationName: 'SaveUser',
    });
    expect(parseOperation('{ me { id } }')).toEqual({ operationType: 'query', operationName: null });
    expect(parseOperation('query A { a } query B { b }', 'B').operationName).toBe('B');
    expect(parseOperation('subscription OnMsg { msg }').operationType).toBe('subscription');
  });

  it('detects JSON, batched, GET and persisted queries', () => {
    expect(detectGraphQL('POST', 'https://x/graphql', 'application/json', JSON.stringify({ query: 'query Q { a }' }))![0].operationName).toBe('Q');
    const batch = detectGraphQL('POST', 'https://x/gql', 'application/json', JSON.stringify([{ query: 'query A { a }' }, { query: 'mutation B { b }' }]))!;
    expect(batch.map((o) => o.operationName)).toEqual(['A', 'B']);
    expect(batch[1].index).toBe(1);
    const get = detectGraphQL('GET', 'https://x/graphql?query=' + encodeURIComponent('query Me { me }') + '&variables=%7B%22a%22%3A1%7D', null, null)!;
    expect(get[0].operationName).toBe('Me');
    expect(get[0].variables).toEqual({ a: 1 });
    const persisted = detectGraphQL('POST', 'https://x/graphql', 'application/json', JSON.stringify({ operationName: 'Feed', variables: {}, extensions: { persistedQuery: { sha256Hash: 'abc' } } }))!;
    expect(persisted[0]).toMatchObject({ operationName: 'Feed', persisted: true });
    expect(detectGraphQL('POST', 'https://x/api', 'application/json', '{"name":"not graphql"}')).toBeNull();
  });
});

describe('URL matching', () => {
  it('supports contains, exact, wildcard and regex', () => {
    const u = 'https://api.example.com/v1/users/42?x=1';
    expect(urlMatches(u, 'users/42', 'contains')).toBe(true);
    expect(urlMatches(u, 'https://api.example.com/v1/users/42', 'exact')).toBe(true);
    expect(urlMatches(u, 'https://*.example.com/v1/*', 'wildcard')).toBe(true);
    expect(urlMatches(u, String.raw`/users/\d+`, 'regex')).toBe(true);
    expect(urlMatches(u, String.raw`/users/[a-z]+`, 'regex')).toBe(false);
    expect(urlMatches(u, '/(bad', 'regex')).toBe(false);
  });
  it('builds an exact regex from a URL', () => {
    const re = new RegExp(regexForUrl('https://a.com/x.json?q=1'));
    expect(re.test('https://a.com/x.json')).toBe(true);
    expect(re.test('https://a.com/x.json?z=2')).toBe(true);
    expect(re.test('https://a.com/xjson')).toBe(false);
  });
  it('validates rules', () => {
    expect(validateRule({ id: '1', name: '', enabled: true, match: { url: '(', urlMatchType: 'regex' }, action: { type: 'block', mode: 'reset' } })).toMatch(/regex/);
  });
  it('matches GraphQL operation type filter', () => {
    const graphql = [{ operationName: 'Get', operationType: 'query' as const, query: '', variables: null, index: 0, persisted: false }];
    const base = { id: '1', name: '', enabled: true, action: { type: 'block' as const, mode: 'reset' as const } };
    expect(matchRule({ ...base, match: { graphql: { operationType: 'mutation' } } }, { method: 'POST', url: 'x', requestBody: null, graphql }).matched).toBe(false);
    expect(matchRule({ ...base, match: { graphql: { operationType: 'query' } } }, { method: 'POST', url: 'x', requestBody: null, graphql }).matched).toBe(true);
    expect(matchRule({ ...base, match: { graphql: {} } }, { method: 'POST', url: 'x', requestBody: null, graphql: null }).matched).toBe(false);
  });
});

describe('Body edits', () => {
  it('json merge and regex replace', () => {
    expect(JSON.parse(applyBodyEdit('{"a":1,"b":{"c":2}}', { mode: 'jsonMerge', patch: '{"b":{"c":null,"d":3}}' }))).toEqual({ a: 1, b: { d: 3 } });
    expect(applyBodyEdit('price: 10, price: 20', { mode: 'regexReplace', find: String.raw`\d+`, replace: '0' })).toBe('price: 0, price: 0');
  });
});

function flow(p: Partial<Flow>): Flow {
  return {
    id: 1, startedAt: 0, duration: 120, state: 'complete', method: 'GET', url: 'https://api.example.com/v1/users',
    scheme: 'https', host: 'api.example.com', port: 443, path: '/v1/users', requestHeaders: {}, requestBody: null,
    requestBodyEncoding: 'utf8', requestSize: 0, status: 200, statusText: 'OK', responseHeaders: { 'content-type': 'application/json' },
    responseBody: '{"ok":true}', responseBodyEncoding: 'utf8', responseSize: 2048, contentType: 'application/json', graphql: null,
    appliedRules: [], mocked: false, error: null, certError: null, clientAddress: null, ...p,
  };
}

describe('Filter language', () => {
  const flows = [
    flow({ id: 1 }),
    flow({ id: 2, method: 'POST', status: 404, host: 'cdn.other.io', url: 'https://cdn.other.io/img.png', path: '/img.png', contentType: 'image/png', responseSize: 50_000 }),
    flow({ id: 3, method: 'POST', url: 'https://api.example.com/graphql', path: '/graphql', graphql: [{ operationName: 'GetUser', operationType: 'query', query: '', variables: null, index: 0, persisted: false }] }),
    flow({ id: 4, status: 503, duration: 900, mocked: true, appliedRules: ['x'] }),
  ];
  const ids = (q: string) => flows.filter(parseFilter(q).predicate).map((f) => f.id);

  it('handles keys, classes, ranges, negation and regex', () => {
    expect(ids('')).toEqual([1, 2, 3, 4]);
    expect(ids('status:4xx')).toEqual([2]);
    expect(ids('status:4xx,5xx')).toEqual([2, 4]);
    expect(ids('status:>=500')).toEqual([4]);
    expect(ids('method:post -type:image')).toEqual([3]);
    expect(ids('host:*.example.com')).toEqual([1, 3, 4]);
    expect(ids('gql:GetUser')).toEqual([3]);
    expect(ids('gql:*')).toEqual([3]);
    expect(ids('GetUser')).toEqual([3]);
    expect(ids('/img\\.png$/')).toEqual([2]);
    expect(ids('size:>10kb')).toEqual([2]);
    expect(ids('duration:>500')).toEqual([4]);
    expect(ids('is:mocked')).toEqual([4]);
    expect(ids('is:error')).toEqual([2, 4]);
    expect(ids('body:"ok"')).toEqual([1, 2, 3, 4]);
  });
  it('ORs multiple host or GraphQL tokens, ANDs everything else', () => {
    expect(ids('host:cdn.other.io host:api.example.com')).toEqual([1, 2, 3, 4]);
    expect(ids('host:cdn.other.io host:api.example.com method:POST')).toEqual([2, 3]);
    expect(ids('host:cdn.other.io,api.example.com status:4xx')).toEqual([2]);
    expect(ids('-host:cdn.other.io -host:api.example.com')).toEqual([]);
    expect(ids('gql:GetUser gql:Nope')).toEqual([3]);
  });
  it('reports errors without throwing', () => {
    expect(parseFilter('status:abc').errors.length).toBe(1);
    expect(parseFilter('/(unclosed/').errors.length).toBe(1);
  });
});

describe('CA', () => {
  it('computes an 8-hex-digit Android subject hash', () => {
    expect(subjectHashOld(generateCA().certPem)).toMatch(/^[0-9a-f]{8}$/);
  });
});
