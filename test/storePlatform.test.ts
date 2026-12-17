import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  loadPlatformPolicy,
  loadPolicy,
  parsePolicyFile,
  parseShopifyPolicyFile,
  POLICY_FILES,
  PolicyFileError,
} from '../src/policy/policyFile.js';
import {
  createStoreAdapter,
  storeAdapterOptions,
  type StoreAdapterOptions,
  type StoreConnection,
} from '../src/store/factory.js';
import { resolveStorePlatform } from '../src/store/platform.js';
import type { FetchLike } from '../src/woo/request.js';

// STORE_PLATFORM, the Shopify policy file and the adapter factory. No .env, no network.

const PLATFORM_PROBLEM = 'STORE_PLATFORM: must be "woocommerce" or "shopify" (empty means woocommerce)';

function shopifyFile(change: (file: Record<string, unknown>) => void = () => {}): string {
  const file: Record<string, unknown> = {
    policyVersion: '2026-12-17.1',
    refund: {
      currency: 'USD',
      autoApproveMaxCents: 2500,
      returnWindowDays: 30,
      timeZone: 'UTC',
      refundableStatuses: ['completed'],
      allowPartialRefunds: true,
    },
    approval: { expiresAfterMinutes: 1440, deniedCooldownDays: 7 },
    store: { platform: 'shopify', storeId: 'lumio-shopify' },
  };
  change(file);
  return JSON.stringify(file);
}

function problems(run: () => unknown): readonly string[] {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PolicyFileError);
    return (error as PolicyFileError).problems;
  }
  throw new Error('expected PolicyFileError');
}

describe('resolveStorePlatform', () => {
  it('missing or empty means woocommerce (an existing .env keeps working)', () => {
    expect(resolveStorePlatform({})).toEqual({ ok: true, platform: 'woocommerce' });
    expect(resolveStorePlatform({ STORE_PLATFORM: '' })).toEqual({ ok: true, platform: 'woocommerce' });
  });

  it('accepts the two exact names', () => {
    expect(resolveStorePlatform({ STORE_PLATFORM: 'woocommerce' })).toEqual({ ok: true, platform: 'woocommerce' });
    expect(resolveStorePlatform({ STORE_PLATFORM: 'shopify' })).toEqual({ ok: true, platform: 'shopify' });
  });

  it.each(['Shopify', 'SHOPIFY', ' shopify', 'shopify ', 'woo', 'magento', 'secret-looking-value'])(
    'refuses %j without echoing it',
    (value) => {
      const result = resolveStorePlatform({ STORE_PLATFORM: value });
      expect(result).toEqual({ ok: false, problem: PLATFORM_PROBLEM });
    },
  );
});

describe('the committed config/policy.shopify.json', () => {
  const loaded = loadPlatformPolicy('shopify');

  it('loads as the Shopify policy: store lumio-shopify, no cancel rules', () => {
    expect(loaded.platform).toBe('shopify');
    if (loaded.platform !== 'shopify') throw new Error('expected shopify');
    expect(loaded.policy.store).toEqual({ platform: 'shopify', storeId: 'lumio-shopify' });
    expect(loaded.policy.cancel).toBeNull();
    expect(loaded.policy.refund.policyVersion).toMatch(/^2026-12-17\.1\+[0-9a-f]{12}$/);
  });

  it('has exactly the same approval rules as the WooCommerce file, with its own version', () => {
    const { policyVersion: shopifyVersion, ...shopifyRules } = loaded.policy.approval;
    const { policyVersion: wooVersion, ...wooRules } = loadPolicy().approval;
    expect(shopifyRules).toEqual({ expiresAfterMinutes: 1440, deniedCooldownDays: 7 });
    expect(shopifyRules).toEqual(wooRules);
    expect(shopifyVersion).toBe(loaded.policy.refund.policyVersion);
    expect(shopifyVersion).not.toBe(wooVersion);
  });

  it('has exactly the same refund rules as the WooCommerce file (only the version differs)', () => {
    const { policyVersion: shopifyVersion, ...shopifyRules } = loaded.policy.refund;
    const { policyVersion: wooVersion, ...wooRules } = loadPolicy().refund;
    expect(shopifyRules).toEqual(wooRules);
    expect(shopifyVersion).not.toBe(wooVersion);
  });

  it('is frozen', () => {
    expect(Object.isFrozen(loaded)).toBe(true);
    expect(Object.isFrozen(loaded.policy)).toBe(true);
    expect(Object.isFrozen(loaded.policy.refund)).toBe(true);
    expect(Object.isFrozen(loaded.policy.refund.refundableStatuses)).toBe(true);
    expect(Object.isFrozen(loaded.policy.approval)).toBe(true);
    expect(Object.isFrozen(loaded.policy.store)).toBe(true);
  });

  it('the file name per platform', () => {
    expect(POLICY_FILES.woocommerce.label).toBe('config/policy.json');
    expect(POLICY_FILES.shopify.label).toBe('config/policy.shopify.json');
    expect(POLICY_FILES.shopify.path.replace(/\\/g, '/').endsWith('/config/policy.shopify.json')).toBe(true);
  });
});

