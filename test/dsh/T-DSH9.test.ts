import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authority, cookiePair, isolated, send, unauthorized } from './harness.js';
import type { HttpResult } from './harness.js';

type ExpectedResponse = {
  readonly method: string;
  readonly route: 'static' | 'token';
  readonly status: 200 | 303 | 401 | 405;
  readonly issued: boolean;
};

function assertResponse(response: HttpResult, expected: ExpectedResponse): void {
  assert.equal(response.status, expected.status);
  assert.equal(Object.hasOwn(response.headers, 'set-cookie'), expected.issued);
  if (expected.issued) cookiePair(response);
  if (expected.status === 303) {
    assert.equal(response.headers.location, './');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    assert.equal(response.body, '');
  }
  if (expected.status === 401) {
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['content-type'],
      expected.route === 'token' ? 'text/plain; charset=utf-8' : undefined);
    assert.equal(response.body, expected.method === 'HEAD'
      ? '' : expected.route === 'token' ? unauthorized : 'unauthorized');
  }
  if (expected.status === 200) {
    assert.equal(response.headers['content-type'], 'text/html; charset=utf-8');
    if (expected.method === 'HEAD') assert.equal(response.body, '');
    else assert.ok(response.body.includes('<base href="./">'), 'real frontend index is rendered');
  }
  if (expected.status === 405) {
    assert.equal(response.headers.allow, 'GET, HEAD');
    assert.equal(response.body, '');
  }
}

// §2.6 entire method table through the real Token and static HTTP routes.
for (const row of [
  { name: 'valid cookie without token', method: 'GET', path: '/', cookie: true, route: 'static', status: 200, issued: false },
  { name: 'valid HEAD cookie without token', method: 'HEAD', path: '/', cookie: true, route: 'static', status: 200, issued: false },
  { name: 'matching single root token', method: 'GET', path: '/?token=MATCH', cookie: false, route: 'token', status: 303, issued: true },
  { name: 'matching token takes precedence over cookie', method: 'GET', path: '/?token=MATCH', cookie: true, route: 'token', status: 303, issued: true },
  { name: 'wrong token with valid cookie', method: 'GET', path: '/?token=wrong', cookie: true, route: 'token', status: 303, issued: false },
  { name: 'multiple tokens with valid cookie', method: 'GET', path: '/?token=MATCH&token=wrong', cookie: true, route: 'token', status: 303, issued: false },
  { name: 'empty token with valid cookie', method: 'GET', path: '/?token=', cookie: true, route: 'token', status: 303, issued: false },
  { name: 'empty token without cookie', method: 'GET', path: '/?token=', cookie: false, route: 'token', status: 401, issued: false },
  { name: 'POST token with valid cookie', method: 'POST', path: '/?token=MATCH', cookie: true, route: 'token', status: 401, issued: false },
  { name: 'POST token without cookie', method: 'POST', path: '/?token=MATCH', cookie: false, route: 'token', status: 401, issued: false },
  { name: 'POST without token with valid cookie', method: 'POST', path: '/', cookie: true, route: 'static', status: 405, issued: false },
  { name: 'POST without token or cookie', method: 'POST', path: '/', cookie: false, route: 'static', status: 401, issued: false },
  { name: 'HEAD token with valid cookie', method: 'HEAD', path: '/?token=MATCH', cookie: true, route: 'token', status: 401, issued: false },
  { name: 'HEAD token without cookie', method: 'HEAD', path: '/?token=MATCH', cookie: false, route: 'token', status: 401, issued: false },
  { name: 'nonroot token with valid cookie', method: 'GET', path: '/index.html?token=MATCH', cookie: true, route: 'static', status: 200, issued: false },
  { name: 'nonroot token without cookie', method: 'GET', path: '/index.html?token=MATCH', cookie: false, route: 'static', status: 401, issued: false },
  { name: 'missing cookie and token', method: 'GET', path: '/', cookie: false, route: 'static', status: 401, issued: false },
  { name: 'wrong token without cookie', method: 'GET', path: '/?token=wrong', cookie: false, route: 'token', status: 401, issued: false },
  { name: 'multiple tokens without cookie', method: 'GET', path: '/?token=MATCH&token=MATCH', cookie: false, route: 'token', status: 401, issued: false },
  { name: 'HEAD without authentication', method: 'HEAD', path: '/', cookie: false, route: 'static', status: 401, issued: false },
] as const) {
  test(`T-DSH9 method contract when ${row.name}`, async () => {
    // Given
    await using app = await isolated();
    const cookie = cookiePair(await app.exchange());
    // When
    const response = await send(app.port, {
      method: row.method, path: row.path.replaceAll('MATCH', encodeURIComponent(app.token())),
      headers: { host: authority, ...(row.cookie ? { cookie } : {}) },
    });
    // Then
    assertResponse(response, row);
  });
}

test('T-DSH9 rejects the method exchange when authority cannot be parsed', async () => {
  // Given
  await using app = await isolated();
  // When
  const response = await send(app.port, {
    path: `/?token=${encodeURIComponent(app.token())}`, headers: { host: '[' },
  });
  // Then
  assertResponse(response, { method: 'GET', route: 'token', status: 401, issued: false });
});

for (const [host, status] of [
  [authority.toUpperCase(), 200], [`${authority}:80`, 200], [`${authority}:443`, 401],
] as const) {
  test(`T-DSH9 authority normalization when Host is ${host}`, async () => {
    // Given
    await using app = await isolated();
    const cookie = cookiePair(await app.exchange());
    // When
    const response = await send(app.port, { headers: { host, cookie } });
    // Then
    assertResponse(response, { method: 'GET', route: 'static', status, issued: false });
  });
}
