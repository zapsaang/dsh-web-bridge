import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import * as bridge from '../../src/dsh/index.js';
import type { WebEntryUrl } from '../../node_modules/.pnpm/node_modules/@deepseek-ai/dsh-host-webserver/lib/types/index.js';
import { cleanup, tempDir } from '../lifecycle/helpers.js';
import { authority, probeBytes, rawProbe, readinessUpstream, token } from './readiness-wire.js';

type EntryContribution = (this: unknown, baseUrl: string, entries: WebEntryUrl[]) => void;

interface TestWebServer {
  readonly host: string;
  readonly port: number;
  readonly protocol: 'http:';
  getOrigin(): string;
}

async function startFixture(t: TestContext, contribute?: EntryContribution) {
  const dir = await tempDir();
  const socketPath = join(dir, 'bridge.sock');
  const upstream = await readinessUpstream();
  const ctx = new Context();
  t.after(async () => {
    try { await ctx.fiber.dispose(); }
    finally {
      try { await upstream.close(); }
      finally { await cleanup(dir); }
    }
  });
  const webServer: TestWebServer = {
    host: '127.0.0.1',
    port: upstream.port,
    protocol: 'http:',
    getOrigin: () => `http://127.0.0.1:${upstream.port}`,
  };
  ctx.provide('webServer', webServer);
  ctx.provide('connection', { trustedHosts: [authority] });
  if (contribute !== undefined) ctx.on('webserver/entry-url', contribute);
  const fiber = await ctx.plugin(bridge, { socketPath, authorities: [authority] });
  await fiber.await();
  return { ctx, socketPath, upstream, webServer };
}

function exchangeCount(upstream: Awaited<ReturnType<typeof readinessUpstream>>): number {
  return upstream.paths.filter(path => path.startsWith('/?token=')).length;
}

test('entry factory collects a fresh single entry on every navigation', async (t) => {
  const arrays: WebEntryUrl[][] = [];
  const bases: string[] = [];
  const subjects: unknown[] = [];
  const app = await startFixture(t, function (baseUrl, entries) {
    subjects.push(this);
    bases.push(baseUrl);
    arrays.push(entries);
    entries.push({ label: 'ignored label', url: `${baseUrl}?token=${token}`, open: false });
  });

  const first = await rawProbe(app.socketPath, probeBytes('request'));
  const expectedBase = `http://127.0.0.1:${app.upstream.port}`;
  app.webServer.getOrigin = () => `${expectedBase}/`;
  const second = await rawProbe(app.socketPath, probeBytes('request'));

  assert.match(first.toString('latin1'), /^HTTP\/1\.1 200 /);
  assert.match(second.toString('latin1'), /^HTTP\/1\.1 200 /);
  assert.equal(exchangeCount(app.upstream), 2);
  assert.equal(arrays.length, 2);
  assert.notEqual(arrays[0], arrays[1]);
  assert.deepEqual(bases, [expectedBase, `${expectedBase}/`]);
  assert.deepEqual(subjects, [app.webServer, app.webServer]);
});

test('entry factory rejects dirty getOrigin values before emitting', async (t) => {
  const cases = [
    { name: 'wrong origin', dirty: (origin: string) => origin.replace('127.0.0.1', 'localhost') },
    { name: 'non-root path', dirty: (origin: string) => `${origin}/entry` },
    { name: 'path normalizing to root', dirty: (origin: string) => `${origin}/nested/..` },
    { name: 'query', dirty: (origin: string) => `${origin}/?next=/` },
  ];
  for (const { name, dirty } of cases) {
    await t.test(name, async (t) => {
      const app = await startFixture(t);
      const cleanOrigin = `http://127.0.0.1:${app.upstream.port}`;
      let emissions = 0;
      app.ctx.on('webserver/entry-url', (_baseUrl, entries) => {
        emissions += 1;
        entries.push({ label: 'valid', url: `${cleanOrigin}/?token=${token}`, open: false });
      });
      app.webServer.getOrigin = () => dirty(cleanOrigin);

      const response = await rawProbe(app.socketPath, probeBytes('request'));

      assert.deepEqual(
        { emissions, exchanges: exchangeCount(app.upstream) },
        { emissions: 0, exchanges: 0 },
      );
      assert.match(response.toString('latin1'), /^HTTP\/1\.1 401 /);
      assert.deepEqual(app.upstream.paths, ['/']);
    });
  }
});

