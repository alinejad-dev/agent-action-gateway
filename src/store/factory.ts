// The one place that decides which store adapter is built: the server's runtime and the operator
// scripts call this instead of a platform's own function.
import type { PlatformPolicy, ShopifyStoreSettings, StoreSettings } from '../policy/policyFile.js';
import { createShopifyAdapter } from '../shopify/adapter.js';
import type { ShopifyCredentials } from '../shopify/keys.js';
import { createTokenSource } from '../shopify/token.js';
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
      timeZone: string; // the refund policy's time zone: the delivery date is the calendar date there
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
    const timeZone = loaded.policy.refund.timeZone;
    return { platform: 'shopify', credentials, store: loaded.policy.store, timeZone, ...test };
  }
  // Our bug, never a configuration error: the policy file is always loaded for the connection's platform.
  throw new Error('store adapter: the policy file belongs to another platform');
}

/** Builds the adapter for the configured platform, or says why it can't. Never sends a request. */
export function createStoreAdapter(options: StoreAdapterOptions): StoreAdapterResult {
  if (options.platform === 'shopify') {
    return createShopify(options);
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

/**
 * One token source per app, kept for the life of the process (tokens live in memory only). The read app
 * serves every read; the write app exists only when it is configured and the caller is not read-only.
 */
function createShopify(options: Extract<StoreAdapterOptions, { platform: 'shopify' }>): StoreAdapterResult {
  const { credentials, timeZone, fetchImpl } = options;
  const { shop, read, write } = credentials;
  if (read === null) {
    // config.ts already stops without the read app; a script that gets here must not guess.
    return { ok: false, problem: 'SHOPIFY_READ_CLIENT_ID and SHOPIFY_READ_CLIENT_SECRET: the read app is required' };
  }
  const test = fetchImpl === undefined ? {} : { fetchImpl };
  const adapter = createShopifyAdapter({
    shop,
    readTokens: createTokenSource({ shop, client: read, ...test }),
    writeTokens: write === null ? null : createTokenSource({ shop, client: write, ...test }),
    timeZone,
    ...test,
  });
  return { ok: true, adapter };
}