describe('parseShopifyPolicyFile', () => {
  it('refuses a cancel section: cancel_order is not supported on Shopify', () => {
    const text = shopifyFile((file) => {
      file.cancel = { cancellableStatuses: ['pending'] };
    });
    expect(problems(() => parseShopifyPolicyFile(text))).toEqual(['(top level): Unrecognized key: "cancel"']);
  });

  it('refuses WooCommerce store fields', () => {
    const text = shopifyFile((file) => {
      file.store = { platform: 'shopify', storeId: 'lumio-shopify', deliveredMetaKey: 'x', apiRefund: false };
    });
    expect(problems(() => parseShopifyPolicyFile(text))).toEqual([
      'store: Unrecognized keys: "deliveredMetaKey", "apiRefund"',
    ]);
  });

  it('needs "platform": "shopify" in the store section', () => {
    const missing = shopifyFile((file) => {
      file.store = { storeId: 'lumio-shopify' };
    });
    expect(problems(() => parseShopifyPolicyFile(missing))[0]).toMatch(/^store\.platform: /);
    const wrong = shopifyFile((file) => {
      file.store = { platform: 'woocommerce', storeId: 'lumio-shopify' };
    });
    expect(problems(() => parseShopifyPolicyFile(wrong))[0]).toMatch(/^store\.platform: /);
  });

  it('checks the store id like the database does', () => {
    const text = shopifyFile((file) => {
      file.store = { platform: 'shopify', storeId: 'Lumio Shopify' };
    });
    expect(problems(() => parseShopifyPolicyFile(text))).toEqual([
      'store.storeId: lowercase letters, digits, "_" or "-" (1-64)',
    ]);
  });

  it('needs the approval section, checked like the WooCommerce file', () => {
    const missing = shopifyFile((file) => {
      delete file.approval;
    });
    expect(problems(() => parseShopifyPolicyFile(missing))[0]).toMatch(/^approval: /);
    const zero = shopifyFile((file) => {
      file.approval = { expiresAfterMinutes: 1440, deniedCooldownDays: 0 };
    });
    expect(problems(() => parseShopifyPolicyFile(zero))[0]).toMatch(/^approval\.deniedCooldownDays: /);
  });

  it('checks the refund rules like the WooCommerce file', () => {
    const text = shopifyFile((file) => {
      (file.refund as Record<string, unknown>).timeZone = 'Istanbul';
    });
    expect(problems(() => parseShopifyPolicyFile(text))).toEqual(['refund.timeZone: unknown time zone']);
  });

  it('refuses text that is not JSON', () => {
    expect(problems(() => parseShopifyPolicyFile('{ nope'))).toEqual(['the file is not valid JSON']);
  });

  it('same version for LF, CRLF and a BOM; another version after an edit', () => {
    const pretty = JSON.stringify(JSON.parse(shopifyFile()), null, 2);
    const prettyVersion = parseShopifyPolicyFile(pretty).refund.policyVersion;
    expect(parseShopifyPolicyFile(pretty.replace(/\n/g, '\r\n')).refund.policyVersion).toBe(prettyVersion);
    expect(parseShopifyPolicyFile(`\uFEFF${pretty}`).refund.policyVersion).toBe(prettyVersion);
    const edited = shopifyFile((file) => {
      (file.refund as Record<string, unknown>).autoApproveMaxCents = 2400;
    });
    const original = parseShopifyPolicyFile(shopifyFile()).refund.policyVersion;
    expect(parseShopifyPolicyFile(edited).refund.policyVersion).not.toBe(original);
  });
});

