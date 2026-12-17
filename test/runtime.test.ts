import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { DbSettings } from '../src/db/dbSettings.js';
import { DEFAULT_POLICY_PATH, loadPlatformPolicy, loadPolicy } from '../src/policy/policyFile.js';
import { createRuntime, decideActionSetup, startRuntime, type RuntimeOptions } from '../src/runtime.js';
import type { StoreAdapter } from '../src/store/adapter.js';
import type { StoreAdapterOptions, StoreAdapterResult } from '../src/store/factory.js';
import type { WooKeyPair } from '../src/woo/keys.js';
import type { FetchLike } from '../src/woo/request.js';

// No .env, no database, no store: createRuntime builds the pool but never connects,
// and the store's HTTP client is a fake.

const READ_KEYS = { key: 'ck_read_key_never_printed', secret: 'cs_read_secret_never_printed' };
const WRITE_KEYS = { key: 'ck_write_key_never_printed', secret: 'cs_write_secret_never_printed' };
const PASSWORD = 'db-password-never-printed';
const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
const REQUEST_ID = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';

const DB_ENV = {
  DB_HOST: 'db.example.test',
  DB_PORT: '5432',
  DB_NAME: 'postgres',
  DB_USER: 'gateway_app.abc',
  DB_PASSWORD: PASSWORD,
  DB_CA_CERT: 'certs/ca.crt',
};

const SETTINGS: DbSettings = {
  host: 'db.example.test',
  port: 5432,
  database: 'postgres',
  user: 'gateway_app.abc',
  password: PASSWORD,
  ca: PEM,
};

type Overrides = Partial<Omit<RuntimeOptions, 'store'>> & { writeKeys?: WooKeyPair | null };

/** WooCommerce options; writeKeys changes only the store's write key. */
function options(overrides: Overrides = {}): RuntimeOptions {
  const { writeKeys = WRITE_KEYS, ...rest } = overrides;
  return {
    store: { platform: 'woocommerce', baseUrl: 'http://localhost:8080', readKeys: READ_KEYS, writeKeys },
    env: DB_ENV,
    readTextFile: () => PEM,
    ...rest,
  };
}

function policyFile(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'gateway-policy-')), 'policy.json');
  writeFileSync(path, text);
  return path;
}

describe('decideActionSetup', () => {
  it('enabled only with the write key AND the database', () => {
    expect(decideActionSetup(true, { ok: true, settings: SETTINGS })).toEqual({
      state: 'enabled',
      settings: SETTINGS,
    });
  });

  it('off without the write key', () => {
    expect(decideActionSetup(false, { ok: true, settings: SETTINGS })).toEqual({
      state: 'off',
      reason: 'no store write key is configured',
    });
  });

  it('off without the database', () => {
    expect(decideActionSetup(true, { ok: true, settings: null })).toEqual({
      state: 'off',
      reason: 'no database is configured',
    });
  });

  it('off without both', () => {
    expect(decideActionSetup(false, { ok: true, settings: null })).toEqual({
      state: 'off',
      reason: 'no store write key and no database are configured',
    });
  });

  it('broken database settings stop the server, with or without a write key', () => {
    const broken = { ok: false as const, problems: ['DB_HOST: required'] };
    expect(decideActionSetup(true, broken)).toEqual({ state: 'broken', problems: ['DB_HOST: required'] });
    expect(decideActionSetup(false, broken)).toEqual({ state: 'broken', problems: ['DB_HOST: required'] });
  });
});

