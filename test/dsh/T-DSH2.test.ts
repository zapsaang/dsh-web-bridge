import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { BOOTSTRAP_CSP, BOOTSTRAP_HTML } from '../../src/lib/bootstrap.js';
import type { BridgeRuntime } from '../../src/lib/bridge.js';
import * as bridgePlugin from '../../src/dsh/index.js';
import { callBridge, callSocket, headerValue, headerValues, startBridge, startUpstream } from '../http/helpers.js';
import { cleanup, tempDir } from '../lifecycle/helpers.js';
import { authority, isolated, send, unauthorized } from './harness.js';

const NAV = { host: authority, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } as const;

// §5/§6 against the pinned DSH: stubs cannot prove the HMAC trust chain (§14.3).
test('T-DSH2 bootstraps through a real DSH instance: HTML, secured cookie, marked 303, clean 200', async () => {
  // Given a real DSH behind the bridge
  await using app = await isolated();
  const controller = new AbortController();
  const runtime: BridgeRuntime = {
    endpoint: { port: app.port, entryUrl: () => app.entryUrl() },
    authorities: [authority],
    signal: controller.signal,
  };
  const bridge = await startBridge(runtime);
  try {
    // When a qualified navigation arrives without any cookie
    const bootstrap = await callBridge(bridge.port, { headers: { ...NAV } });
    // Then the bridge answers the fixed bootstrap HTML carrying the secured native cookie
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.body.toString('utf8'), BOOTSTRAP_HTML);
    assert.equal(headerValue(bootstrap.rawHeaders, 'content-security-policy'), BOOTSTRAP_CSP);
    assert.equal(headerValue(bootstrap.rawHeaders, 'cache-control'), 'no-store');
    assert.equal(headerValue(bootstrap.rawHeaders, 'referrer-policy'), 'no-referrer');
    const issued = headerValues(bootstrap.rawHeaders, 'set-cookie');
    assert.equal(issued.length, 1);
    const cookie = issued[0] ?? '';
    assert.match(cookie, /^dsh-auth-/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /; Secure$/, 'bridge appended Secure to the native cookie');
    // When the browser follows the script with the issued cookie on the marked retry
    const pair = cookie.split(';', 1)[0] ?? '';
    const retry = await callBridge(bridge.port, {
      path: '/?__dsh_bridge_retry=1',
      headers: { ...NAV, cookie: pair },
    });
    // Then the bridge converts the verified 200 into the fixed clean redirect
    assert.equal(retry.status, 303);
    assert.equal(headerValue(retry.rawHeaders, 'location'), '/');
    assert.equal(headerValue(retry.rawHeaders, 'cache-control'), 'no-store');
    assert.equal(retry.body.length, 0);
    // When the browser revisits the clean root with the cookie
    const clean = await callBridge(bridge.port, { headers: { host: authority, cookie: pair } });
    // Then the native index is served and no further bootstrap happens
    assert.equal(clean.status, 200);
    assert.notEqual(clean.body.toString('utf8'), BOOTSTRAP_HTML);
  } finally {
    await bridge.close();
  }
});

// PR-3: proxy credentials are stripped before DSH, and their presence must not
// change the native bootstrap chain (the access layer may still send them).
test('T-DSH2b bootstraps through a real DSH even when the access layer sends Authorization', async () => {
  // Given a real DSH behind the bridge
  await using app = await isolated();
  const runtime: BridgeRuntime = {
    endpoint: { port: app.port, entryUrl: () => app.entryUrl() },
    authorities: [authority],
    signal: new AbortController().signal,
  };
  const bridge = await startBridge(runtime);
  try {
    // When a navigation carries a proxy credential
    const headers = { ...NAV, authorization: 'Basic cHJveHk6Y3JlZA==' };
    const bootstrap = await callBridge(bridge.port, { headers });
    // Then the native exchange still issues the secured cookie
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.body.toString('utf8'), BOOTSTRAP_HTML);
    const pair = (headerValues(bootstrap.rawHeaders, 'set-cookie')[0] ?? '').split(';', 1)[0] ?? '';
    // And the clean revisit with that cookie serves the native index
    const clean = await callBridge(bridge.port, { headers: { host: authority, cookie: pair } });
    assert.equal(clean.status, 200);
    assert.notEqual(clean.body.toString('utf8'), BOOTSTRAP_HTML);
  } finally {
    await bridge.close();
  }
});

