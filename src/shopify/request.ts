// The only code that talks to Shopify's GraphQL Admin API (like storeRequest for WooCommerce).
// POST only, to one fixed URL per shop; no redirects; 10 s timeout. Shopify's error messages are never
// passed on (they can name fields and data): only the HTTP status and safe error codes.
// Measured on Shopify (API 2026-10, Dec 11, 2026): a field the app may not read comes back as null
// NEXT TO an ACCESS_DENIED error, with HTTP 200. So any "errors" in an answer drops the data entirely:
// a hidden value must never look like an empty one.
import { StoreError } from '../store/errors.js';
import type { FetchLike } from '../woo/request.js';
import { describeShopProblem } from './keys.js';
import type { ShopifyTokenSource } from './token.js';

export const SHOPIFY_API_VERSION = '2026-10';

const TIMEOUT_MS = 10_000;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
// A header value with no spaces or control characters (Shopify does not document the token format).
const TOKEN = /^[\x21-\x7e]{1,512}$/;

export type GraphqlRequest = Readonly<{
  shop: string; // subdomain only, e.g. "lumio-gateway-demo"
  token: string;
  query: string;
  variables?: Readonly<Record<string, unknown>>;
}>;

export type GraphqlAnswer = Readonly<{
  status: number;
  /** true if the answer had "errors" (a list or a string). Then data is always null. */
  hasErrors: boolean;
  /** extensions.code of each error that has a safe one, e.g. ACCESS_DENIED, THROTTLED. */
  errorCodes: readonly string[];
  /** The "data" object, only for HTTP 200 without any errors; otherwise null. */
  data: unknown;
}>;

/** https://<shop>.myshopify.com/admin/api/<version>/graphql.json. Throws for a bad shop name (our bug). */
export function graphqlUrl(shop: string): URL {
  if (describeShopProblem(shop) !== null) {
    throw new Error('Shopify request: the shop name has characters that are not allowed');
  }
  return new URL(`https://${shop}.myshopify.com/admin/api/${SHOPIFY_API_VERSION}/graphql.json`);
}

/** Returns null when no complete answer arrived (network error, timeout, a 2xx body that is not JSON). */
export async function shopifyGraphql(
  request: GraphqlRequest,
  fetchImpl: FetchLike = fetch,
): Promise<GraphqlAnswer | null> {
  const url = graphqlUrl(request.shop);
  if (!TOKEN.test(request.token)) {
    throw new Error('Shopify request: the access token is empty or has characters that are not allowed');
  }
  const { query, variables } = request;
  const body = JSON.stringify(variables === undefined ? { query } : { query, variables });

  let status: number;
  let text: string;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Shopify-Access-Token': request.token,
      },
      body,
      redirect: 'manual', // never follow a redirect with the token
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = res.status;
    text = await res.text();
  } catch {
    // No complete answer. The error is not passed on.
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A success status with a body we cannot read is not a complete answer (for a write: outcome unknown).
    if (status >= 200 && status < 300) return null;
    return Object.freeze({ status, hasErrors: true, errorCodes: Object.freeze([]), data: null });
  }

  const object = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  const errors = object !== null && 'errors' in object ? object.errors : undefined;
  const hasErrors = errors !== undefined && errors !== null && !(Array.isArray(errors) && errors.length === 0);
  const data = status === 200 && !hasErrors && object !== null && 'data' in object ? object.data : null;
  return Object.freeze({ status, hasErrors, errorCodes: Object.freeze(readErrorCodes(errors)), data });
}

function readErrorCodes(errors: unknown): string[] {
  if (!Array.isArray(errors)) return [];
  const codes: string[] = [];
  for (const error of errors) {
    if (typeof error !== 'object' || error === null || !('extensions' in error)) continue;
    const extensions = error.extensions;
    if (typeof extensions !== 'object' || extensions === null || !('code' in extensions)) continue;
    const code = extensions.code;
    if (typeof code === 'string' && ERROR_CODE.test(code) && !codes.includes(code)) codes.push(code);
  }
  return codes;
}

/**
 * For reads: the data object, or a StoreError the flows understand. Any error drops the data.
 * ACCESS_DENIED -> AUTH (never "empty"); THROTTLED -> UNAVAILABLE; any other error -> BAD_RESPONSE.
 */
export function readGraphqlDataOrThrow(answer: GraphqlAnswer | null): Record<string, unknown> {
  if (answer === null) {
    throw new StoreError('UNAVAILABLE', 'Store did not respond');
  }
  if (answer.status === 401 || answer.status === 403) {
    throw new StoreError('AUTH', 'Store rejected our credentials', answer.status);
  }
  if (answer.status !== 200) {
    throw new StoreError('UNAVAILABLE', `Store returned HTTP ${answer.status}`, answer.status);
  }
  if (answer.hasErrors) {
    if (answer.errorCodes.includes('ACCESS_DENIED')) {
      throw new StoreError('AUTH', 'Store denied access to a field', 200);
    }
    if (answer.errorCodes.includes('THROTTLED')) {
      throw new StoreError('UNAVAILABLE', 'Store is throttling requests', 200);
    }
    throw new StoreError('BAD_RESPONSE', 'Store answered with an error', 200);
  }
  const { data } = answer;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new StoreError('BAD_RESPONSE', 'Store answered without data', 200);
  }
  return data as Record<string, unknown>;
}

/**
 * One read query with a token from the source. A 401 drops that token and tries ONCE more with a new
 * one (reads only: a write is never repeated). Throws StoreError like readGraphqlDataOrThrow.
 */
export async function shopifyRead(
  options: Readonly<{ shop: string; tokens: ShopifyTokenSource; fetchImpl?: FetchLike }>,
  query: string,
  variables?: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const send = async (): Promise<GraphqlAnswer | null> => {
    const token = await options.tokens.getToken();
    const request = { shop: options.shop, token, query, ...(variables === undefined ? {} : { variables }) };
    const answer = await shopifyGraphql(request, options.fetchImpl);
    if (answer !== null && answer.status === 401) options.tokens.invalidate(token);
    return answer;
  };
  const first = await send();
  return readGraphqlDataOrThrow(first !== null && first.status === 401 ? await send() : first);
}