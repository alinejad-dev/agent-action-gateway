import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShopifyAdapter } from '../src/shopify/adapter.js';
import { createTokenSource } from '../src/shopify/token.js';
import type { StoreAdapter } from '../src/store/adapter.js';
import { StoreError } from '../src/store/errors.js';
import { createWooAdapter } from '../src/woo/adapter.js';
import type { FetchLike } from '../src/woo/request.js';

// The contract every store adapter keeps. The same scenarios run against WooCommerce and Shopify, each
// with a fake store that answers in its own format (as measured on the real stores). The flows, the
// reconciliation and the MCP answers rely on exactly these outcomes, whatever the platform.

const REQUEST_ID = '5a938b33-2a66-409b-98f2-94c150f20577';

type Scenario =
  | 'delivered' // a paid, completed order of $18.00, delivered on 2026-12-10
  | 'missing' // the store has no such order
  | 'down' // no answer at all
  | 'refund-created'
  | 'refund-refused' // e.g. amount above what was paid
  | 'refund-lost' // the refund request got no answer
  | 'refund-found'
  | 'refund-absent'
  | 'refund-duplicate';

type Built = { adapter: StoreAdapter; requests: () => number };
type Driver = Readonly<{
  platform: 'woocommerce' | 'shopify';
  orderId: string;
  storeRefundId: string;
  build(scenario: Scenario, options?: { readOnly?: boolean }): Built;
}>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function counting(answer: (url: URL, init: RequestInit) => Response): {
  fetchImpl: FetchLike;
  requests: () => number;
} {
  let count = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    count += 1;
    return answer(url, init);
  };
  return { fetchImpl, requests: () => count };
}

const LOST = new TypeError('fetch failed');

// WooCommerce 11.1.2 (measured, sessions 9-11).
const woo: Driver = {
  platform: 'woocommerce',
  orderId: '20',
  storeRefundId: '13',
  build(scenario, options = {}) {
    const order = {
      id: 20,
      status: 'completed',
      currency: 'USD',
      total: '18.00',
      date_paid: '2026-10-07T14:02:59',
      refunds: [],
      meta_data: [{ id: 1, key: 'lumio_delivered_date', value: '2026-12-10' }],
    };
    const meta = [{ key: 'gateway_request_id', value: REQUEST_ID }];
    const { fetchImpl, requests } = counting((url, init) => {
      if (scenario === 'down') throw LOST;
      const refunds = url.pathname.endsWith('/refunds');
      if (init.method === 'POST' && refunds) {
        if (scenario === 'refund-lost') throw LOST;
        if (scenario === 'refund-refused') {
          return json(
            { code: 'woocommerce_rest_cannot_create_order_refund', message: 'Invalid refund amount.' },
            500,
          );
        }
        return json({ id: 13, amount: '18.00', meta_data: meta }, 201);
      }
      if (refunds) {
        if (scenario === 'refund-found') return json([{ id: 13, amount: '18.00', meta_data: meta }]);
        if (scenario === 'refund-duplicate') {
          return json([
            { id: 13, amount: '18.00', meta_data: meta },
            { id: 14, amount: '18.00', meta_data: meta },
          ]);
        }
        return json([]);
      }
      if (scenario === 'missing') {
        return json({ code: 'woocommerce_rest_shop_order_invalid_id', message: 'Invalid ID.' }, 404);
      }
      return json(order);
    });
    const adapter = createWooAdapter({
      baseUrl: 'http://localhost:8080',
      readKeys: { key: 'ck_read_key', secret: 'cs_read_secret' },
      writeKeys: options.readOnly === true ? null : { key: 'ck_write_key', secret: 'cs_write_secret' },
      deliveredMetaKey: 'lumio_delivered_date',
      refundFlags: { apiRefund: false, apiRestock: false },
      fetchImpl,
    });
    return { adapter, requests };
  },
};