// PR-2 acceptance: the full native chain must work for every authority form the
// bridge now admits, not only the bare DNS name — the exchange forwards the raw
// Host, so DSH must bind the issued cookie to that same authority.
for (const scenario of [
  { name: 'an explicit-port authority', authority: `${authority}:8443`, trusted: [`${authority}:8443`] },
  { name: 'a port authority covered by a bare trusted name', authority: `${authority}:9443`, trusted: [authority] },
  { name: 'a loopback authority without any trustedHosts entry', authority: 'localhost:8080', trusted: [] },
] as const) {
  test(`T-DSH2c bootstraps clean 200 through the bridge for ${scenario.name}`, async () => {
    // Given a real DSH behind the bridge and the matching authority form
    await using app = await isolated(scenario.trusted);
    const runtime: BridgeRuntime = {
      endpoint: { port: app.port, entryUrl: () => app.entryUrl() },
      authorities: [scenario.authority],
      signal: new AbortController().signal,
    };
    const bridge = await startBridge(runtime);
    try {
      // When the qualified navigation arrives without a cookie
      const bootstrap = await callBridge(bridge.port, {
        headers: { host: scenario.authority, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
      });
      // Then the native exchange issues the secured cookie
      assert.equal(bootstrap.status, 200);
      const issued = headerValues(bootstrap.rawHeaders, 'set-cookie')[0] ?? '';
      const pair = issued.split(';', 1)[0] ?? '';
      assert.equal(bootstrap.body.toString('utf8'), BOOTSTRAP_HTML);
      // When the cookie is presented on the clean root
      const clean = await callBridge(bridge.port, { headers: { host: scenario.authority, cookie: pair } });
      // Then the native index is served for that same authority
      assert.equal(clean.status, 200);
      assert.notEqual(clean.body.toString('utf8'), BOOTSTRAP_HTML);
    } finally {
      await bridge.close();
    }
  });
}

// §14.3 T-DSH2 failure fixture: even with a genuine process token from the real
// DSH factory, any contract drift on the exchange response must fail closed.
for (const [name, exchange] of [
  ['non-303 status', (response: ServerResponse, cookie: string) => {
    response.writeHead(200, { 'set-cookie': cookie });
    response.end();
  }],
  ['malformed Location URI-reference', (response: ServerResponse, cookie: string) => {
    response.writeHead(303, { location: 'http://[::1', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'set-cookie': cookie });
    response.end();
  }],
  ['missing Set-Cookie', (response: ServerResponse) => {
    response.writeHead(303, { location: './', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    response.end();
  }],
  ['SameSite attribute drift', (response: ServerResponse, cookie: string) => {
    response.writeHead(303, {
      location: './', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'set-cookie': cookie.replace('SameSite=Strict', 'SameSite=Lax'),
    });
    response.end();
  }],
] as const) {
  test(`T-DSH2 fails closed to the original 401 on contract drift: ${name}`, async () => {
    // Given the real DSH token factory but a stub exchange endpoint violating §6
    await using app = await isolated();
    const genuine =
      'dsh-auth-fixture=genuine-payload; Max-Age=2592000; Path=/; Expires=Thu, 07 Oct 2027 00:00:00 GMT; HttpOnly; SameSite=Strict';
    const upstream = await startUpstream((request, response) => {
      if ((request.url ?? '').startsWith('/?token=')) {
        exchange(response, genuine);
        return;
      }
      response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end(unauthorized);
    });
    const runtime: BridgeRuntime = {
      endpoint: { port: upstream.port, entryUrl: (baseUrl) => new URL(`?token=${encodeURIComponent(app.token())}`, baseUrl).href },
      authorities: [authority],
      signal: new AbortController().signal,
    };
    const bridge = await startBridge(runtime);
    try {
      // When a qualified navigation triggers an exchange against the drifting endpoint
      const response = await callBridge(bridge.port, { headers: { ...NAV } });
      // Then the bridge resumes the original 401 and forwards nothing from the exchange
      assert.equal(response.status, 401);
      assert.equal(response.body.toString('utf8'), unauthorized);
      assert.equal(headerValues(response.rawHeaders, 'set-cookie').length, 0);
      assert.equal(headerValue(response.rawHeaders, 'location'), undefined);
      assert.ok(upstream.requests.some(captured => captured.path.startsWith('/?token=')), 'exchange was attempted with the genuine token');
    } finally {
      await bridge.close();
      await upstream.close();
    }
  });
}

test('T-DSH2 native entry-url: production apply and rc Token bootstrap over UDS', async (t) => {
  // Given the real production plugin, native Token, and observers that retain no credentials
  await using app = await isolated();
  let entryCollections = 0;
  let nativeRequests = 0;
  let exchanges = 0;
  app.ctx.on('webserver/entry-url', () => { entryCollections += 1; });
  app.ctx.on('webserver/request', async (request, _response, next) => {
    nativeRequests += 1;
    const url = new URL(request.url ?? '/', 'http://dsh.invalid');
    if (url.searchParams.has('token')) exchanges += 1;
    await next();
  }, { prepend: true });
  const dir = await tempDir();
  t.after(() => cleanup(dir));
  const socketPath = join(dir, 'bridge.sock');
  const fiber = await app.ctx.plugin(bridgePlugin, { socketPath, authorities: [authority] });
  await fiber.await();
  try {
    // When a marked navigation is ineligible, the live observer sees no entry or exchange
    const ineligible = await callSocket(socketPath, {
      path: '/?__dsh_bridge_retry=1', headers: { ...NAV },
    });
    assert.equal(ineligible.status, 401);
    assert.equal(nativeRequests, 1, 'the native request observer is non-vacuous');
    assert.equal(entryCollections, 0);
    assert.equal(exchanges, 0);
    // When an eligible navigation crosses the real Unix socket
    const bootstrap = await callSocket(socketPath, { headers: { ...NAV } });
    // Then native Token collected one entry and issued one secured cookie
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.body.toString('utf8'), BOOTSTRAP_HTML);
    assert.equal(nativeRequests, 3, 'the observer saw both the navigation and its exchange');
    assert.equal(entryCollections, 1);
    assert.equal(exchanges, 1);
    const issued = headerValues(bootstrap.rawHeaders, 'set-cookie');
    assert.equal(issued.length, 1);
    const cookie = issued[0] ?? '';
    assert.ok(cookie.endsWith('; Secure'), 'production bootstrap appends Secure');
    const pair = cookie.split(';', 1)[0] ?? '';
    assert.ok(pair.startsWith('dsh-auth-'));
    const retry = await callSocket(socketPath, {
      path: '/?__dsh_bridge_retry=1', headers: { ...NAV, cookie: pair },
    });
    assert.equal(retry.status, 303);
    assert.equal(headerValue(retry.rawHeaders, 'location'), '/');
    const clean = await callSocket(socketPath, { headers: { host: authority, cookie: pair } });
    assert.equal(clean.status, 200);
    assert.notEqual(clean.body.toString('utf8'), BOOTSTRAP_HTML);
    assert.equal(entryCollections, 1);
    assert.equal(exchanges, 1);
    // When native providers reload, another eligible navigation collects a fresh entry
    await app.reload();
    const reloaded = await callSocket(socketPath, { headers: { ...NAV } });
    assert.equal(reloaded.status, 200);
    assert.equal(reloaded.body.toString('utf8'), BOOTSTRAP_HTML);
    assert.equal(entryCollections, 2);
    assert.equal(exchanges, 2);
    const reloadedIssued = headerValues(reloaded.rawHeaders, 'set-cookie');
    assert.equal(reloadedIssued.length, 1);
    assert.ok(reloadedIssued[0]?.endsWith('; Secure'), 'reloaded bootstrap also appends Secure');
  } finally {
    await fiber.dispose();
  }
});

test('T-DSH2 native entry-url: removing Token resumes the native 401 with zero exchange', async (t) => {
  // Given native entry/request observers and no Token provider at request time
  await using app = await isolated();
  let entryCollections = 0;
  let nativeRequests = 0;
  let tokenRequests = 0;
  app.ctx.on('webserver/entry-url', () => { entryCollections += 1; });
  app.ctx.on('webserver/request', async (request, _response, next) => {
    nativeRequests += 1;
    const url = new URL(request.url ?? '/', 'http://dsh.invalid');
    if (url.searchParams.has('token')) tokenRequests += 1;
    await next();
  }, { prepend: true });
  await app.tokenFiber.dispose();
  const dir = await tempDir();
  t.after(() => cleanup(dir));
  const socketPath = join(dir, 'bridge.sock');
  const native = await send(app.port, { headers: { ...NAV } });
  assert.equal(native.status, 401);
  assert.equal(nativeRequests, 1, 'the native request observer is non-vacuous');
  const fiber = await app.ctx.plugin(bridgePlugin, { socketPath, authorities: [authority] });
  await fiber.await();
  try {
    // When the production plugin asks its current providers for an entry
    const response = await callSocket(socketPath, { headers: { ...NAV } });
    // Then an empty entry result means no loopback exchange and no synthetic credential
    assert.equal(response.status, 401);
    assert.equal(response.body.toString('utf8'), native.body);
    assert.equal(headerValues(response.rawHeaders, 'set-cookie').length, 0);
    assert.equal(nativeRequests, 2);
    assert.equal(entryCollections, 1);
    assert.equal(tokenRequests, 0);
  } finally {
    await fiber.dispose();
  }
});