describe('createRuntime', () => {
  it('enabled: the flow gets the policy, the approval rules, the store id, a pool and a clock', async () => {
    const result = createRuntime(options());
    if (!result.ok) throw new Error('expected ok');
    const { runtime } = result;
    const refund = runtime.refund;
    if (refund === null) throw new Error('expected the refund tool to be on');
    expect(refund.policy).toBe(runtime.policy.refund);
    expect(refund.policy).toEqual(loadPolicy().refund);
    expect(refund.approval).toBe(runtime.policy.approval);
    expect(refund.approval).toEqual(loadPolicy().approval);
    expect(refund.storeId).toBe('lumio-demo');
    expect(refund.adapter.platform).toBe('woocommerce');
    expect(typeof refund.db.query).toBe('function');
    expect(typeof refund.db.connect).toBe('function');
    const before = Date.now();
    const now = refund.now().getTime();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
    expect(Object.isFrozen(refund)).toBe(true);
    expect(runtime.notice).toBe(
      'request_refund and cancel_order are on (store lumio-demo, database db.example.test)',
    );
    await runtime.close(); // ends the pool (it never connected)
    await expect(refund.db.query('select 1')).rejects.toThrow('Cannot use a pool after calling end on the pool');
  });

  it('enabled: cancel_order gets the cancel policy and shares the pool and the adapter with refund', async () => {
    const result = createRuntime(options());
    if (!result.ok) throw new Error('expected ok');
    const { cancel, refund, policy } = result.runtime;
    if (cancel === null || refund === null) throw new Error('expected both action tools to be on');
    expect(cancel.policy).toBe(policy.cancel);
    expect(cancel.policy).toEqual(loadPolicy().cancel);
    expect(cancel.storeId).toBe('lumio-demo');
    expect(cancel.db).toBe(refund.db);
    expect(cancel.adapter).toBe(refund.adapter);
    expect(Object.keys(cancel).sort()).toEqual(['adapter', 'db', 'policy', 'storeId']);
    expect(Object.isFrozen(cancel)).toBe(true);
    await result.runtime.close();
  });

  it('enabled: cancels with the write key', async () => {
    const calls: { url: URL; method: string | undefined }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, method: init.method });
      return new Response('{}', { status: 500 });
    };
    const result = createRuntime(options({ fetchImpl }));
    if (!result.ok || result.runtime.cancel === null) throw new Error('expected the cancel tool to be on');
    await result.runtime.cancel.adapter.cancelOrder({ orderId: '26', requestId: REQUEST_ID });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.url.searchParams.get('oauth_consumer_key')).toBe(WRITE_KEYS.key);
    await result.runtime.close();
  });

  it('enabled: reads with the read key and refunds with the write key and the policy flags', async () => {
    const calls: { url: URL; body: unknown }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
      return new Response('{}', { status: 500 });
    };
    const result = createRuntime(options({ fetchImpl }));
    if (!result.ok || result.runtime.refund === null) throw new Error('expected the refund tool to be on');
    const { adapter } = result.runtime.refund;
    await expect(adapter.getOrder('20')).rejects.toThrow();
    await adapter.createRefund({ orderId: '20', amountCents: 1800, requestId: REQUEST_ID });
    expect(calls[0]?.url.searchParams.get('oauth_consumer_key')).toBe(READ_KEYS.key);
    expect(calls[1]?.url.searchParams.get('oauth_consumer_key')).toBe(WRITE_KEYS.key);
    expect(calls[1]?.body).toMatchObject({ amount: '18.00', api_refund: false, api_restock: false });
    await result.runtime.close();
  });

  it('enabled: the delivery date comes from the meta key in the policy file', async () => {
    const order = {
      id: 20,
      status: 'completed',
      currency: 'USD',
      total: '18.00',
      date_paid: '2026-11-10T10:00:00',
      refunds: [],
      meta_data: [{ key: 'lumio_delivered_date', value: '2026-11-13' }],
    };
    const fetchImpl: FetchLike = async () => new Response(JSON.stringify(order), { status: 200 });
    const result = createRuntime(options({ fetchImpl }));
    if (!result.ok || result.runtime.refund === null) throw new Error('expected the refund tool to be on');
    expect((await result.runtime.refund.adapter.getOrder('20')).deliveredOn).toBe('2026-11-13');
    await result.runtime.close();
  });

  it('the read tools get the store address and the read key, also when the action tools are off', () => {
    for (const writeKeys of [WRITE_KEYS, null]) {
      const result = createRuntime(options({ writeKeys }));
      if (!result.ok) throw new Error('expected a runtime');
      expect(result.runtime.read).toEqual({ baseUrl: 'http://localhost:8080', keys: READ_KEYS });
      expect(Object.isFrozen(result.runtime.read)).toBe(true);
    }
  });

  it('the read tools use the test fetch when one is given', async () => {
    const fetchImpl: FetchLike = async () => new Response('{}', { status: 404 });
    const result = createRuntime(options({ writeKeys: null, fetchImpl }));
    if (!result.ok) throw new Error('expected a runtime');
    expect(result.runtime.read?.fetchImpl).toBe(fetchImpl);
  });

  it('off: no pool, read-only notice, the policy is still loaded', async () => {
    const result = createRuntime(options({ writeKeys: null, env: {} }));
    if (!result.ok) throw new Error('expected ok');
    expect(result.runtime.refund).toBeNull();
    expect(result.runtime.cancel).toBeNull();
    expect(result.runtime.policy).toEqual(loadPolicy());
    expect(result.runtime.notice).toBe(
      'request_refund and cancel_order are off: no store write key and no database are configured ' +
        '(read-only tools only)',
    );
    await expect(result.runtime.close()).resolves.toBeUndefined();
  });

  it('broken database settings: a header and the problems, never a value', () => {
    const result = createRuntime(options({ env: { DB_HOST: 'db.example.test', DB_PASSWORD: PASSWORD } }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.header).toBe('Invalid database configuration. Check your .env file:');
    expect(result.problems.length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });

  it('a broken policy file stops the server even when the refund tool would be off', () => {
    const result = createRuntime(options({ writeKeys: null, env: {}, policyPath: policyFile('{ not json') }));
    expect(result).toEqual({
      ok: false,
      header: 'Invalid policy file (config/policy.json):',
      problems: ['the file is not valid JSON'],
    });
  });

  it('a policy file with an unknown field is refused, field by field', () => {
    const committed = JSON.parse(readFileSync(DEFAULT_POLICY_PATH, 'utf8'));
    const text = JSON.stringify({ ...committed, refund: { ...committed.refund, maxPerDay: 3 } });
    const result = createRuntime(options({ policyPath: policyFile(text) }));
    expect(result).toEqual({
      ok: false,
      header: 'Invalid policy file (config/policy.json):',
      problems: ['refund: Unrecognized key: "maxPerDay"'],
    });
  });
});

