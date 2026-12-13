import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { ApiGateway, DeviceHub, RemoteAccess, TypertRegistry } from './dependencies.js';
import { authority, cookiePair, isolated, send } from './harness.js';

const issuer = 'host-authentication-token';

class UnconfirmedDuplex extends Duplex {
  override _read(): void {}
  override _write(_chunk: unknown, _encoding: BufferEncoding, callback: () => void): void { callback(); }
  override _destroy(): void {
    // Deliberately never acknowledge destruction: Token must report partial
    // after its real force-close deadline instead of waiting forever.
  }
}

interface LogoutObservation {
  readonly status: 'completed' | 'failed';
  readonly issuerState: 'revoked' | 'partial' | 'failed' | 'unsupported';
}

function observeLogout(result: unknown): LogoutObservation {
  assert.ok(typeof result === 'object' && result !== null && 'status' in result, 'logout result has a status');
  const status = result.status;
  if (status !== 'completed' && status !== 'failed') assert.fail('logout request was accepted');
  assert.ok('issuers' in result && Array.isArray(result.issuers), 'accepted logout lists issuers');
  let issuerState: unknown;
  for (const row of result.issuers) {
    if (typeof row === 'object' && row !== null && 'issuer' in row && row.issuer === issuer && 'state' in row) {
      issuerState = row.state;
      break;
    }
  }
  if (issuerState !== 'revoked' && issuerState !== 'partial' && issuerState !== 'failed' && issuerState !== 'unsupported') {
    assert.fail('Token issuer outcome exists');
  }
  return { status, issuerState };
}

for (const partial of [false, true] as const) {
  test(`T-DSH-logout persists revocation and permits re-login (${partial ? 'unconfirmed disconnect' : 'complete disconnect'})`, {
    timeout: 20_000,
  }, async () => {
    await using app = await isolated();
    if (partial) await app.tokenFiber.update({ cookieMaxAgeDays: 30, logoutCloseTimeoutMs: 1 });
    await app.ctx.plugin(TypertRegistry.default);
    await app.ctx.plugin(RemoteAccess.default);
    await app.ctx.plugin(DeviceHub.default, { browserProfileRecognition: false });
    await app.ctx.plugin(ApiGateway.TypertGatewayService, {});

    // The target credential comes from Token's genuine launch-entry exchange
    // and admits through Connection's registered authentication provider.
    const targetCookie = cookiePair(await app.exchange());
    const admission = app.ctx.connection.admit({ headers: { host: authority, cookie: targetCookie } });
    assert.ok('peer' in admission, 'genuine cookie is admitted');
    const targetPeer = admission.peer;
    app.ctx.deviceHub.registerRecognition('logout-probe').identify(targetPeer, 'target');
    const target = app.ctx.deviceHub.lookup(targetPeer);
    assert.ok(target, 'recognized target has a public device ID');

    const managerPeer = app.ctx.connection.createPeer({ principal: { kind: 'owner' } });
    app.ctx.deviceHub.bind(managerPeer, { id: app.ctx.deviceHub.hostId, kind: 'desktop', secure: false });

    let transport: UnconfirmedDuplex | undefined;
    if (partial) {
      const request = new IncomingMessage(new Socket());
      request.url = '/logout-probe';
      request.method = 'GET';
      request.headers = { host: authority, cookie: targetCookie };
      transport = new UnconfirmedDuplex();
      await app.ctx.waterfall(app.ctx.webServer, 'webserver/upgrade',
        request, transport, Buffer.alloc(0), targetPeer, async () => {});
    }
    assert.equal((await send(app.port, { headers: { cookie: targetCookie } })).status, 200);

    const result = await app.ctx.typertGateway.invoke({
      namespace: 'deviceHub', method: 'requestLogout', args: { deviceId: target.id }, peer: managerPeer,
    });
    const logout = observeLogout(result);
    assert.equal(logout.status, partial ? 'failed' : 'completed');
    assert.equal(logout.issuerState, partial ? 'partial' : 'revoked');
    if (partial) {
      assert.equal(transport?.destroyed, true, 'Token forced the unconfirmed transport closed');
      assert.equal(transport.closed, false, 'the transport never confirmed closure');
    }

    // Persistence precedes disconnect completion and survives a real Token restart.
    assert.equal((await send(app.port, { headers: { cookie: targetCookie } })).status, 401);
    await app.tokenFiber.restart();
    assert.equal((await send(app.port, { headers: { cookie: targetCookie } })).status, 401);

    const reissuedCookie = cookiePair(await app.exchange());
    assert.ok(reissuedCookie !== targetCookie, 'authorized re-login issues a fresh credential');
    assert.equal((await send(app.port, { headers: { cookie: reissuedCookie } })).status, 200);
    assert.equal((await send(app.port, { headers: { cookie: targetCookie } })).status, 401);
  });
}
