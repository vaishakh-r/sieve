import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/core/command';
import { applyQueryEdits, matchRule } from '../src/core/rules';
import type { Flow, Rule } from '../src/core/types';

const rest = { method: 'GET', url: 'https://api.shop.com/v1/products?page=1', graphql: null } as unknown as Flow;
const gql = {
  method: 'POST',
  url: 'https://api.shop.com/graphql',
  graphql: [{ operationName: 'GetUser', operationType: 'query', index: 0, query: '', variables: null, persisted: false }],
} as unknown as Flow;

const one = (cmd: string, sel: Flow | null = null): Rule => {
  const r = parseCommand(cmd, sel);
  expect(r.errors).toEqual([]);
  expect(r.rules).toHaveLength(1);
  return r.rules[0];
};

describe('plain-English commands', () => {
  it('changes the status of the selected call', () => {
    const r = one('Change status response of this call to 500', rest);
    expect(r.action).toMatchObject({ type: 'modifyResponse', status: 500 });
    expect(matchRule(r, { method: 'GET', url: 'https://api.shop.com/v1/products?page=9', requestBody: null, graphql: null }).matched).toBe(true);
    expect(matchRule(r, { method: 'POST', url: 'https://api.shop.com/v1/products', requestBody: null, graphql: null }).matched).toBe(false);
  });

  it('understands status names', () => {
    expect(one('make it a server error', rest).action).toMatchObject({ status: 500 });
    expect(one('return not found for /v2/users').action).toMatchObject({ status: 404 });
    expect(one('fail with rate limit', rest).action).toMatchObject({ status: 429 });
  });

  it('sets response and request headers', () => {
    expect(one('Modify header value of "key1" to "val1"', rest).action).toMatchObject({ type: 'modifyResponse', setHeaders: [{ name: 'key1', value: 'val1' }] });
    expect(one('set request header Authorization to "Bearer abc"', rest).action).toMatchObject({
      type: 'modifyRequest',
      setHeaders: [{ name: 'Authorization', value: 'Bearer abc' }],
    });
    expect(one('add header X-Debug: 1', rest).action).toMatchObject({ setHeaders: [{ name: 'X-Debug', value: '1' }] });
    expect(one('remove header Cache-Control and set header X-A to b', rest).action).toMatchObject({ removeHeaders: ['Cache-Control'], setHeaders: [{ name: 'X-A', value: 'b' }] });
  });

  it('sets and removes query parameters', () => {
    const a = one('Modify query parameters to page=2&limit=50', rest).action;
    expect(a).toMatchObject({ type: 'modifyRequest', setQuery: [{ name: 'page', value: '2' }, { name: 'limit', value: '50' }] });
    expect(one('set query param page to 3 and sort to desc for /api/products').action).toMatchObject({ setQuery: [{ name: 'page', value: '3' }, { name: 'sort', value: 'desc' }] });
    expect(one('remove query param debug', rest).action).toMatchObject({ removeQuery: ['debug'] });
    expect(applyQueryEdits('https://a.com/x?page=1&debug=1', [{ name: 'page', value: '2' }], ['debug'])).toBe('https://a.com/x?page=2');
  });

  it('targets GraphQL operations and patches JSON fields and variables', () => {
    const r = one('set field data.user.isPremium to true for query GetUser');
    expect(r.match.graphql).toMatchObject({ operationName: 'GetUser', operationType: 'query' });
    expect(r.action.type === 'modifyResponse' && r.action.body).toMatchObject({ mode: 'jsonMerge' });
    if (r.action.type === 'modifyResponse' && r.action.body.mode === 'jsonMerge') expect(JSON.parse(r.action.body.patch)).toEqual({ data: { user: { isPremium: true } } });
    const v = one('set variable id to 42 for operation GetUser');
    expect(v.action.type === 'modifyRequest' && JSON.parse(v.action.graphqlVariables!)).toEqual({ id: 42 });
    expect(one('mock 401', gql).match.graphql?.operationName).toBe('GetUser');
  });

  it('mocks, blocks, delays and redirects', () => {
    expect(one('mock {"items":[],"total":0} for /api/cart').action).toMatchObject({ type: 'mock', status: 200, body: '{"items":[],"total":0}' });
    expect(one('mock 401 for operation GetUser').action).toMatchObject({ type: 'mock', status: 401 });
    expect(one('block *analytics*').match).toMatchObject({ url: '*analytics*', urlMatchType: 'wildcard' });
    const d = one('delay /api/search by 3s');
    expect(d.delayMs).toBe(3000);
    const p = one('POST requests to /checkout should fail with 503 and delay 2 seconds');
    expect(p.match.methods).toEqual(['POST']);
    expect(p.delayMs).toBe(2000);
    expect(p.action).toMatchObject({ status: 503 });
    expect(one('redirect https://api.shop.com to staging.shop.com').action).toMatchObject({
      type: 'modifyRequest',
      urlRewrite: { find: '^https?://[^/]+', replace: 'https://staging.shop.com' },
    });
    expect(one('change status to 429 matching /users\\/\\d+/').match).toMatchObject({ url: 'users\\/\\d+', urlMatchType: 'regex' });
  });

  it('makes a request rule and a response rule when both sides change', () => {
    const r = parseCommand('set request header X-Env to qa and change status to 500', rest);
    expect(r.rules.map((x) => x.action.type)).toEqual(['modifyRequest', 'modifyResponse']);
  });

  it('explains what it could not do', () => {
    expect(parseCommand('change status to 500', null).errors[0]).toMatch(/which requests/);
    expect(parseCommand('hello world', rest).errors[0]).toMatch(/Didn't understand/);
  });
});

describe('breakpoint commands', () => {
  it('creates breakpoint rules', () => {
    expect(one('pause /api/checkout').action).toEqual({ type: 'breakpoint', request: true, response: true });
    expect(one('pause /api/checkout').match).toMatchObject({ url: '/api/checkout' });
    const r = one('breakpoint on the response of operation GetUser');
    expect(r.action).toEqual({ type: 'breakpoint', request: false, response: true });
    expect(r.match.graphql?.operationName).toBe('GetUser');
    expect(one('intercept requests to /login').action).toEqual({ type: 'breakpoint', request: true, response: true });
    expect(one('pause the request of this call', rest).action).toEqual({ type: 'breakpoint', request: true, response: false });
  });
});