describe('startRuntime', () => {
  let stderr: MockInstance;
  let exit: MockInstance;
  beforeEach(() => {
    stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
  });
  afterEach(() => {
    stderr.mockRestore();
    exit.mockRestore();
  });

  function printed(): string {
    return stderr.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
  }

  it('enabled: prints the notice and returns both tools with the given transport as actor', async () => {
    const started = startRuntime(options(), 'http');
    expect(started.refundTool?.actor).toBe('http');
    expect(started.refundTool?.flow.storeId).toBe('lumio-demo');
    expect(Object.isFrozen(started.refundTool)).toBe(true);
    expect(started.cancelTool?.actor).toBe('http');
    expect(started.cancelTool?.flow.policy).toEqual(loadPolicy().cancel);
    expect(Object.isFrozen(started.cancelTool)).toBe(true);
    expect(started.readTool).toEqual({ baseUrl: 'http://localhost:8080', keys: READ_KEYS });
    expect(printed()).toBe('request_refund and cancel_order are on (store lumio-demo, database db.example.test)');
    expect(exit).not.toHaveBeenCalled();
    await started.close();
  });

  it('off: prints why and returns no tool', () => {
    const started = startRuntime(options({ writeKeys: null }), 'stdio');
    expect(started.readTool).toEqual({ baseUrl: 'http://localhost:8080', keys: READ_KEYS });
    expect(started.refundTool).toBeNull();
    expect(started.cancelTool).toBeNull();
    expect(printed()).toBe(
      'request_refund and cancel_order are off: no store write key is configured (read-only tools only)',
    );
  });

  it('broken: prints the header and each problem, then exits with 1, without printing a secret', () => {
    expect(() => startRuntime(options({ env: { DB_HOST: 'x', DB_PASSWORD: PASSWORD } }), 'stdio')).toThrow(
      'process.exit',
    );
    expect(exit).toHaveBeenCalledWith(1);
    const lines = printed().split('\n');
    expect(lines[0]).toBe('Invalid database configuration. Check your .env file:');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.slice(1).every((line) => line.startsWith('  - '))).toBe(true);
    expect(printed()).not.toContain(PASSWORD);
    for (const secret of [READ_KEYS.key, READ_KEYS.secret, WRITE_KEYS.key, WRITE_KEYS.secret]) {
      expect(printed()).not.toContain(secret);
    }
  });
});

