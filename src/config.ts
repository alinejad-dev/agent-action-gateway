import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as z from 'zod/v4';
import type { RuntimeOptions } from './runtime.js';
import { resolveShopifyCredentials } from './shopify/keys.js';
import type { StoreConnection } from './store/factory.js';
import { resolveStorePlatform } from './store/platform.js';
import { resolveWriteKeys, type WooKeyPair } from './woo/keys.js';

// Load .env from the project root (not the current working directory),
// because MCP clients like Claude Desktop may start the server from another folder.
const envPath = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

function stop(problems: readonly string[]): never {
  console.error('Invalid configuration. Check your .env file:');
  for (const problem of problems) {
    // The problem text names the variable and the rule, never the value (it may be a secret).
    console.error(`  - ${problem}`);
  }
  process.exit(1);
}

// STORE_PLATFORM missing or empty = woocommerce: an existing .env keeps working unchanged.
const platform = resolveStorePlatform(process.env);
if (!platform.ok) {
  stop([platform.problem]);
}

export const storePlatform = platform.platform;

const EnvSchema = z.object({
  WOO_BASE_URL: z.url(),
  WOO_CONSUMER_KEY: z.string().startsWith('ck_'),
  WOO_CONSUMER_SECRET: z.string().startsWith('cs_'),
});

export type WooConfig = z.infer<typeof EnvSchema>;

type WooSetup = { config: WooConfig; writeKeys: WooKeyPair | null; connection: StoreConnection };

function wooConnection(): WooSetup {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    // Only the variable name and the rule, never the value.
    stop(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));
  }
  // Optional second key with Read/Write permissions, used only by action tools
  // (least privilege: read tools keep the read-only key above).
  // Both variables empty or missing = read-only setup: the server still starts.
  const writeKeys = resolveWriteKeys(process.env);
  if (!writeKeys.ok) {
    stop(writeKeys.problems);
  }
  const config = parsed.data;
  return {
    config,
    writeKeys: writeKeys.keys,
    connection: Object.freeze({
      platform: 'woocommerce',
      baseUrl: config.WOO_BASE_URL,
      readKeys: Object.freeze({ key: config.WOO_CONSUMER_KEY, secret: config.WOO_CONSUMER_SECRET }),
      // null when no write key is configured. Code that needs it must handle null (fail closed).
      writeKeys: writeKeys.keys,
    }),
  };
}

function shopifyConnection(): StoreConnection {
  // The WooCommerce variables are ignored on Shopify. The read app is required (like the read key);
  // without the write app the action tools are off.
  const result = resolveShopifyCredentials(process.env);
  if (!result.ok) {
    stop(result.problems);
  }
  const credentials = result.credentials;
  if (credentials === null || credentials.read === null) {
    stop([
      'STORE_PLATFORM is shopify, so SHOPIFY_SHOP and the read app (SHOPIFY_READ_CLIENT_ID and ' +
        'SHOPIFY_READ_CLIENT_SECRET) are required. Set them with "npm run shopify-keys:set-read".',
    ]);
  }
  return Object.freeze({ platform: 'shopify', credentials });
}

const woo = storePlatform === 'woocommerce' ? wooConnection() : null;

/** The store this installation talks to (WooCommerce keys or Shopify apps). No value is ever printed. */
export const storeConnection: StoreConnection = woo === null ? shopifyConnection() : woo.connection;

/** One line for stderr at start-up: which store, without any secret. */
export const storeLabel =
  storeConnection.platform === 'woocommerce'
    ? `WooCommerce store: ${storeConnection.baseUrl}`
    : `Shopify store: ${storeConnection.credentials.shop}.myshopify.com`;

/**
 * For the WooCommerce-only scripts (check-woo, woo:selftest): the WooCommerce settings and the
 * write key (null if not configured), or a clear stop when STORE_PLATFORM is shopify.
 */
export function requireWoo(script: string): Readonly<{ config: WooConfig; writeKeys: WooKeyPair | null }> {
  if (woo === null) {
    console.error(`${script} is for WooCommerce only, but STORE_PLATFORM is ${storePlatform}. Nothing was done.`);
    process.exit(1);
  }
  return { config: woo.config, writeKeys: woo.writeKeys };
}

// What both entry points (stdio and HTTP) pass to startRuntime, built in one place.
export const runtimeOptions: RuntimeOptions = Object.freeze({
  store: storeConnection,
  env: process.env,
});