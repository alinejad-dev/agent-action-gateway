// Everything the server builds once per process, shared by the stdio and the HTTP entry point:
// the policy, the store adapter and the database pool. createServer runs once per HTTP request,
// so none of this may be created there. This file does not import config.ts (which reads .env and
// exits): the entry points pass the values in, so createRuntime is testable without a .env file.
import type { CancelFlowDeps } from './actions/cancelFlow.js';
import type { Actor, RefundFlowDeps } from './actions/refundFlow.js';
import { createPool, resolveDbSettings, type DbSettings, type DbSettingsResult } from './db/dbSettings.js';
import {
  loadPlatformPolicy,
  POLICY_FILES,
  PolicyFileError,
  type LoadedPolicy,
  type PlatformPolicy,
  type ShopifyLoadedPolicy,
} from './policy/policyFile.js';
import {
  createStoreAdapter,
  storeAdapterOptions,
  type StoreAdapterOptions,
  type StoreAdapterResult,
  type StoreConnection,
} from './store/factory.js';
import type { CancelToolDeps } from './tools/cancelOrder.js';
import type { RefundToolDeps } from './tools/requestRefund.js';
import type { WooReader } from './woo/client.js';
import type { FetchLike } from './woo/request.js';

/** Whether the action tools can be offered. They need write access to the store AND the database. */
export type ActionSetup =
  | { state: 'enabled'; settings: DbSettings }
  | { state: 'off'; reason: string }
  | { state: 'broken'; problems: string[] };

/**
 * Pure: a broken database configuration stops the server; a missing one only switches the tools off.
 * writeName names what gives write access in the reason, e.g. "store write key" or "Shopify write app".
 */
export function decideActionSetup(
  hasWrite: boolean,
  db: DbSettingsResult,
  writeName = 'store write key',
): ActionSetup {
  if (!db.ok) {
    return { state: 'broken', problems: db.problems };
  }
  if (!hasWrite && db.settings === null) {
    return { state: 'off', reason: `no ${writeName} and no database are configured` };
  }
  if (!hasWrite) {
    return { state: 'off', reason: `no ${writeName} is configured` };
  }
  if (db.settings === null) {
    return { state: 'off', reason: 'no database is configured' };
  }
  return { state: 'enabled', settings: db.settings };
}

export type { StoreConnection } from './store/factory.js';

export type RuntimeOptions = Readonly<{
  store: StoreConnection;
  env: Readonly<Record<string, string | undefined>>;
  policyPath?: string; // tests only
  readTextFile?: (path: string) => string; // tests only: reads the database CA file
  fetchImpl?: FetchLike; // tests only: the store's HTTP client
  createAdapter?: (options: StoreAdapterOptions) => StoreAdapterResult; // tests only
}>;

export type Runtime = Readonly<{
  policy: LoadedPolicy | ShopifyLoadedPolicy;
  /** Where get_order and search_orders read from (read-only key), or null: no read tools (Shopify). */
  read: WooReader | null;
  /** The flow's dependencies without the actor, or null when the action tools are off. */
  refund: RefundFlowDeps | null;
  /** WooCommerce: on and off together with refund, sharing the pool and the adapter. Shopify: always null. */
  cancel: CancelFlowDeps | null;
  /** One line for stderr: whether the action tools are on, and why not. No secrets. */
  notice: string;
  /** Closes the database pool, if there is one. */
  close: () => Promise<void>;
}>;

export type RuntimeResult = { ok: true; runtime: Runtime } | { ok: false; header: string; problems: string[] };

/** Builds the runtime, or lists what is wrong. Never exits and never connects to the database or the store. */
export function createRuntime(options: RuntimeOptions): RuntimeResult {
  const { store } = options;
  const policyFile = POLICY_FILES[store.platform];
  let loaded: PlatformPolicy;
  try {
    loaded = loadPlatformPolicy(store.platform, options.policyPath ?? policyFile.path);
  } catch (error) {
    if (error instanceof PolicyFileError) {
      return { ok: false, header: `Invalid policy file (${policyFile.label}):`, problems: [...error.problems] };
    }
    throw error;
  }
  const { policy } = loaded;
  const storeId = policy.store.storeId;
  const test = options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl };

  // Read tools exist for WooCommerce only (Shopify: not offered yet).
  const read: WooReader | null =
    store.platform === 'woocommerce'
      ? Object.freeze({
          baseUrl: store.baseUrl,
          keys: store.readKeys,
          ...test,
        })
      : null;

  const dbOptions = options.readTextFile === undefined ? {} : { readTextFile: options.readTextFile };
  const hasWrite = store.platform === 'woocommerce' ? store.writeKeys !== null : store.credentials.write !== null;
  const writeName = store.platform === 'woocommerce' ? 'store write key' : 'Shopify write app';
  const setup = decideActionSetup(hasWrite, resolveDbSettings(options.env, dbOptions), writeName);
  if (setup.state === 'broken') {
    return { ok: false, header: 'Invalid database configuration. Check your .env file:', problems: setup.problems };
  }

  // Built (never used to send anything) even when the action tools are off, so an unsupported store
  // stops the server at start-up instead of later.
  const adapterSettings = { readOnly: false, ...test };
  const built = (options.createAdapter ?? createStoreAdapter)(storeAdapterOptions(store, loaded, adapterSettings));
  if (!built.ok) {
    return { ok: false, header: 'Invalid store configuration. Check your .env file:', problems: [built.problem] };
  }

  if (setup.state === 'off') {
    const notice =
      loaded.platform === 'woocommerce'
        ? `request_refund and cancel_order are off: ${setup.reason} (read-only tools only)`
        : `request_refund is off: ${setup.reason}; cancel_order is not supported on shopify`;
    return { ok: true, runtime: { policy, read, refund: null, cancel: null, notice, close: async () => {} } };
  }

  const pool = createPool(setup.settings); // does not connect yet: the first request does
  const { adapter } = built;
  const refund = Object.freeze({
    db: pool,
    adapter,
    policy: policy.refund,
    approval: policy.approval,
    storeId,
    now: () => new Date(),
  });
  const host = setup.settings.host;
  if (loaded.platform === 'shopify') {
    const notice =
      `request_refund is on (store ${storeId}, database ${host}); cancel_order is off: not supported on shopify`;
    return { ok: true, runtime: { policy, read, refund, cancel: null, notice, close: () => pool.end() } };
  }
  const cancel = Object.freeze({ db: pool, adapter, policy: loaded.policy.cancel, storeId });
  const notice = `request_refund and cancel_order are on (store ${storeId}, database ${host})`;
  return { ok: true, runtime: { policy, read, refund, cancel, notice, close: () => pool.end() } };
}

/** For the entry points: prints the notice, or the problems and exits. Returns the tools' dependencies. */
export function startRuntime(
  options: RuntimeOptions,
  actor: Actor,
): {
  readTool: WooReader | null;
  refundTool: RefundToolDeps | null;
  cancelTool: CancelToolDeps | null;
  close: () => Promise<void>;
} {
  const result = createRuntime(options);
  if (!result.ok) {
    console.error(result.header);
    for (const problem of result.problems) {
      // Problems name the setting and the rule, never a value.
      console.error(`  - ${problem}`);
    }
    process.exit(1);
  }
  const { runtime } = result;
  console.error(runtime.notice);
  const refundTool = runtime.refund === null ? null : Object.freeze({ flow: runtime.refund, actor });
  const cancelTool = runtime.cancel === null ? null : Object.freeze({ flow: runtime.cancel, actor });
  return { readTool: runtime.read, refundTool, cancelTool, close: runtime.close };
}