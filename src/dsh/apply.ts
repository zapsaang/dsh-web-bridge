import type { Context } from '@deepseek-ai/cordis';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Config } from './index.js';
import { BridgeAuthorityTrustError, BridgeLoopbackGuardError, BridgeNotImplementedError } from './errors.js';
import { acquire, cancelled, type LeaseIo, type SocketLease } from '../lib/socket.js';
import { isAuthorityTrusted, isLoopbackHost, parseAuthority } from '../lib/authority.js';
import { handleCheckContinue, handleRequest, handleUpgrade, redactLogContext, type BridgeRuntime } from '../lib/bridge.js';

interface WebEntryUrl {
  readonly label: string;
  readonly url: string;
  readonly open: boolean;
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'webserver/entry-url'(baseUrl: string, entries: WebEntryUrl[]): void;
  }
}

export interface BridgeLogger {
  readonly error: (message: string, context?: unknown) => void;
}

// As of dsh 0.2.1-rc.2 the web-runtime row no longer owns trustedHosts: the
// connection row is the one that applies the Host/Origin fence and holds the
// active authority list. The field is private to HostConnectionService, so this
// check reads it structurally (like the previous webRuntime.trustedHosts
// anchor) and fails closed when it is absent or not a string list.
function readTrustedHosts(ctx: Context): readonly string[] {
  const value: unknown = ctx.get('connection');
  if (typeof value !== 'object' || value === null || !('trustedHosts' in value)) throw new BridgeAuthorityTrustError();
  const trusted: unknown = value.trustedHosts;
  if (!Array.isArray(trusted) || !trusted.every((entry: unknown): entry is string => typeof entry === 'string')) {
    throw new BridgeAuthorityTrustError();
  }
  return trusted;
}

// Mirror the /api Host fence: loopback names and the listener bind address are
// accepted by DSH without a trustedHosts entry; everything else must be covered
// by an entry that DSH would also accept for this authority (bare name matches
// any port, host:port is exact). Fails closed before any socket is created.
function assertAuthorityTrust(ctx: Context, authorities: readonly string[], bindHost: string): void {
  const trusted = readTrustedHosts(ctx);
  for (const candidate of authorities) {
    const authority = parseAuthority(candidate);
    if (authority === undefined || !isAuthorityTrusted(authority, trusted, bindHost)) {
      throw new BridgeAuthorityTrustError();
    }
  }
}

function entryUrlFactory(ctx: Context): (baseUrl: string) => string {
  return (listenerBase: string): string => {
    const value: unknown = ctx.get('webServer');
    if (typeof value !== 'object' || value === null || !('getOrigin' in value) || typeof value.getOrigin !== 'function') {
      throw new BridgeNotImplementedError();
    }
    const baseUrl: unknown = value.getOrigin.call(value);
    if (typeof baseUrl !== 'string') throw new BridgeNotImplementedError();
    const listener = new URL(listenerBase);
    const rawOrigin = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
    if (rawOrigin !== listener.origin && !(listener.port === '' && rawOrigin === `${listener.origin}:80`)) {
      throw new BridgeNotImplementedError();
    }
    const entries: WebEntryUrl[] = [];
    ctx.emit(value, 'webserver/entry-url', baseUrl, entries);
    const entry = entries[0];
    if (entries.length !== 1 || entry === undefined) throw new BridgeNotImplementedError();
    const entryUrl: unknown = entry.url;
    if (typeof entryUrl !== 'string') throw new BridgeNotImplementedError();
    return entryUrl;
  };
}

function webServerBinding(ctx: Context): { readonly host: string; readonly port: number } {
  const value: unknown = ctx.get('webServer');
  if (typeof value !== 'object' || value === null || !('host' in value) || !('port' in value) || !('protocol' in value)) {
    throw new BridgeLoopbackGuardError();
  }
  const { host, port, protocol } = value;
  if (typeof host !== 'string' || !isLoopbackHost(host) || typeof port !== 'number'
    || !Number.isInteger(port) || port < 1 || port > 65535 || protocol !== 'http:') {
    throw new BridgeLoopbackGuardError();
  }
  return { host, port };
}

export function makeApply(dependencies: {
  readonly io: LeaseIo;
  readonly createServer: () => Server;
  readonly logger?: BridgeLogger;
}): (ctx: Context, config: Config) => Promise<() => Promise<void>> {
  const logger: BridgeLogger = dependencies.logger ?? {
    error: (message: string, context?: unknown): void => {
      if (context !== undefined) console.error(message, context);
      else console.error(message);
    },
  };
  return async (ctx, config) => {
    const binding = webServerBinding(ctx);
    assertAuthorityTrust(ctx, config.authorities, binding.host);
    const server = dependencies.createServer();
    const controller = new AbortController();
    let ready = false;
    let lease: SocketLease | undefined;
    let disposal: Promise<void> | undefined;
    const invalidate = (): void => { ready = false; controller.abort(); };
    const cleanup = (): Promise<void> => {
      invalidate();
      // A failed/pending acquire owns its own shutdown; only cache an acquired lease's disposal.
      if (lease === undefined) return Promise.resolve();
      disposal ??= lease.dispose();
      return disposal;
    };
    ctx.on('internal/plugin', (fiber) => {
      if (fiber === ctx.fiber && fiber.uid === null) invalidate();
    });
    ctx.effect(() => cleanup);
    const runtime: BridgeRuntime = {
      endpoint: { host: binding.host, port: binding.port, entryUrl: entryUrlFactory(ctx) },
      authorities: config.authorities,
      signal: controller.signal,
    };
    const destroy = (request: IncomingMessage, response: ServerResponse): void => {
      request.destroy();
      response.destroy();
    };
    const logError = (event: 'request' | 'checkContinue' | 'checkExpectation' | 'upgrade', error: unknown): void => {
      const redacted = redactLogContext(error);
      logger.error(`[dsh-web-bridge] Top-level ${event} handler failed: ${redacted}`, {
        event,
        error: redacted,
      });
    };
    server.on('request', (request: IncomingMessage, response: ServerResponse) => {
      if (!ready) { request.socket.destroy(); return; }
      void handleRequest(request, response, runtime).catch((error) => {
        logError('request', error);
        destroy(request, response);
      });
    });
    server.on('checkContinue', (request: IncomingMessage, response: ServerResponse) => {
      if (!ready) { request.socket.destroy(); return; }
      void handleCheckContinue(request, response, runtime).catch((error) => {
        logError('checkContinue', error);
        destroy(request, response);
      });
    });
    server.on('checkExpectation', (request: IncomingMessage, response: ServerResponse) => {
      if (!ready) { request.socket.destroy(); return; }
      void handleRequest(request, response, runtime).catch((error) => {
        logError('checkExpectation', error);
        destroy(request, response);
      });
    });
    server.on('upgrade', (request: IncomingMessage, socket, head: Buffer) => {
      if (!ready) { socket.destroy(); return; }
      try { handleUpgrade(request, socket, head, runtime); }
      catch (error) {
        logError('upgrade', error);
        socket.destroy();
      }
    });
    lease = await acquire(config.socketPath, server, controller.signal, dependencies.io, config.socketAccess);
    if (controller.signal.aborted || ctx.fiber.uid === null) {
      await cleanup();
      throw cancelled();
    }
    ready = true;
    return cleanup;
  };
}
