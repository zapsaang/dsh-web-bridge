import { request as openExchange } from 'node:http';
import { performance } from 'node:perf_hooks';
import { validateExchangeSetCookie } from './cookie.js';
import { rawHeaderValues } from './headers.js';

/** §8.3 pinned exchange budget; hard TOTAL deadline from before the URL factory call (§6). */
export const EXCHANGE_TIMEOUT = 2_000;

/** RFC 3986 / RFC 9110: valid URI-reference without control characters or whitespace. */
export function isValidUriReference(value: string): boolean {
  if (value.length === 0 || [...value].some(character => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)) {
    return false;
  }
  try {
    new URL(value, 'http://127.0.0.1/');
    return true;
  } catch {
    return false;
  }
}

export interface ExchangeEndpoint {
  readonly host?: string | undefined;
  readonly port: number;
  readonly entryUrl: (baseUrl: string) => string;
}

export type ExchangeFailureCode = 'factory' | 'status' | 'cookie' | 'transport' | 'timeout';

export type ExchangeResult =
  | { readonly kind: 'success'; readonly setCookie: string }
  | { readonly kind: 'failure'; readonly code: ExchangeFailureCode }
  | { readonly kind: 'cancelled' };

export interface ExchangeInput {
  readonly endpoint: ExchangeEndpoint;
  /** Browser Host wire value, forwarded untouched (§6.2, I5). */
  readonly rawAuthority: string;
  readonly signal: AbortSignal;
  readonly timeout?: number;
}

/**
 * One isolated internal token exchange (§6): a fresh process-token URL from the
 * factory, a single `GET /?token=<t>` over an `agent:false` loopback connection
 * carrying only the browser's raw Host, and strict §6 response validation. The
 * token never enters logs or error details: failures are fixed codes only.
 */
export function exchange(input: ExchangeInput): Promise<ExchangeResult> {
  if (input.signal.aborted) return Promise.resolve({ kind: 'cancelled' });
  const timeout = input.timeout ?? EXCHANGE_TIMEOUT;
  const startedAt = performance.now();
  const budgetExpired = (): boolean => performance.now() - startedAt >= timeout;
  const deadline = AbortSignal.timeout(timeout);
  const combined = AbortSignal.any([input.signal, deadline]);
  const host = input.endpoint.host ?? '127.0.0.1';
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const connectHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  let path: string;
  try {
    const listenerBase = new URL(`http://${urlHost}:${input.endpoint.port}/`);
    const url = new URL(input.endpoint.entryUrl(listenerBase.href));
    const token = url.searchParams.get('token');
    if (url.origin !== listenerBase.origin || url.pathname !== '/' || url.username !== '' || url.password !== ''
      || url.href.includes('#') || url.searchParams.size !== 1 || token === null || token.length === 0) {
      return Promise.resolve({ kind: 'failure', code: 'factory' });
    }
    path = `/?token=${encodeURIComponent(token)}`;
  } catch {
    return Promise.resolve({ kind: 'failure', code: 'factory' });
  }
  if (budgetExpired()) {
    return Promise.resolve({ kind: 'failure', code: 'timeout' });
  }
  return new Promise<ExchangeResult>((resolve) => {
    let settled = false;
    const settle = (result: ExchangeResult): void => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    const request = openExchange({
      host: connectHost,
      port: input.endpoint.port,
      method: 'GET',
      path,
      headers: { Host: input.rawAuthority },
      setHost: false,
      agent: false,
      signal: combined,
    });
    request.on('response', (exchangeResponse) => {
      const locations = rawHeaderValues(exchangeResponse.rawHeaders, 'location');
      const cacheControls = rawHeaderValues(exchangeResponse.rawHeaders, 'cache-control');
      const referrerPolicies = rawHeaderValues(exchangeResponse.rawHeaders, 'referrer-policy');
      const setCookie = validateExchangeSetCookie(exchangeResponse.rawHeaders);
      exchangeResponse.destroy();
      const location = locations[0];
      const headValid = exchangeResponse.statusCode === 303 &&
        locations.length === 1 && location !== undefined && isValidUriReference(location) &&
        cacheControls.length === 1 && cacheControls[0] === 'no-store' &&
        referrerPolicies.length === 1 && referrerPolicies[0] === 'no-referrer';
      if (!headValid) {
        settle({ kind: 'failure', code: 'status' });
      } else if (setCookie === undefined) {
        settle({ kind: 'failure', code: 'cookie' });
      } else if (budgetExpired()) {
        settle({ kind: 'failure', code: 'timeout' });
      } else {
        settle({ kind: 'success', setCookie });
      }
    });
    request.on('error', () => {
      if (input.signal.aborted) settle({ kind: 'cancelled' });
      else if (deadline.aborted) settle({ kind: 'failure', code: 'timeout' });
      else settle({ kind: 'failure', code: 'transport' });
    });
    request.end();
  });
}