// Shopify Admin API 2026-10 (measured on a dev store, M1-M3).
const shopify: Driver = {
  platform: 'shopify',
  orderId: '19125480423660',
  storeRefundId: '1123928309996',
  build(scenario, options = {}) {
    const money = (amount: string) => ({ shopMoney: { amount, currencyCode: 'USD' } });
    const orderId = '19125480423660';
    const note = `Action Gateway request ${REQUEST_ID}`;
    const refund = (id: string) => ({ legacyResourceId: id, note, totalRefundedSet: money('18.0') });
    const { fetchImpl, requests } = counting((url, init) => {
      if (scenario === 'down') throw LOST;
      if (url.pathname === '/admin/oauth/access_token') {
        return json({ access_token: 'shpat_contract_token_0001', scope: 'orders', expires_in: 86399 });
      }
      const query = String((JSON.parse(String(init.body)) as { query: string }).query);
      const operation = /^(?:query|mutation) (\w+)/.exec(query)?.[1];
      if (scenario === 'missing') return json({ data: { order: null } });
      if (operation === 'GatewayOrder') {
        return json({
          data: {
            order: {
              legacyResourceId: orderId,
              cancelledAt: null,
              displayFinancialStatus: 'PAID',
              displayFulfillmentStatus: 'FULFILLED',
              currencyCode: 'USD',
              presentmentCurrencyCode: 'USD',
              totalPriceSet: money('18.0'),
              totalRefundedSet: money('0.0'),
              fulfillments: [{ status: 'SUCCESS', deliveredAt: '2026-12-10T16:26:23Z' }],
            },
          },
        });
      }
      if (operation === 'GatewayRefundSource') {
        const sale = {
          id: 'gid://shopify/OrderTransaction/21061860917484',
          kind: 'SALE',
          status: 'SUCCESS',
          gateway: 'manual',
        };
        return json({
          data: {
            order: {
              legacyResourceId: orderId,
              currencyCode: 'USD',
              presentmentCurrencyCode: 'USD',
              transactions: [sale],
            },
          },
        });
      }
      if (operation === 'GatewayRefund') {
        if (scenario === 'refund-lost') throw LOST;
        if (scenario === 'refund-refused') {
          return json({
            data: {
              refundCreate: {
                refund: null,
                userErrors: [{ field: null, message: 'Refund amount is greater than net payment received' }],
              },
            },
          });
        }
        return json({
          data: {
            refundCreate: {
              refund: { legacyResourceId: '1123928309996', totalRefundedSet: money('18.0') },
              userErrors: [],
            },
          },
        });
      }
      if (operation === 'GatewayFindRefund') {
        const refunds =
          scenario === 'refund-found'
            ? [refund('1123928309996')]
            : scenario === 'refund-duplicate'
              ? [refund('1123928309996'), refund('1123928309997')]
              : [];
        return json({ data: { order: { legacyResourceId: orderId, refunds } } });
      }
      throw new Error(`contract fake: unexpected operation ${String(operation)}`);
    });
    const client = (letter: string) => ({
      clientId: letter.repeat(32),
      clientSecret: `shpss_${letter}_secret_value`,
    });
    const shop = 'lumio-gateway-demo';
    const adapter = createShopifyAdapter({
      shop,
      readTokens: createTokenSource({ shop, client: client('a'), fetchImpl }),
      writeTokens: options.readOnly === true ? null : createTokenSource({ shop, client: client('b'), fetchImpl }),
      timeZone: 'UTC',
      fetchImpl,
    });
    return { adapter, requests };
  },
};

let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  stderr.mockRestore();
});

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return 'no error';
}

