import type { WooKeyPair } from './keys.js';
import { readDataOrThrow, storeRequest, type FetchLike } from './request.js';

/** Where the read tools read from: the store address and the read-only key. Built once per process. */
export type WooReader = Readonly<{
  baseUrl: string;
  keys: WooKeyPair;
  fetchImpl?: FetchLike; // tests only: the store's HTTP client
}>;

/**
 * GET a WooCommerce REST v3 endpoint with the read-only key, e.g. wooGet(reader, '/orders/20').
 * Signing, the timeout, refusing redirects and safe error codes all live in storeRequest.
 * Returns `unknown` on purpose: callers must validate the shape before using it.
 * Throws StoreError: NOT_FOUND, AUTH or UNAVAILABLE (see readDataOrThrow).
 */
export async function wooGet(
  reader: WooReader,
  path: string,
  query: Record<string, string> = {},
): Promise<unknown> {
  const answer = await storeRequest(
    { baseUrl: reader.baseUrl, keys: reader.keys, method: 'GET', path, query },
    reader.fetchImpl,
  );
  return readDataOrThrow(answer);
}