const SHOP_READ = { clientId: 'a'.repeat(32), clientSecret: 'shpss_read_secret_never_printed' };
const SHOP_WRITE = { clientId: 'b'.repeat(32), clientSecret: 'shpss_write_secret_never_printed' };
const FAKE_ADAPTER = { platform: 'shopify' } as unknown as StoreAdapter;

/** Shopify options with a fake adapter factory that records what it was given. */
function shopify(overrides: Partial<RuntimeOptions> & { write?: boolean } = {}) {
  const { write = true, ...rest } = overrides;
  const seen: StoreAdapterOptions[] = [];
  const createAdapter = (given: StoreAdapterOptions): StoreAdapterResult => {
    seen.push(given);
    return { ok: true, adapter: FAKE_ADAPTER };
  };
  const options: RuntimeOptions = {
    store: {
      platform: 'shopify',
      credentials: { shop: 'lumio-gateway-demo', read: SHOP_READ, write: write ? SHOP_WRITE : null },
    },
    env: DB_ENV,
    readTextFile: () => PEM,
    createAdapter,
    ...rest,
  };
  return { options, seen };
}

describe('createRuntime on Shopify', () => {
  it('the real factory builds the Shopify adapter; nothing is sent to Shopify at start-up', async () => {
    const sent: URL[] = [];
    const fetchImpl: FetchLike = async (url) => {
      sent.push(url);
      return new Response('{}');
    };
    for (const write of [true, false]) {
      const { createAdapter: _ignored, ...options } = shopify({ write }).options;
      const result = createRuntime({ ...options, fetchImpl });
      if (!result.ok) throw new Error('expected a runtime');
      const tool = result.runtime.refund;
      expect(tool === null ? null : tool.adapter.platform).toBe(write ? 'shopify' : null);
      await result.runtime.close();
    }
    expect(sent).toEqual([]);
  });

  it('enabled: request_refund on with the Shopify policy file, cancel_order off, no read tools', async () => {
    const { options, seen } = shopify();
    const result = createRuntime(options);
    if (!result.ok || result.runtime.refund === null) throw new Error('expected the refund tool to be on');
    const { runtime } = result;
    const { refund } = result.runtime;
    expect(runtime.notice).toBe(
      'request_refund is on (store lumio-shopify, database db.example.test); ' +
        'cancel_order is off: not supported on shopify',
    );
    expect(runtime.read).toBeNull();
    expect(runtime.cancel).toBeNull();
    expect(refund.storeId).toBe('lumio-shopify');
    expect(refund.adapter).toBe(FAKE_ADAPTER);
    const shopifyPolicy = loadPlatformPolicy('shopify');
    expect(refund.policy).toEqual(shopifyPolicy.policy.refund);
    expect(refund.approval).toEqual(shopifyPolicy.policy.approval);
    expect(runtime.policy).toEqual(shopifyPolicy.policy);
    expect(seen).toEqual([
      {
        platform: 'shopify',
        credentials: { shop: 'lumio-gateway-demo', read: SHOP_READ, write: SHOP_WRITE },
        store: { platform: 'shopify', storeId: 'lumio-shopify' },
        timeZone: 'UTC',
      },
    ]);
    await runtime.close();
  });

  it('off without the write app: says so, and that cancel_order is not supported', () => {
    const result = createRuntime(shopify({ write: false }).options);
    if (!result.ok) throw new Error('expected a runtime');
    expect(result.runtime.notice).toBe(
      'request_refund is off: no Shopify write app is configured; cancel_order is not supported on shopify',
    );
    expect(result.runtime.refund).toBeNull();
    expect(result.runtime.cancel).toBeNull();
    expect(result.runtime.read).toBeNull();
  });

  it('off without the write app and the database', () => {
    const result = createRuntime(shopify({ write: false, env: {} }).options);
    if (!result.ok) throw new Error('expected a runtime');
    expect(result.runtime.notice).toBe(
      'request_refund is off: no Shopify write app and no database are configured; ' +
        'cancel_order is not supported on shopify',
    );
  });

  it('a broken Shopify policy file names config/policy.shopify.json', () => {
    const result = createRuntime(shopify({ policyPath: policyFile('{ not json') }).options);
    expect(result).toEqual({
      ok: false,
      header: 'Invalid policy file (config/policy.shopify.json):',
      problems: ['the file is not valid JSON'],
    });
  });

  it('the WooCommerce policy file is refused on Shopify', () => {
    const result = createRuntime(shopify({ policyPath: DEFAULT_POLICY_PATH }).options);
    expect(result.ok).toBe(false);
  });

  it('startRuntime: only request_refund, with the transport as actor', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const started = startRuntime(shopify().options, 'stdio');
      expect(started.readTool).toBeNull();
      expect(started.cancelTool).toBeNull();
      expect(started.refundTool?.actor).toBe('stdio');
      expect(started.refundTool?.flow.storeId).toBe('lumio-shopify');
      await started.close();
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('createRuntime: the adapter comes from the factory', () => {
  function recordingFactory(result?: StoreAdapterResult) {
    const seen: StoreAdapterOptions[] = [];
    const createAdapter = (given: StoreAdapterOptions): StoreAdapterResult => {
      seen.push(given);
      return result ?? { ok: true, adapter: FAKE_ADAPTER };
    };
    return { seen, createAdapter };
  }

  it('woocommerce: the write key and the store settings from the policy file', async () => {
    const factory = recordingFactory();
    const result = createRuntime(options({ createAdapter: factory.createAdapter }));
    if (!result.ok || result.runtime.refund === null || result.runtime.cancel === null) {
      throw new Error('expected both action tools on');
    }
    expect(factory.seen).toEqual([
      {
        platform: 'woocommerce',
        baseUrl: 'http://localhost:8080',
        readKeys: READ_KEYS,
        writeKeys: WRITE_KEYS,
        store: loadPolicy().store,
      },
    ]);
    expect(result.runtime.refund.adapter).toBe(FAKE_ADAPTER);
    expect(result.runtime.cancel.adapter).toBe(FAKE_ADAPTER);
    await result.runtime.close();
  });

  it('a factory that refuses stops the server with its problem', () => {
    const factory = recordingFactory({ ok: false, problem: 'not possible' });
    expect(createRuntime(options({ createAdapter: factory.createAdapter }))).toEqual({
      ok: false,
      header: 'Invalid store configuration. Check your .env file:',
      problems: ['not possible'],
    });
  });

  it('broken database settings are reported before the store', () => {
    const factory = recordingFactory({ ok: false, problem: 'not possible' });
    const result = createRuntime(options({ createAdapter: factory.createAdapter, env: { DB_HOST: 'x' } }));
    expect(result.ok === false && result.header).toBe('Invalid database configuration. Check your .env file:');
    expect(factory.seen).toEqual([]);
  });
});

describe('decideActionSetup names what gives write access', () => {
  it('Shopify write app', () => {
    expect(decideActionSetup(false, { ok: true, settings: SETTINGS }, 'Shopify write app')).toEqual({
      state: 'off',
      reason: 'no Shopify write app is configured',
    });
    expect(decideActionSetup(false, { ok: true, settings: null }, 'Shopify write app')).toEqual({
      state: 'off',
      reason: 'no Shopify write app and no database are configured',
    });
  });
});