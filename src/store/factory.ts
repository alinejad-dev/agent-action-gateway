// The one place that decides which store adapter is built: the server's runtime and the operator
// scripts call this instead of a platform's own function.
import type { ShopifyStoreSettings, StoreSettings } from '../policy/policyFile.js';
import type { ShopifyCredentials } from '../shopify/keys.js';
import { createWooAdapter } from '../woo/adapter.js';
import type { WooKeyPair } from '../woo/keys.js';
import type { FetchLike } from '../woo/request.js';
import type { StoreAdapter } from './adapter.js';

export type StoreAdapterOptions =
  | Readonly<{
      platform: 'woocommerce';
      baseUrl: string;
      readKeys: WooKeyPair;
      writeKeys: WooKeyPair | null; // null = read-only: every action is refused without a request
      store: StoreSettings;
      fetchImpl?: FetchLike; // tests only
    }>
  | Readonly<{
      platform: 'shopify';
      credentials: ShopifyCredentials; // write app null = read-only
      store: ShopifyStoreSettings;
      fetchImpl?: FetchLike; // tests only
    }>;

export type StoreAdapterResult = { ok: true; adapter: StoreAdapter } | { ok: false; problem: string };

/** Builds the adapter for the configured platform, or says why it can't. Never sends a request. */
export function createStoreAdapter(options: StoreAdapterOptions): StoreAdapterResult {
  if (options.platform === 'shopify') {
    // Fail closed until the Shopify adapter exists: the server refuses to start instead of guessing.
    return { ok: false, problem: 'STORE_PLATFORM: the Shopify adapter is not built yet (in development)' };
  }
  const { baseUrl, readKeys, writeKeys, store, fetchImpl } = options;
  const adapter = createWooAdapter({
    baseUrl,
    readKeys,
    writeKeys,
    deliveredMetaKey: store.deliveredMetaKey,
    refundFlags: { apiRefund: store.apiRefund, apiRestock: store.apiRestock },
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
  return { ok: true, adapter };
}