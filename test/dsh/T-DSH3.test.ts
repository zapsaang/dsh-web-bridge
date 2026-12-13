import assert from 'node:assert/strict';
import { access, lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import * as bridge from '../../src/dsh/index.js';
import { cleanup, poll, tempDir } from '../lifecycle/helpers.js';
import { authority, isolated, send } from './harness.js';

function errorCode(error: unknown): string | undefined {
  let current = error;
  while (current instanceof Error) {
    const code = (current as Error & { code?: string }).code;
    if (code) return code;
    current = current.cause;
  }
  return undefined;
}

async function assemble(host: string, port: number, socketPath: string): Promise<Context> {
  const ctx = new Context();
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  ctx.provide('webServer', { host, port, protocol: 'http:', getOrigin: () => `http://${urlHost}:${port}` });
  ctx.provide('connection', { trustedHosts: ['dsh.example.com'] });
  await ctx.plugin(bridge, { socketPath, authorities: ['dsh.example.com'] });
  return ctx;
}

const LOCK_MARKER = 'pre-existing lock; startup guards must not touch it\n';

async function assertStartupRejected(options: {
  readonly ctx: Context;
  readonly socketPath: string;
  readonly expectedCode: string;
  readonly authorities?: string[];
  readonly preexistingLock?: boolean;
}): Promise<void> {
  const lockPath = `${options.socketPath}.lock`;
  const before = options.preexistingLock
    ? await writeFile(lockPath, LOCK_MARKER, { mode: 0o600 }).then(() => lstat(lockPath))
    : undefined;
  await assert.rejects(
    async () => options.ctx.plugin(bridge, {
      socketPath: options.socketPath,
      authorities: options.authorities ?? ['dsh.example.com'],
    }),
    (error: unknown) => errorCode(error) === options.expectedCode,
  );
  await assert.rejects(lstat(options.socketPath), /ENOENT/, 'guard trips before socket creation');
  if (before === undefined) {
    await assert.rejects(lstat(lockPath), /ENOENT/, 'guard trips before lock creation');
    return;
  }
  const after = await lstat(lockPath);
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mode, before.mode);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(await readFile(lockPath, 'utf8'), LOCK_MARKER, 'pre-existing lock remains byte-identical');
}

test('T-DSH3a: non-loopback webServer host fails closed without creating or mutating a lease', async (t) => {
  for (const preexistingLock of [false, true]) {
    const dir = await tempDir();
    t.after(() => cleanup(dir));
    const socketPath = join(dir, 'bridge.sock');
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    ctx.provide('webServer', { host: '0.0.0.0', port: 18777, protocol: 'http:', getOrigin: () => 'http://0.0.0.0:18777' });
    ctx.provide('connection', { trustedHosts: [] });

    await assertStartupRejected({ ctx, socketPath, expectedCode: 'ERR_BRIDGE_LOOPBACK_GUARD', preexistingLock });
  }
});

test('T-DSH3b: invalid bound port boundaries fail closed without creating or mutating a lease', async (t) => {
  for (const port of [-1, 0, 1.5, 65536, Number.NaN]) {
    for (const preexistingLock of [false, true]) {
      const dir = await tempDir();
      t.after(() => cleanup(dir));
      const socketPath = join(dir, 'bridge.sock');
      const ctx = new Context();
      t.after(() => ctx.fiber.dispose());
      ctx.provide('webServer', { host: '127.0.0.1', port, protocol: 'http:', getOrigin: () => `http://127.0.0.1:${port}` });
      ctx.provide('connection', { trustedHosts: [] });

      await assertStartupRejected({ ctx, socketPath, expectedCode: 'ERR_BRIDGE_LOOPBACK_GUARD', preexistingLock });
    }
  }
});