test('entry factory fails closed when no provider contributes an entry', async (t) => {
  const app = await startFixture(t);

  const response = await rawProbe(app.socketPath, probeBytes('request'));

  assert.match(response.toString('latin1'), /^HTTP\/1\.1 401 /);
  assert.equal(exchangeCount(app.upstream), 0);
  assert.deepEqual(app.upstream.paths, ['/']);
});

test('entry factory fails closed when providers contribute multiple entries', async (t) => {
  const app = await startFixture(t, (baseUrl, entries) => {
    entries.push(
      { label: 'first', url: `${baseUrl}?token=${token}`, open: false },
      { label: 'second', url: `${baseUrl}?token=${token}`, open: true },
    );
  });

  const response = await rawProbe(app.socketPath, probeBytes('request'));

  assert.match(response.toString('latin1'), /^HTTP\/1\.1 401 /);
  assert.equal(exchangeCount(app.upstream), 0);
  assert.deepEqual(app.upstream.paths, ['/']);
});

test('entry factory fails closed when the sole entry URL is not a string', async (t) => {
  const app = await startFixture(t);
  app.ctx.on('webserver/entry-url', (baseUrl, entries: unknown[]) => {
    entries.push({ label: 'malformed', url: new URL(`?token=${token}`, baseUrl), open: false });
  });

  const response = await rawProbe(app.socketPath, probeBytes('request'));

  assert.match(response.toString('latin1'), /^HTTP\/1\.1 401 /);
  assert.equal(exchangeCount(app.upstream), 0);
  assert.deepEqual(app.upstream.paths, ['/']);
});

test('entry factory validates and returns one captured URL string', async (t) => {
  const app = await startFixture(t);
  let reads = 0;
  app.ctx.on('webserver/entry-url', (baseUrl, entries: unknown[]) => {
    entries.push({
      label: 'changing',
      open: false,
      get url(): unknown {
        reads += 1;
        return reads === 1 ? `${baseUrl}?token=${token}` : 42;
      },
    });
  });

  const response = await rawProbe(app.socketPath, probeBytes('request'));

  assert.deepEqual(
    { reads, exchanges: exchangeCount(app.upstream), succeeded: response.toString('latin1').startsWith('HTTP/1.1 200 ') },
    { reads: 1, exchanges: 1, succeeded: true },
  );
});

test('entry factory discards an appended entry when a later listener throws synchronously', async (t) => {
  const app = await startFixture(t, (baseUrl, entries) => {
    entries.push({ label: 'partial', url: `${baseUrl}?token=${token}`, open: true });
  });
  app.ctx.on('webserver/entry-url', () => {
    throw new Error('synchronous contributor failure');
  });

  const response = await rawProbe(app.socketPath, probeBytes('request'));

  assert.match(response.toString('latin1'), /^HTTP\/1\.1 401 /);
  assert.equal(exchangeCount(app.upstream), 0);
  assert.deepEqual(app.upstream.paths, ['/']);
});

test('entry factory propagates a synchronous getOrigin failure without exchanging', async (t) => {
  const app = await startFixture(t, (baseUrl, entries) => {
    entries.push({ label: 'unused', url: `${baseUrl}?token=${token}`, open: true });
  });
  app.webServer.getOrigin = () => {
    throw new Error('listener origin unavailable');
  };

  const response = await rawProbe(app.socketPath, probeBytes('request'));

  assert.match(response.toString('latin1'), /^HTTP\/1\.1 401 /);
  assert.equal(exchangeCount(app.upstream), 0);
  assert.deepEqual(app.upstream.paths, ['/']);
});