describe('the wrong file for the platform is refused', () => {
  it('the WooCommerce file as Shopify', () => {
    const text = readFileSync(POLICY_FILES.woocommerce.path, 'utf8');
    expect(problems(() => parseShopifyPolicyFile(text)).length).toBeGreaterThan(0);
  });

  it('the Shopify file as WooCommerce', () => {
    const text = readFileSync(POLICY_FILES.shopify.path, 'utf8');
    expect(problems(() => parsePolicyFile(text)).length).toBeGreaterThan(0);
  });

  it('loadPlatformPolicy with the other platform\'s file', () => {
    expect(problems(() => loadPlatformPolicy('shopify', POLICY_FILES.woocommerce.path)).length).toBeGreaterThan(0);
    expect(problems(() => loadPlatformPolicy('woocommerce', POLICY_FILES.shopify.path)).length).toBeGreaterThan(0);
  });
});

describe('loadPlatformPolicy', () => {
  it('woocommerce: the same policy as loadPolicy', () => {
    expect(loadPlatformPolicy('woocommerce')).toEqual({ platform: 'woocommerce', policy: loadPolicy() });
  });

  it('reads the given path', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'gateway-policy-')), 'policy.shopify.json');
    const text = shopifyFile((file) => {
      file.store = { platform: 'shopify', storeId: 'other-shop' };
    });
    writeFileSync(path, text);
    const loaded = loadPlatformPolicy('shopify', path);
    expect(loaded.platform === 'shopify' && loaded.policy.store.storeId).toBe('other-shop');
  });

  it('a missing file', () => {
    expect(problems(() => loadPlatformPolicy('shopify', '/no/such/folder/policy.shopify.json'))).toEqual([
      'cannot read the policy file at /no/such/folder/policy.shopify.json',
    ]);
  });
});