for (const [name, webServer] of [
  ['TLS listener', { host: '127.0.0.1', port: 18777, protocol: 'https:', getOrigin: () => 'https://127.0.0.1:18777' }],
  ['missing listener protocol', { host: '127.0.0.1', port: 18777, getOrigin: () => 'http://127.0.0.1:18777' }],
] as const) {
  test(`T-DSH3 protocol guard: ${name} fails before socket or lock mutation`, async (t) => {
    for (const preexistingLock of [false, true]) {
      const dir = await tempDir();
      t.after(() => cleanup(dir));
      const socketPath = join(dir, 'bridge.sock');
      const ctx = new Context();
      t.after(() => ctx.fiber.dispose());
      ctx.provide('webServer', webServer);
      ctx.provide('connection', { trustedHosts: ['dsh.example.com'] });

      await assertStartupRejected({ ctx, socketPath, expectedCode: 'ERR_BRIDGE_LOOPBACK_GUARD', preexistingLock });
    }
  });
}

for (const fixture of [
  { name: 'missing trustedHosts', connection: {}, authorities: ['dsh.example.com'] },
  { name: 'non-array trustedHosts', connection: { trustedHosts: 'dsh.example.com' }, authorities: ['dsh.example.com'] },
  { name: 'non-string trustedHosts entry', connection: { trustedHosts: ['dsh.example.com', 42] }, authorities: ['dsh.example.com'] },
  {
    name: 'wrong trusted-host port',
    connection: { trustedHosts: ['dsh.example.com:8443'] },
    authorities: ['dsh.example.com:9443'],
  },
]) {
  test(`T-DSH3 trust guard: ${fixture.name} fails before socket or lock mutation`, async (t) => {
    for (const preexistingLock of [false, true]) {
      const dir = await tempDir();
      t.after(() => cleanup(dir));
      const socketPath = join(dir, 'bridge.sock');
      const ctx = new Context();
      t.after(() => ctx.fiber.dispose());
      ctx.provide('webServer', {
        host: '127.0.0.1', port: 18777, protocol: 'http:', getOrigin: () => 'http://127.0.0.1:18777',
      });
      ctx.provide('connection', fixture.connection);

      await assertStartupRejected({
        ctx,
        socketPath,
        authorities: fixture.authorities,
        expectedCode: 'ERR_BRIDGE_AUTHORITY_TRUST',
        preexistingLock,
      });
    }
  });
}

test('T-DSH3c: loopback host with a valid bound port passes and binds the UDS', async (t) => {
  const dir = await tempDir();
  t.after(() => cleanup(dir));
  const socketPath = join(dir, 'bridge.sock');
  const ctx = await assemble('127.0.0.1', 18777, socketPath);
  await poll(async () => access(socketPath).then(() => true, () => false));
  await ctx.fiber.dispose();
  await assert.rejects(access(socketPath), /ENOENT/, 'UDS removed after plugin dispose');
});

test('T-DSH3c-ipv6: IPv6 loopback host ::1 and localhost pass loopback guard and bind the UDS', async (t) => {
  for (const host of ['::1', '[::1]', 'localhost']) {
    const dir = await tempDir();
    t.after(() => cleanup(dir));
    const socketPath = join(dir, 'bridge.sock');
    const ctx = await assemble(host, 18778, socketPath);
    await poll(async () => access(socketPath).then(() => true, () => false));
    await ctx.fiber.dispose();
    await assert.rejects(access(socketPath), /ENOENT/);
  }
});

test('T-DSH3a-ipv6: non-loopback IPv6 host fails closed without creating a UDS', async (t) => {
  for (const host of ['::', '2001:db8::1']) {
    const dir = await tempDir();
    t.after(() => cleanup(dir));
    const socketPath = join(dir, 'bridge.sock');
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    const urlHost = host.includes(':') ? `[${host}]` : host;
    ctx.provide('webServer', { host, port: 18779, protocol: 'http:', getOrigin: () => `http://${urlHost}:18779` });
    ctx.provide('connection', { trustedHosts: [] });

    await assert.rejects(
      async () => ctx.plugin(bridge, { socketPath, authorities: ['dsh.example.com'] }),
      (error: unknown) => errorCode(error) === 'ERR_BRIDGE_LOOPBACK_GUARD',
    );
    await assert.rejects(access(socketPath), /ENOENT/);
  }
});