describe.each([woo, shopify])('store adapter contract: $platform', (driver) => {
  const refundRequest = { orderId: driver.orderId, amountCents: 1800, requestId: REQUEST_ID };
  const findRequest = { orderId: driver.orderId, requestId: REQUEST_ID };

  it('names its platform', () => {
    expect(driver.build('delivered').adapter.platform).toBe(driver.platform);
  });

  describe('getOrder', () => {
    it('a delivered order: the same platform-neutral snapshot', async () => {
      expect(await driver.build('delivered').adapter.getOrder(driver.orderId)).toEqual({
        orderId: driver.orderId,
        status: 'completed',
        paid: true,
        currency: 'USD',
        totalCents: 1800,
        refundedCents: 0,
        deliveredOn: '2026-12-10',
      });
    });

    it('no such order -> StoreError NOT_FOUND', async () => {
      const error = await thrown(driver.build('missing').adapter.getOrder(driver.orderId));
      expect(error).toBeInstanceOf(StoreError);
      expect((error as StoreError).kind).toBe('NOT_FOUND');
    });

    it('no answer -> StoreError UNAVAILABLE', async () => {
      const error = await thrown(driver.build('down').adapter.getOrder(driver.orderId));
      expect((error as StoreError).kind).toBe('UNAVAILABLE');
    });

    it('an id that cannot exist -> NOT_FOUND without any request', async () => {
      const built = driver.build('delivered');
      expect(((await thrown(built.adapter.getOrder('abc'))) as StoreError).kind).toBe('NOT_FOUND');
      expect(built.requests()).toBe(0);
    });
  });

  describe('createRefund: three outcomes', () => {
    it('created, with the store refund id and the amount the store recorded', async () => {
      expect(await driver.build('refund-created').adapter.createRefund(refundRequest)).toEqual({
        outcome: 'created',
        storeRefundId: driver.storeRefundId,
        amountCents: 1800,
      });
    });

    it('refused by the store -> rejected STORE_REFUSED', async () => {
      expect(await driver.build('refund-refused').adapter.createRefund(refundRequest)).toEqual({
        outcome: 'rejected',
        reason: 'STORE_REFUSED',
      });
    });

    it('no answer to the refund -> unknown (never "failed")', async () => {
      expect(await driver.build('refund-lost').adapter.createRefund(refundRequest)).toEqual({ outcome: 'unknown' });
    });

    it('read-only -> rejected WRITE_KEY_MISSING without any request', async () => {
      const built = driver.build('refund-created', { readOnly: true });
      expect(await built.adapter.createRefund(refundRequest)).toEqual({
        outcome: 'rejected',
        reason: 'WRITE_KEY_MISSING',
      });
      expect(built.requests()).toBe(0);
    });

    it('an id that cannot exist -> rejected ORDER_NOT_FOUND without any request', async () => {
      const built = driver.build('refund-created');
      expect(await built.adapter.createRefund({ ...refundRequest, orderId: 'abc' })).toEqual({
        outcome: 'rejected',
        reason: 'ORDER_NOT_FOUND',
      });
      expect(built.requests()).toBe(0);
    });

    it('a request id that is not a lowercase UUID is our bug: throws, nothing sent', async () => {
      const built = driver.build('refund-created');
      const error = await thrown(built.adapter.createRefund({ ...refundRequest, requestId: 'x' }));
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(StoreError);
      expect(built.requests()).toBe(0);
    });
  });

  describe('findRefund: four outcomes', () => {
    it('found', async () => {
      expect(await driver.build('refund-found').adapter.findRefund(findRequest)).toEqual({
        outcome: 'found',
        storeRefundId: driver.storeRefundId,
        amountCents: 1800,
      });
    });

    it('absent, only for an order that is still there', async () => {
      expect(await driver.build('refund-absent').adapter.findRefund(findRequest)).toEqual({ outcome: 'absent' });
      expect(await driver.build('missing').adapter.findRefund(findRequest)).toEqual({ outcome: 'unknown' });
    });

    it('duplicate: every id, never one picked', async () => {
      const result = await driver.build('refund-duplicate').adapter.findRefund(findRequest);
      expect(result.outcome).toBe('duplicate');
      expect(result.outcome === 'duplicate' ? result.storeRefundIds : []).toHaveLength(2);
    });

    it('unknown when nothing answers', async () => {
      expect(await driver.build('down').adapter.findRefund(findRequest)).toEqual({ outcome: 'unknown' });
    });

    it('works read-only (reconciliation holds no write key or write app)', async () => {
      expect((await driver.build('refund-found', { readOnly: true }).adapter.findRefund(findRequest)).outcome).toBe(
        'found',
      );
    });
  });

  it('cancelOrder never throws for a store answer; read-only never sends anything', async () => {
    const built = driver.build('delivered', { readOnly: true });
    const result = await built.adapter.cancelOrder({ orderId: driver.orderId, requestId: REQUEST_ID });
    expect(result.outcome).toBe('rejected');
    expect(built.requests()).toBe(0);
  });
});

describe('store adapter contract: what differs on purpose', () => {
  it('cancel: WooCommerce cancels; Shopify refuses without a request (cancel_order is off)', async () => {
    const wooBuilt = woo.build('delivered');
    const cancelled = { id: 20, status: 'cancelled' };
    const wooCancel = createWooAdapter({
      baseUrl: 'http://localhost:8080',
      readKeys: { key: 'ck_read_key', secret: 'cs_read_secret' },
      writeKeys: { key: 'ck_write_key', secret: 'cs_write_secret' },
      deliveredMetaKey: 'lumio_delivered_date',
      refundFlags: { apiRefund: false, apiRestock: false },
      fetchImpl: async () => json(cancelled),
    });
    expect(await wooCancel.cancelOrder({ orderId: '20', requestId: REQUEST_ID })).toEqual({ outcome: 'cancelled' });
    expect(wooBuilt.adapter.platform).toBe('woocommerce');

    const shopifyBuilt = shopify.build('delivered');
    expect(await shopifyBuilt.adapter.cancelOrder({ orderId: shopify.orderId, requestId: REQUEST_ID })).toEqual({
      outcome: 'rejected',
      reason: 'INVALID_REQUEST',
    });
    expect(shopifyBuilt.requests()).toBe(0);
  });
});