describe('createStoreAdapter', () => {
  const READ_KEYS = { key: 'ck_read_key', secret: 'cs_read_secret' };
  const WRITE_KEYS = { key: 'ck_write_key', secret: 'cs_write_secret' };
  const REQUEST_ID = '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b';

  function recording(body: unknown, status = 200): { fetchImpl: FetchLike; urls: URL[]; bodies: unknown[] } {
    const urls: URL[] = [];
    const bodies: unknown[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      urls.push(url);
      bodies.push(typeof init.body === 'string' ? JSON.parse(init.body) : undefined);
      return new Response(JSON.stringify(body), { status });
    };
    return { fetchImpl, urls, bodies };
  }

  function wooOptions(overrides: Partial<Extract<StoreAdapterOptions, { platform: 'woocommerce' }>> = {}) {
    return {
      platform: 'woocommerce' as const,
      baseUrl: 'http://localhost:8080',
      readKeys: READ_KEYS,
      writeKeys: WRITE_KEYS,
      store: { storeId: 'lumio-demo', deliveredMetaKey: 'shop_delivered_on', apiRefund: true, apiRestock: false },
      ...overrides,
    };
  }

  it('woocommerce: the delivery date comes from the meta key in the store settings', async () => {
    const order = {
      id: 20,
      status: 'completed',
      currency: 'USD',
      total: '18.00',
      date_paid: '2026-10-07T14:02:59',
      refunds: [],
      meta_data: [
        { id: 1, key: 'lumio_delivered_date', value: '2026-01-01' },
        { id: 2, key: 'shop_delivered_on', value: '2026-11-13' },
      ],
    };
    const fake = recording(order);
    const result = createStoreAdapter(wooOptions({ fetchImpl: fake.fetchImpl }));
    if (!result.ok) throw new Error('expected an adapter');
    expect(result.adapter.platform).toBe('woocommerce');
    expect((await result.adapter.getOrder('20')).deliveredOn).toBe('2026-11-13');
    expect(fake.urls[0]?.searchParams.get('oauth_consumer_key')).toBe(READ_KEYS.key);
  });

  it('woocommerce: refunds with the write key and the refund flags from the store settings', async () => {
    const fake = recording({ id: 13, amount: '18.00', meta_data: [] }, 201);
    const result = createStoreAdapter(wooOptions({ fetchImpl: fake.fetchImpl }));
    if (!result.ok) throw new Error('expected an adapter');
    await result.adapter.createRefund({ orderId: '20', amountCents: 1800, requestId: REQUEST_ID });
    expect(fake.urls[0]?.searchParams.get('oauth_consumer_key')).toBe(WRITE_KEYS.key);
    expect(fake.bodies[0]).toMatchObject({ api_refund: true, api_restock: false });
  });

  it('woocommerce: without a write key every action is refused without a request', async () => {
    const fake = recording({});
    const result = createStoreAdapter(wooOptions({ writeKeys: null, fetchImpl: fake.fetchImpl }));
    if (!result.ok) throw new Error('expected an adapter');
    expect(await result.adapter.createRefund({ orderId: '20', amountCents: 1800, requestId: REQUEST_ID })).toEqual({
      outcome: 'rejected',
      reason: 'WRITE_KEY_MISSING',
    });
    expect(fake.urls).toEqual([]);
  });

  describe('shopify', () => {
    const SHOP_READ = { clientId: 'a'.repeat(32), clientSecret: 'shpss_read_secret_value' };
    const SHOP_WRITE = { clientId: 'b'.repeat(32), clientSecret: 'shpss_write_secret_value' };
    const ORDER_ID = '19125480423660';
    const money = (amount: string) => ({ shopMoney: { amount, currencyCode: 'USD' } });

    /** A fake Shopify: tokens name their app; an order delivered late on 2026-12-10 (UTC). */
    function fakeShopify() {
      const seen: string[] = [];
      const fetchImpl: FetchLike = async (url, init) => {
        if (url.pathname === '/admin/oauth/access_token') {
          const clientId = new URLSearchParams(String(init.body)).get('client_id');
          const app = clientId === SHOP_WRITE.clientId ? 'write' : 'read';
          seen.push(`token:${app}`);
          return new Response(JSON.stringify({ access_token: `shpat_${app}_token_0001`, expires_in: 86399 }));
        }
        const token = (init.headers as Record<string, string>)['X-Shopify-Access-Token'];
        seen.push(`graphql:${String(token)}`);
        const order = {
          legacyResourceId: ORDER_ID,
          cancelledAt: null,
          displayFinancialStatus: 'PAID',
          displayFulfillmentStatus: 'FULFILLED',
          currencyCode: 'USD',
          presentmentCurrencyCode: 'USD',
          totalPriceSet: money('18.0'),
          totalRefundedSet: money('0.0'),
          fulfillments: [{ status: 'SUCCESS', deliveredAt: '2026-12-10T22:30:00Z' }],
        };
        return new Response(JSON.stringify({ data: { order } }));
      };
      return { fetchImpl, seen };
    }

    function shopifyOptions(
      fetchImpl: FetchLike,
      overrides: Partial<Extract<StoreAdapterOptions, { platform: 'shopify' }>> = {},
    ): StoreAdapterOptions {
      return {
        platform: 'shopify',
        credentials: { shop: 'lumio-gateway-demo', read: SHOP_READ, write: SHOP_WRITE },
        store: { platform: 'shopify', storeId: 'lumio-shopify' },
        timeZone: 'UTC',
        fetchImpl,
        ...overrides,
      };
    }

    it('builds the Shopify adapter without sending anything', () => {
      const fake = fakeShopify();
      const result = createStoreAdapter(shopifyOptions(fake.fetchImpl));
      if (!result.ok) throw new Error('expected an adapter');
      expect(result.adapter.platform).toBe('shopify');
      expect(fake.seen).toEqual([]);
    });

    it('reads with the read app and counts the delivery date in the given time zone', async () => {
      const fake = fakeShopify();
      const utc = createStoreAdapter(shopifyOptions(fake.fetchImpl));
      const istanbul = createStoreAdapter(shopifyOptions(fake.fetchImpl, { timeZone: 'Europe/Istanbul' }));
      if (!utc.ok || !istanbul.ok) throw new Error('expected adapters');
      expect((await utc.adapter.getOrder(ORDER_ID)).deliveredOn).toBe('2026-12-10');
      expect((await istanbul.adapter.getOrder(ORDER_ID)).deliveredOn).toBe('2026-12-11');
      expect(fake.seen).toEqual([
        'token:read',
        'graphql:shpat_read_token_0001',
        'token:read', // each adapter has its own token sources
        'graphql:shpat_read_token_0001',
      ]);
    });

    it('one token request per app for the life of the adapter', async () => {
      const fake = fakeShopify();
      const result = createStoreAdapter(shopifyOptions(fake.fetchImpl));
      if (!result.ok) throw new Error('expected an adapter');
      await result.adapter.getOrder(ORDER_ID);
      await result.adapter.getOrder(ORDER_ID);
      expect(fake.seen.filter((s) => s.startsWith('token:'))).toEqual(['token:read']);
    });

    it('without the write app every refund is refused without any request', async () => {
      const fake = fakeShopify();
      const credentials = { shop: 'lumio-gateway-demo', read: SHOP_READ, write: null };
      const result = createStoreAdapter(shopifyOptions(fake.fetchImpl, { credentials }));
      if (!result.ok) throw new Error('expected an adapter');
      const refund = { orderId: ORDER_ID, amountCents: 1800, requestId: REQUEST_ID };
      expect(await result.adapter.createRefund(refund)).toEqual({ outcome: 'rejected', reason: 'WRITE_KEY_MISSING' });
      expect(fake.seen).toEqual([]);
    });

    it('without the read app: refused with a problem that names the variables, nothing sent', () => {
      const fake = fakeShopify();
      const credentials = { shop: 'lumio-gateway-demo', read: null, write: SHOP_WRITE };
      expect(createStoreAdapter(shopifyOptions(fake.fetchImpl, { credentials }))).toEqual({
        ok: false,
        problem: 'SHOPIFY_READ_CLIENT_ID and SHOPIFY_READ_CLIENT_SECRET: the read app is required',
      });
      expect(fake.seen).toEqual([]);
    });
  });
});