test('T-DSH3d: the real rc connection trustedHosts satisfies the authority cross-check', async (t) => {
  // Given a real pinned DSH tree whose Connection holds the authority list
  await using app = await isolated();
  const dir = await tempDir();
  t.after(() => cleanup(dir));
  const socketPath = join(dir, 'bridge.sock');
  // When the bridge loads against that live service rather than a stub
  const fiber = await app.ctx.plugin(bridge, { socketPath, authorities: [authority] });
  await fiber.await();
  // Then the cross-check passes and readiness implies a real bound UDS
  await poll(async () => access(socketPath).then(() => true, () => false));
  await fiber.dispose();
  await assert.rejects(access(socketPath), /ENOENT/);
});

test('T-DSH3e: a real rc connection without the authority fails closed before binding', async (t) => {
  // Given a real DSH tree whose Connection lists no deployment authorities
  await using app = await isolated([]);
  const dir = await tempDir();
  t.after(() => cleanup(dir));
  const socketPath = join(dir, 'bridge.sock');
  // When / Then
  await assert.rejects(
    async () => app.ctx.plugin(bridge, { socketPath, authorities: [authority] }),
    (error: unknown) => errorCode(error) === 'ERR_BRIDGE_AUTHORITY_TRUST',
  );
  await assert.rejects(access(socketPath), /ENOENT/, 'no UDS created when the cross-check trips');
});

test('T-DSH3f: a port-bearing authority and trusted entry pass the cross-check and the native fence', async (t) => {
  // Given a real pinned DSH tree whose Connection trusts the exact port
  await using app = await isolated([`${authority}:8443`]);
  const dir = await tempDir();
  t.after(() => cleanup(dir));
  const socketPath = join(dir, 'bridge.sock');
  app.ctx.connection.fetch.register({
    path: '/api/native-probe', methods: ['GET'], requestBody: 'buffered',
    fetch: async () => new Response('native-admitted'),
  });
  // When the bridge loads with the same port-bearing authority
  const fiber = await app.ctx.plugin(bridge, { socketPath, authorities: [`${authority}:8443`] });
  await fiber.await();
  await poll(async () => access(socketPath).then(() => true, () => false));
  // Then the native fence admits the port-bearing Host (401 only because no cookie is sent)
  const response = await send(app.port, { path: '/api/native-probe', headers: { host: `${authority}:8443` } });
  assert.equal(response.status, 401);
  await fiber.dispose();
});

test('T-DSH3g: a loopback authority needs no trustedHosts entry and the native fence admits its Host', async (t) => {
  // Given a real pinned DSH tree with an empty deployment authority list
  await using app = await isolated([]);
  const dir = await tempDir();
  t.after(() => cleanup(dir));
  const socketPath = join(dir, 'bridge.sock');
  app.ctx.connection.fetch.register({
    path: '/api/native-probe', methods: ['GET'], requestBody: 'buffered',
    fetch: async () => new Response('native-admitted'),
  });
  // When the bridge is configured for a loopback authority (D5: no trust entry needed)
  const fiber = await app.ctx.plugin(bridge, { socketPath, authorities: ['localhost:8080'] });
  await fiber.await();
  await poll(async () => access(socketPath).then(() => true, () => false));
  // Then DSH's own loopback fence admits the Host without a trustedHosts entry
  const response = await send(app.port, { path: '/api/native-probe', headers: { host: 'localhost:8080' } });
  assert.equal(response.status, 401);
  await fiber.dispose();
});

test('T-DSH3h: a port-specific real trusted entry cannot cover a port-less authority', async (t) => {
  // Given a real pinned DSH tree that trusts only the explicit port
  await using app = await isolated([`${authority}:8443`]);
  const dir = await tempDir();
  t.after(() => cleanup(dir));
  const socketPath = join(dir, 'bridge.sock');
  // When / Then a port-less authority still fails closed before binding
  await assert.rejects(
    async () => app.ctx.plugin(bridge, { socketPath, authorities: [authority] }),
    (error: unknown) => errorCode(error) === 'ERR_BRIDGE_AUTHORITY_TRUST',
  );
  await assert.rejects(access(socketPath), /ENOENT/);
});
