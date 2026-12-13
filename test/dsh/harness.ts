import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { Context } from '@deepseek-ai/cordis';
import type { WebEntryUrl } from '../../node_modules/.pnpm/node_modules/@deepseek-ai/dsh-host-webserver/lib/types/index.js';
import { Connection, Credentials, Frontend, Token, WebApp, WebServerModule } from './dependencies.js';

export const authority = 'probe.example.test';
export const unauthorized = 'dsh web authentication required; reopen the URL printed by dsh web.\n';
export type HttpResult = {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly rawHeaders: readonly string[];
  readonly body: string;
};
export type ProbeRequest = {
  readonly path?: string;
  readonly method?: string;
  readonly headers?: OutgoingHttpHeaders;
};

export function send(port: number, input: ProbeRequest = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, agent: false,
      path: input.path ?? '/', method: input.method ?? 'GET',
      headers: { host: authority, ...input.headers }, signal: AbortSignal.timeout(5000),
    }, res => {
      const status = res.statusCode;
      if (status === undefined) {
        res.resume();
        reject(new TypeError('HTTP response status is missing'));
        return;
      }
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status, headers: res.headers, rawHeaders: res.rawHeaders, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

export function cookiePair(result: HttpResult): string {
  const cookies = result.headers['set-cookie'];
  // Boolean assertions avoid printing credentials even on a failed assertion.
  assert.ok(cookies?.length === 1, 'exchange must issue exactly one cookie');
  const pair = cookies[0]?.split(';', 1)[0];
  assert.ok(typeof pair === 'string' && pair.length > 0, 'cookie pair exists');
  return pair;
}

export async function temporaryHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'dsh-native-probes-'));
}

export class Harness implements AsyncDisposable {
  // Lifecycle operations reload through ctx.plugin()'s PromiseLike wrapper.
  // Cordis 4.0.5 wrote restart() state onto the wrapper and left the raw
  // fiber ACTIVE, reactivating consumers before async Service.init settled;
  // 4.1.0 routes restart() through ctx.fiber and awaits it. T-DSH4b pins the
  // fixed ordering, so reload() may keep using this wrapper handle.
  private constructor(
    readonly ctx: Context,
    readonly connectionFiber: Awaited<ReturnType<Context['plugin']>>,
    readonly tokenFiber: Awaited<ReturnType<Context['plugin']>>,
  ) {}

  static async start(home: string, trustedHosts: readonly string[] = [authority]): Promise<Harness> {
    const ctx = new Context();
    try {
      await ctx.plugin(Credentials.LocalCredentialProvider, {
        path: join(home, '.credentials.yaml'), dshHome: home, watch: false,
      });
      await ctx.plugin(WebServerModule.WebServer, { host: '127.0.0.1', port: 0 });
      await ctx.plugin(WebApp, {
        printUrl: false, openBrowser: false, surfaceContext: false,
      });
      const connectionFiber = await ctx.plugin({
        name: 'native-probe-connection', inject: ['credentials', 'webServer'],
        apply: (active: Context) => Connection.apply(active, { trustedHosts: [...trustedHosts] }),
      });
      const tokenFiber = await ctx.plugin(Token, { cookieMaxAgeDays: 30 });
      const fallback = ctx.registry.get(Frontend);
      assert.ok(fallback, 'shipped frontend fallback is registered');
      await Promise.all([...fallback.fibers].map(fiber => fiber.await()));
      return new Harness(ctx, connectionFiber, tokenFiber);
    } catch (error) {
      await ctx.fiber.dispose();
      throw error;
    }
  }

  get port(): number {
    const port = this.ctx.webServer.port;
    assert.ok(port !== undefined, 'web server is listening');
    return port;
  }
  entryUrl(): string {
    const entries: WebEntryUrl[] = [];
    const origin = this.ctx.webServer.getOrigin();
    this.ctx.emit(this.ctx.webServer, 'webserver/entry-url', origin, entries);
    assert.ok(entries.length === 1, 'exactly one native web entry is contributed');
    const entry = entries[0];
    assert.ok(entry !== undefined && typeof entry.label === 'string' && entry.label.length > 0
      && typeof entry.url === 'string' && entry.open === true, 'native web entry is structurally valid');
    const url = new URL(entry.url);
    assert.ok(url.origin === origin && url.pathname === '/' && url.searchParams.has('token'),
      'native web entry carries a process token on the listener origin');
    return entry.url;
  }
  token(): string {
    const token = new URL(this.entryUrl()).searchParams.get('token');
    assert.ok(token, 'process token exists');
    return token;
  }
  exchange(host = authority): Promise<HttpResult> {
    return send(this.port, { path: `/?token=${encodeURIComponent(this.token())}`, headers: { host } });
  }
  async reload(): Promise<void> {
    await this.connectionFiber.restart();
    await this.tokenFiber.restart();
    const fallback = this.ctx.registry.get(Frontend);
    assert.ok(fallback);
    await Promise.all([...fallback.fibers].map(fiber => fiber.await()));
  }
  async [Symbol.asyncDispose](): Promise<void> { await this.ctx.fiber.dispose(); }
}

export async function isolated(trustedHosts: readonly string[] = [authority]): Promise<Harness & AsyncDisposable> {
  const home = await temporaryHome();
  try {
    const harness = await Harness.start(home, trustedHosts);
    const dispose = harness[Symbol.asyncDispose].bind(harness);
    harness[Symbol.asyncDispose] = async () => {
      try { await dispose(); }
      finally { await rm(home, { recursive: true, force: true }); }
    };
    return harness;
  } catch (error) {
    await rm(home, { recursive: true, force: true });
    throw error;
  }
}
