// The one place that decides which store adapter is built: the server's runtime and the operator
// scripts call this instead of a platform's own function.
import type { PlatformPolicy, ShopifyStoreSettings, StoreSettings } from '../policy/policyFile.js';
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

/** How to reach the store: WooCommerce keys, or the Shopify shop and its two apps (from .env). */
export type StoreConnection =
  | Readonly<{ platform: 'woocommerce'; baseUrl: string; readKeys: WooKeyPair; writeKeys: WooKeyPair | null }>
  | Readonly<{ platform: 'shopify'; credentials: ShopifyCredentials }>;

/**
 * The adapter options for this connection and its platform's policy file. readOnly drops the write key
 * (or the write app), so an operator script physically cannot change the store.
 */
export function storeAdapterOptions(
  connection: StoreConnection,
  loaded: PlatformPolicy,
  settings: Readonly<{ readOnly: boolean; fetchImpl?: FetchLike }>,
): StoreAdapterOptions {
  const test = settings.fetchImpl === undefined ? {} : { fetchImpl: settings.fetchImpl };
  if (connection.platform === 'woocommerce' && loaded.platform === 'woocommerce') {
    const { baseUrl, readKeys } = connection;
    const writeKeys = settings.readOnly ? null : connection.writeKeys;
    return { platform: 'woocommerce', baseUrl, readKeys, writeKeys, store: loaded.policy.store, ...test };
  }
  if (connection.platform === 'shopify' && loaded.platform === 'shopify') {
    const credentials = settings.readOnly ? { ...connection.credentials, write: null } : connection.credentials;
    return { platform: 'shopify', credentials, store: loaded.policy.store, ...test };
  }
  // Our bug, never a configuration error: the policy file is always loaded for the connection's platform.
  throw new Error('store adapter: the policy file belongs to another platform');
}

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