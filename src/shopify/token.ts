// Access tokens for one Shopify app (client credentials grant), kept in memory only, never in a file.
// Measured on Shopify (Dec 11, 2026): while a token is valid, a new request returns the SAME token with a
// lower expires_in, so all processes using the app share it and none invalidates another's.
// Rules: the expiry comes only from each answer's expires_in (never assumed to be 24 h); a cached token
// is used until 60 s before it expires; an answer with 15 s or less left is not used (try again later),
// so every request, also a write, goes out with a token that has more than 15 s left (timeout: 10 s).
import { StoreError } from '../store/errors.js';
import type { FetchLike } from '../woo/request.js';
import type { ShopifyClient } from './keys.js';

const TIMEOUT_MS = 10_000;
const REUSE_MARGIN_MS = 60_000;
const MIN_FRESH_SECONDS = 15;
const TOKEN = /^[\x21-\x7e]{16,512}$/;

export type ShopifyTokenSource = Readonly<{
  /** A token with more than 15 s left. Throws StoreError: AUTH, UNAVAILABLE or BAD_RESPONSE. */
  getToken(): Promise<string>;
  /** Forget this token (after Shopify answered 401 for it). A newer token is kept. */
  invalidate(token: string): void;
}>;

export type TokenSourceOptions = Readonly<{
  shop: string; // subdomain only; checked by the caller (resolveShopifyCredentials)
  client: ShopifyClient;
  fetchImpl?: FetchLike; // tests only
  now?: () => number; // tests only: milliseconds
}>;

export function createTokenSource(options: TokenSourceOptions): ShopifyTokenSource {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const url = new URL(`https://${options.shop}.myshopify.com/admin/oauth/access_token`);
  let cached: { token: string; expiresAt: number } | null = null;
  let inFlight: Promise<string> | null = null;

  async function request(): Promise<string> {
    const sentAt = now(); // the expiry counts from when we asked, never from when the answer arrived
    let status: number;
    let text: string;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: options.client.clientId,
          client_secret: options.client.clientSecret,
        }).toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      text = await res.text();
    } catch {
      throw new StoreError('UNAVAILABLE', 'Store did not answer the token request');
    }
    if (status === 400 || status === 401 || status === 403) {
      throw new StoreError('AUTH', 'Store refused the app credentials', status);
    }
    if (status !== 200) {
      throw new StoreError('UNAVAILABLE', `Store returned HTTP ${status} for the token request`, status);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new StoreError('BAD_RESPONSE', 'Store answered the token request without JSON', 200);
    }
    const object = typeof json === 'object' && json !== null ? json : {};
    const token = 'access_token' in object ? object.access_token : null;
    const expiresIn = 'expires_in' in object ? object.expires_in : null;
    const tokenOk = typeof token === 'string' && TOKEN.test(token);
    if (!tokenOk || typeof expiresIn !== 'number' || !Number.isInteger(expiresIn)) {
      throw new StoreError('BAD_RESPONSE', 'Store answered the token request in an unexpected shape', 200);
    }
    if (expiresIn <= MIN_FRESH_SECONDS) {
      throw new StoreError('UNAVAILABLE', 'Store gave a token that is about to expire: try again shortly', 200);
    }
    cached = { token, expiresAt: sentAt + expiresIn * 1000 };
    return token;
  }

  return Object.freeze({
    getToken(): Promise<string> {
      if (cached !== null && cached.expiresAt - REUSE_MARGIN_MS > now()) {
        return Promise.resolve(cached.token);
      }
      // Callers at the same moment share one token request.
      inFlight ??= request().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
    invalidate(token: string): void {
      if (cached !== null && cached.token === token) cached = null;
    },
  });
}