describe('storeAdapterOptions', () => {
  const READ_KEYS = { key: 'ck_read_key', secret: 'cs_read_secret' };
  const WRITE_KEYS = { key: 'ck_write_key', secret: 'cs_write_secret' };
  const SHOP_READ = { clientId: 'a'.repeat(32), clientSecret: 'shpss_read' };
  const SHOP_WRITE = { clientId: 'b'.repeat(32), clientSecret: 'shpss_write' };
  const WOO: StoreConnection = {
    platform: 'woocommerce',
    baseUrl: 'http://localhost:8080',
    readKeys: READ_KEYS,
    writeKeys: WRITE_KEYS,
  };
  const SHOPIFY: StoreConnection = {
    platform: 'shopify',
    credentials: { shop: 'lumio-gateway-demo', read: SHOP_READ, write: SHOP_WRITE },
  };
  const wooPolicy = loadPlatformPolicy('woocommerce');
  const shopifyPolicy = loadPlatformPolicy('shopify');

  it('woocommerce: the keys and the store settings of the policy file', () => {
    expect(storeAdapterOptions(WOO, wooPolicy, { readOnly: false })).toEqual({
      platform: 'woocommerce',
      baseUrl: 'http://localhost:8080',
      readKeys: READ_KEYS,
      writeKeys: WRITE_KEYS,
      store: loadPolicy().store,
    });
  });

  it('woocommerce read-only: no write key', () => {
    expect(storeAdapterOptions(WOO, wooPolicy, { readOnly: true })).toMatchObject({ writeKeys: null });
  });

  it('shopify: the shop, both apps and the store settings of the policy file', () => {
    expect(storeAdapterOptions(SHOPIFY, shopifyPolicy, { readOnly: false })).toEqual({
      platform: 'shopify',
      credentials: { shop: 'lumio-gateway-demo', read: SHOP_READ, write: SHOP_WRITE },
      store: { platform: 'shopify', storeId: 'lumio-shopify' },
      timeZone: 'UTC',
    });
  });

  it('shopify: the time zone comes from the refund rules of the policy file', () => {
    if (shopifyPolicy.platform !== 'shopify') throw new Error('expected the Shopify policy');
    const istanbul = {
      platform: 'shopify' as const,
      policy: { ...shopifyPolicy.policy, refund: { ...shopifyPolicy.policy.refund, timeZone: 'Europe/Istanbul' } },
    };
    expect(storeAdapterOptions(SHOPIFY, istanbul, { readOnly: true })).toMatchObject({ timeZone: 'Europe/Istanbul' });
  });

  it('shopify read-only: no write app, the read app stays', () => {
    expect(storeAdapterOptions(SHOPIFY, shopifyPolicy, { readOnly: true })).toMatchObject({
      credentials: { shop: 'lumio-gateway-demo', read: SHOP_READ, write: null },
    });
  });

  it('passes the test fetch on', () => {
    const fetchImpl: FetchLike = async () => new Response('{}');
    expect(storeAdapterOptions(WOO, wooPolicy, { readOnly: true, fetchImpl }).fetchImpl).toBe(fetchImpl);
    expect(storeAdapterOptions(SHOPIFY, shopifyPolicy, { readOnly: true, fetchImpl }).fetchImpl).toBe(fetchImpl);
  });

  it('a policy of the other platform is our bug: it throws', () => {
    expect(() => storeAdapterOptions(WOO, shopifyPolicy, { readOnly: true })).toThrow('another platform');
    expect(() => storeAdapterOptions(SHOPIFY, wooPolicy, { readOnly: true })).toThrow('another platform');
  });
});