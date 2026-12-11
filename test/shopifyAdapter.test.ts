import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShopifyAdapter, refundNote } from '../src/shopify/adapter.js';
import { createTokenSource } from '../src/shopify/token.js';
import { StoreError, type StoreErrorKind } from '../src/store/errors.js';
import type { FetchLike } from '../src/woo/request.js';

// The Shopify adapter against a fake Shopify (no network). Answers are shaped like the ones measured on
// the dev store: M1 (order #1001 fields), M2 (refundCreate, over-refund userError, replay), M3 (tokens,
// ACCESS_DENIED next to data).

const SHOP = 'lumio-gateway-demo';
const READ_CLIENT = { clientId: 'a'.repeat(32), clientSecret: 'shpss_read_secret_never_printed' };
const WRITE_CLIENT = { clientId: 'b'.repeat(32), clientSecret: 'shpss_write_secret_never_printed' };
const ORDER_ID = '19125480423660';
const ORDER_GID = `gid://shopify/Order/${ORDER_ID}`;
const SALE_GID = 'gid://shopify/OrderTransaction/21061860917484';
const REQUEST_ID = '5a938b33-2a66-409b-98f2-94c150f20577';
const NOTE = `Action Gateway request ${REQUEST_ID}`;
const COST = { cost: { requestedQueryCost: 5, actualQueryCost: 5 } };

type App = 'read' | 'write';
type Call = {
  kind: 'token' | 'graphql';
  app: App;
  operation?: string;
  query?: string;
  variables?: Record<string, unknown>;
  token?: string;
};
type Reply = Response | Error;
type Handler = Reply | ((call: Call, count: number) => Reply);
// Keys: 'token:read', 'token:write' or a GraphQL operation name (GatewayOrder, GatewayRefundSource,
// GatewayRefund, GatewayFindRefund).
type Handlers = Partial<Record<string, Handler>>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function data(value: unknown): Response {
  return json({ data: value, extensions: COST });
}

function money(amount: string, currencyCode = 'USD') {
  return { shopMoney: { amount, currencyCode } };
}

/** Order #1001 as measured in M1-d: paid, fulfilled, marked delivered. */
function order(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    legacyResourceId: ORDER_ID,
    cancelledAt: null,
    displayFinancialStatus: 'PAID',
    displayFulfillmentStatus: 'FULFILLED',
    currencyCode: 'USD',
    presentmentCurrencyCode: 'USD',
    totalPriceSet: money('18.0'),
    totalRefundedSet: money('0.0'),
    fulfillments: [{ status: 'SUCCESS', deliveredAt: '2026-12-10T16:26:23Z' }],
    ...overrides,
  };
}

/** The refund source of #1001 (M2-1): one SALE, SUCCESS, gateway "manual". */
function saleOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    legacyResourceId: ORDER_ID,
    currencyCode: 'USD',
    presentmentCurrencyCode: 'USD',
    transactions: [{ id: SALE_GID, kind: 'SALE', status: 'SUCCESS', gateway: 'manual' }],
    ...overrides,
  };
}

/** The refundCreate answer of M2-3 (payload "order" included: the adapter must not use it). */
function created(overrides: Record<string, unknown> = {}): Response {
  return data({
    refundCreate: {
      refund: { legacyResourceId: '1123928309996', totalRefundedSet: money('18.0'), ...overrides },
      order: { id: ORDER_GID, displayFinancialStatus: 'REFUNDED' },
      userErrors: [],
    },
  });
}

/** M2-2: an over-refund. No code, a message that must never come through. */
const OVER_REFUND = {
  refundCreate: {
    refund: null,
    order: { id: ORDER_GID, displayFinancialStatus: 'PAID' },
    userErrors: [{ field: null, message: 'Refund amount $19.00 is greater than net payment received $18.00' }],
  },
};

function fakeShopify(handlers: Handlers) {
  const calls: Call[] = [];
  const tokenCount: Record<App, number> = { read: 0, write: 0 };
  const counts = new Map<string, number>();
  const fetchImpl: FetchLike = async (url, init) => {
    let call: Call;
    if (url.pathname === '/admin/oauth/access_token') {
      const form = new URLSearchParams(String(init.body));
      const app: App = form.get('client_id') === WRITE_CLIENT.clientId ? 'write' : 'read';
      call = { kind: 'token', app };
    } else {
      const headers = init.headers as Record<string, string>;
      const token = headers['X-Shopify-Access-Token'] ?? '';
      const body = JSON.parse(String(init.body)) as { query: string; variables?: Record<string, unknown> };
      const operation = /^(?:query|mutation) (\w+)/.exec(body.query)?.[1] ?? '?';
      const app: App = token.startsWith('shpat_write') ? 'write' : 'read';
      call = {
        kind: 'graphql',
        app,
        operation,
        query: body.query,
        token,
        ...(body.variables ? { variables: body.variables } : {}),
      };
    }
    calls.push(call);
    const key = call.kind === 'token' ? `token:${call.app}` : (call.operation ?? '?');
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    let handler = handlers[key];
    if (handler === undefined && call.kind === 'token') {
      tokenCount[call.app] += 1;
      const token = `shpat_${call.app}_token_${String(tokenCount[call.app]).padStart(4, '0')}`;
      handler = json({ access_token: token, scope: `${call.app}_orders`, expires_in: 86399 });
    }
    if (handler === undefined) throw new Error(`fake Shopify: no answer for ${key}`);
    const reply = typeof handler === 'function' ? handler(call, count) : handler;
    if (reply instanceof Error) throw reply;
    return reply.clone();
  };
  return { fetchImpl, calls };
}

function setup(handlers: Handlers, options: { write?: boolean; timeZone?: string } = {}) {
  const fake = fakeShopify(handlers);
  const readTokens = createTokenSource({ shop: SHOP, client: READ_CLIENT, fetchImpl: fake.fetchImpl });
  const writeTokens =
    options.write === false
      ? null
      : createTokenSource({ shop: SHOP, client: WRITE_CLIENT, fetchImpl: fake.fetchImpl });
  const adapter = createShopifyAdapter({
    shop: SHOP,
    readTokens,
    writeTokens,
    timeZone: options.timeZone ?? 'UTC',
    fetchImpl: fake.fetchImpl,
  });
  const graphql = (operation: string) => fake.calls.filter((c) => c.kind === 'graphql' && c.operation === operation);
  return { adapter, calls: fake.calls, graphql };
}

async function errorKind(promise: Promise<unknown>): Promise<StoreErrorKind | 'no error' | 'other error'> {
  try {
    await promise;
    return 'no error';
  } catch (error) {
    return error instanceof StoreError ? error.kind : 'other error';
  }
}

let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  stderr.mockRestore();
});

describe('createShopifyAdapter', () => {
  it('is the Shopify platform and sends nothing when created', () => {
    const { adapter, calls } = setup({});
    expect(adapter.platform).toBe('shopify');
    expect(calls).toEqual([]);
  });

  it.each(['Istanbul', 'UTC+3', ''])('refuses the time zone %j (our bug: the policy file is checked)', (timeZone) => {
    expect(() => setup({}, { timeZone })).toThrow('Shopify adapter: the time zone is not valid');
  });

  it.each(['', 'Lumio', 'lumio.evil.com', 'lumio/x'])('refuses the shop %j (our bug: .env is checked)', (shop) => {
    const tokens = createTokenSource({ shop: SHOP, client: READ_CLIENT });
    expect(() => createShopifyAdapter({ shop, readTokens: tokens, writeTokens: null, timeZone: 'UTC' })).toThrow(
      'Shopify adapter: the shop name has characters that are not allowed',
    );
  });

  it('the refund note carries the request id', () => {
    expect(refundNote(REQUEST_ID)).toBe(NOTE);
  });
});

describe('Shopify adapter: getOrder', () => {
  it('returns the platform-neutral snapshot of order #1001 (M1-d), read with the read app', async () => {
    const { adapter, calls, graphql } = setup({ GatewayOrder: data({ order: order() }) });
    expect(await adapter.getOrder(ORDER_ID)).toEqual({
      orderId: ORDER_ID,
      status: 'completed',
      paid: true,
      currency: 'USD',
      totalCents: 1800,
      refundedCents: 0,
      deliveredOn: '2026-12-10',
    });
    expect(calls.map((c) => `${c.kind}:${c.app}`)).toEqual(['token:read', 'graphql:read']);
    expect(graphql('GatewayOrder')[0]?.variables).toEqual({ id: ORDER_GID });
  });

  it('asks for no customer field at all', async () => {
    const { adapter, graphql } = setup({ GatewayOrder: data({ order: order() }) });
    await adapter.getOrder(ORDER_ID);
    const query = graphql('GatewayOrder')[0]?.query ?? '';
    for (const field of ['customer', 'email', 'phone', 'Address', 'name', 'note', 'billing', 'shipping']) {
      expect(query).not.toContain(field);
    }
  });

  it('never uses the write app for a read', async () => {
    const { adapter, calls } = setup({ GatewayOrder: data({ order: order() }) });
    await adapter.getOrder(ORDER_ID);
    expect(calls.some((c) => c.app === 'write')).toBe(false);
  });

  it.each([
    ['PAID', 'FULFILLED', null, 'completed'],
    ['PARTIALLY_REFUNDED', 'FULFILLED', null, 'completed'],
    ['PAID', 'UNFULFILLED', null, 'processing'],
    ['PARTIALLY_REFUNDED', 'UNFULFILLED', null, 'processing'],
    ['REFUNDED', 'FULFILLED', null, 'refunded'],
    ['REFUNDED', 'UNFULFILLED', null, 'refunded'],
    ['PAID', 'FULFILLED', '2026-12-10T17:00:00Z', 'cancelled'],
    ['REFUNDED', 'FULFILLED', '2026-12-10T17:00:00Z', 'cancelled'],
    ['PAID', 'PARTIALLY_FULFILLED', null, 'other'],
    ['PAID', 'IN_PROGRESS', null, 'other'],
    ['PENDING', 'FULFILLED', null, 'other'],
    ['AUTHORIZED', 'UNFULFILLED', null, 'other'],
    ['PARTIALLY_PAID', 'FULFILLED', null, 'other'],
    ['VOIDED', 'UNFULFILLED', null, 'other'],
    [null, 'FULFILLED', null, 'other'],
    ['SOMETHING_NEW', 'FULFILLED', null, 'other'],
  ])('financial %s + fulfillment %s + cancelledAt %s -> %s', async (financial, fulfillment, cancelledAt, status) => {
    const answer = order({
      displayFinancialStatus: financial,
      displayFulfillmentStatus: fulfillment,
      cancelledAt,
    });
    const { adapter } = setup({ GatewayOrder: data({ order: answer }) });
    expect((await adapter.getOrder(ORDER_ID)).status).toBe(status);
  });

  it('"closed" (archived in the admin right after fulfillment) changes nothing', async () => {
    const { adapter } = setup({
      GatewayOrder: data({ order: order({ closed: true, closedAt: '2026-12-10T16:23:19Z' }) }),
    });
    expect((await adapter.getOrder(ORDER_ID)).status).toBe('completed');
  });

  it.each([
    ['PAID', true],
    ['PARTIALLY_REFUNDED', true],
    ['REFUNDED', true],
    ['PENDING', false],
    ['AUTHORIZED', false],
    ['PARTIALLY_PAID', false],
    ['VOIDED', false],
    ['EXPIRED', false],
    [null, false],
  ])('displayFinancialStatus %s -> paid %s', async (financial, paid) => {
    const { adapter } = setup({ GatewayOrder: data({ order: order({ displayFinancialStatus: financial }) }) });
    expect((await adapter.getOrder(ORDER_ID)).paid).toBe(paid);
  });

  it('money in Shopify\'s format: "18.0" and a refunded total', async () => {
    const answer = order({ totalPriceSet: money('89.5'), totalRefundedSet: money('25.25') });
    const { adapter } = setup({ GatewayOrder: data({ order: answer }) });
    const snapshot = await adapter.getOrder(ORDER_ID);
    expect([snapshot.totalCents, snapshot.refundedCents]).toEqual([8950, 2525]);
  });

  it.each([
    ['three decimals', { totalPriceSet: money('18.005') }],
    ['a comma', { totalPriceSet: money('1,50') }],
    ['a negative total', { totalPriceSet: money('-18.0') }],
    ['a negative refunded total', { totalRefundedSet: money('-1.0') }],
    [
      'a lowercase currency',
      {
        currencyCode: 'usd',
        presentmentCurrencyCode: 'usd',
        totalPriceSet: money('18.0', 'usd'),
        totalRefundedSet: money('0.0', 'usd'),
      },
    ],
    ['a total in another currency', { totalPriceSet: money('18.0', 'EUR') }],
    ['a refunded total in another currency', { totalRefundedSet: money('0.0', 'EUR') }],
    ['an order paid in another currency', { presentmentCurrencyCode: 'EUR' }],
  ])('%s -> BAD_RESPONSE', async (_label, overrides) => {
    const { adapter } = setup({ GatewayOrder: data({ order: order(overrides) }) });
    expect(await errorKind(adapter.getOrder(ORDER_ID))).toBe('BAD_RESPONSE');
  });

  describe('deliveredOn', () => {
    async function delivered(fulfillments: unknown[], timeZone = 'UTC') {
      const { adapter } = setup({ GatewayOrder: data({ order: order({ fulfillments }) }) }, { timeZone });
      return (await adapter.getOrder(ORDER_ID)).deliveredOn;
    }

    it('fulfilled but not marked delivered (M1-c) -> null', async () => {
      expect(await delivered([{ status: 'SUCCESS', deliveredAt: null }])).toBeNull();
    });

    it('no fulfillment -> null', async () => {
      expect(await delivered([])).toBeNull();
    });

    it('several delivered fulfillments -> the latest date', async () => {
      const fulfillments = [
        { status: 'SUCCESS', deliveredAt: '2026-12-08T10:00:00Z' },
        { status: 'SUCCESS', deliveredAt: '2026-12-10T09:00:00.123Z' },
        { status: 'SUCCESS', deliveredAt: '2026-12-09T23:59:59Z' },
      ];
      expect(await delivered(fulfillments)).toBe('2026-12-10');
    });

    it('one delivered and one not -> null', async () => {
      const fulfillments = [
        { status: 'SUCCESS', deliveredAt: '2026-12-10T16:26:23Z' },
        { status: 'SUCCESS', deliveredAt: null },
      ];
      expect(await delivered(fulfillments)).toBeNull();
      expect(await delivered([...fulfillments].reverse())).toBeNull();
    });

    it.each(['CANCELLED', 'ERROR', 'FAILURE', 'OPEN', 'PENDING'])('a %s fulfillment -> null', async (status) => {
      const fulfillments = [
        { status: 'SUCCESS', deliveredAt: '2026-12-10T16:26:23Z' },
        { status, deliveredAt: '2026-12-10T16:26:23Z' },
      ];
      expect(await delivered(fulfillments)).toBeNull();
    });

    it('a full page of 50 fulfillments may hide more -> null; 49 are all of them', async () => {
      const one = { status: 'SUCCESS', deliveredAt: '2026-12-10T16:26:23Z' };
      expect(await delivered(Array.from({ length: 50 }, () => one))).toBeNull();
      expect(await delivered(Array.from({ length: 49 }, () => one))).toBe('2026-12-10');
    });

    it('the calendar date in the policy time zone', async () => {
      const late = [{ status: 'SUCCESS', deliveredAt: '2026-12-10T22:30:00Z' }];
      expect(await delivered(late, 'UTC')).toBe('2026-12-10');
      expect(await delivered(late, 'Europe/Istanbul')).toBe('2026-12-11');
      expect(await delivered(late, 'America/Los_Angeles')).toBe('2026-12-10');
    });

    it.each([
      '2026-12-10',
      '2026-12-10T16:26:23+03:00',
      '2026-12-10T16:26:23+00:00',
      '2026-12-10 16:26:23Z',
      '2026-02-30T00:00:00Z',
      '2026-12-10T24:00:00Z',
      '2026-13-01T00:00:00Z',
      'yesterday',
    ])("a delivery time %j that is not Shopify's format -> BAD_RESPONSE", async (deliveredAt) => {
      const fulfillments = [{ status: 'SUCCESS', deliveredAt }];
      const { adapter } = setup({ GatewayOrder: data({ order: order({ fulfillments }) }) });
      expect(await errorKind(adapter.getOrder(ORDER_ID))).toBe('BAD_RESPONSE');
    });

    it('a malformed time is refused even next to a fulfillment that is not delivered', async () => {
      const fulfillments = [
        { status: 'SUCCESS', deliveredAt: null },
        { status: 'SUCCESS', deliveredAt: '2026-02-30T00:00:00Z' },
      ];
      const { adapter } = setup({ GatewayOrder: data({ order: order({ fulfillments }) }) });
      expect(await errorKind(adapter.getOrder(ORDER_ID))).toBe('BAD_RESPONSE');
    });
  });

  it('Shopify has no such order (order: null) -> NOT_FOUND', async () => {
    const { adapter } = setup({ GatewayOrder: data({ order: null }) });
    expect(await errorKind(adapter.getOrder(ORDER_ID))).toBe('NOT_FOUND');
  });

  it.each([
    ['another order id', data({ order: order({ legacyResourceId: '19125480423661' }) })],
    ['a missing field', data({ order: (({ fulfillments: _f, ...rest }) => rest)(order()) })],
    ['data without order', data({})],
    ['order of the wrong type', data({ order: 'x' })],
  ])('%s -> BAD_RESPONSE', async (_label, answer) => {
    const { adapter } = setup({ GatewayOrder: answer });
    expect(await errorKind(adapter.getOrder(ORDER_ID))).toBe('BAD_RESPONSE');
  });

  it('ACCESS_DENIED next to data (M3 c2) -> AUTH, never an empty value', async () => {
    const answer = json({
      data: { order: order({ fulfillments: null }) },
      errors: [{ message: 'Access denied for fulfillments field.', extensions: { code: 'ACCESS_DENIED' } }],
    });
    const { adapter } = setup({ GatewayOrder: answer });
    expect(await errorKind(adapter.getOrder(ORDER_ID))).toBe('AUTH');
  });

  it('no answer -> UNAVAILABLE; the read app refused -> AUTH', async () => {
    expect(await errorKind(setup({ GatewayOrder: new TypeError('fetch failed') }).adapter.getOrder(ORDER_ID))).toBe(
      'UNAVAILABLE',
    );
    const refused = setup({ 'token:read': json({ error: 'invalid_client' }, 401) });
    expect(await errorKind(refused.adapter.getOrder(ORDER_ID))).toBe('AUTH');
  });

  it.each(['0', '-1', '01', 'abc', '', ' 1', '1.5', '9007199254740992', '12345678901234567', '1e3'])(
    'order id %j cannot exist -> NOT_FOUND without any request',
    async (orderId) => {
      const { adapter, calls } = setup({ GatewayOrder: data({ order: order() }) });
      expect(await errorKind(adapter.getOrder(orderId))).toBe('NOT_FOUND');
      expect(calls).toEqual([]);
    },
  );

  it('the largest safe order id is still asked for', async () => {
    const id = '9007199254740991';
    const { adapter, graphql } = setup({ GatewayOrder: data({ order: order({ legacyResourceId: id }) }) });
    expect((await adapter.getOrder(id)).orderId).toBe(id);
    expect(graphql('GatewayOrder')[0]?.variables).toEqual({ id: `gid://shopify/Order/${id}` });
  });
});

describe('Shopify adapter: createRefund', () => {
  const REQUEST = { orderId: ORDER_ID, amountCents: 1800, requestId: REQUEST_ID };

  function refundSetup(refund: Handler = created(), source: Handler = data({ order: saleOrder() })) {
    return setup({ GatewayRefundSource: source, GatewayRefund: refund });
  }

  it('created (M2-3): the sale is read with the read app, the refund sent once with the write app', async () => {
    const { adapter, calls } = refundSetup();
    expect(await adapter.createRefund(REQUEST)).toEqual({
      outcome: 'created',
      storeRefundId: '1123928309996',
      amountCents: 1800,
    });
    expect(calls.map((c) => `${c.kind}:${c.app}:${c.operation ?? ''}`)).toEqual([
      'token:read:',
      'graphql:read:GatewayRefundSource',
      'token:write:',
      'graphql:write:GatewayRefund',
    ]);
  });

  it('sends the measured input: our note, no notification, one REFUND against the SALE, no line items', async () => {
    const { adapter, graphql } = refundSetup();
    await adapter.createRefund({ ...REQUEST, amountCents: 1850 });
    const sent = graphql('GatewayRefund')[0];
    expect(sent?.variables).toEqual({
      input: {
        orderId: ORDER_GID,
        note: NOTE,
        notify: false,
        transactions: [
          { orderId: ORDER_GID, parentId: SALE_GID, kind: 'REFUND', gateway: 'manual', amount: '18.50' },
        ],
      },
    });
    expect(graphql('GatewayRefundSource')[0]?.variables).toEqual({ id: ORDER_GID });
  });

  it('the idempotency key is our request id, in the directive measured in M2', async () => {
    const { adapter, graphql } = refundSetup();
    await adapter.createRefund(REQUEST);
    const query = graphql('GatewayRefund')[0]?.query ?? '';
    expect(query).toContain(`refundCreate(input: $input) @idempotent(key: "${REQUEST_ID}") {`);
    expect(query).not.toContain('order {'); // the payload's order is never asked for, never used
  });

  it('the gateway of the sale is sent back unchanged', async () => {
    const source = data({
      order: saleOrder({ transactions: [{ id: SALE_GID, kind: 'SALE', status: 'SUCCESS', gateway: 'bogus' }] }),
    });
    const { adapter, graphql } = refundSetup(created(), source);
    await adapter.createRefund(REQUEST);
    const input = graphql('GatewayRefund')[0]?.variables?.input as { transactions: { gateway: string }[] };
    expect(input.transactions[0]?.gateway).toBe('bogus');
  });

  it('an order in another shop currency: the refund is read in that currency', async () => {
    const source = data({ order: saleOrder({ currencyCode: 'EUR', presentmentCurrencyCode: 'EUR' }) });
    const { adapter } = refundSetup(created({ totalRefundedSet: money('18.0', 'EUR') }), source);
    expect(await adapter.createRefund(REQUEST)).toEqual({
      outcome: 'created',
      storeRefundId: '1123928309996',
      amountCents: 1800,
    });
  });

  it('a bug in our own code while reading (not a StoreError) is thrown, never turned into a rejection', async () => {
    const broken = { getToken: () => Promise.reject(new Error('our bug')), invalidate: () => {} };
    const fake = fakeShopify({ GatewayRefundSource: data({ order: saleOrder() }), GatewayRefund: created() });
    const brokenRead = createShopifyAdapter({
      shop: SHOP,
      readTokens: broken,
      writeTokens: createTokenSource({ shop: SHOP, client: WRITE_CLIENT, fetchImpl: fake.fetchImpl }),
      timeZone: 'UTC',
      fetchImpl: fake.fetchImpl,
    });
    await expect(brokenRead.createRefund(REQUEST)).rejects.toThrow('our bug');
    const brokenWrite = createShopifyAdapter({
      shop: SHOP,
      readTokens: createTokenSource({ shop: SHOP, client: READ_CLIENT, fetchImpl: fake.fetchImpl }),
      writeTokens: broken,
      timeZone: 'UTC',
      fetchImpl: fake.fetchImpl,
    });
    await expect(brokenWrite.createRefund(REQUEST)).rejects.toThrow('our bug');
    expect(fake.calls.some((c) => c.operation === 'GatewayRefund')).toBe(false);
  });

  it("the store recorded another amount: created with the store's amount (the flow warns)", async () => {
    const { adapter } = refundSetup(created({ totalRefundedSet: money('17.0') }));
    expect(await adapter.createRefund(REQUEST)).toEqual({
      outcome: 'created',
      storeRefundId: '1123928309996',
      amountCents: 1700,
    });
  });

  it('a replay with the same key (M2-4) is the same refund: created, still one request', async () => {
    const { adapter, graphql } = refundSetup();
    const first = await adapter.createRefund(REQUEST);
    const second = await adapter.createRefund(REQUEST);
    expect(second).toEqual(first);
    expect(graphql('GatewayRefund')).toHaveLength(2); // one per call, never repeated inside a call
  });

  it('over-refund (M2-2): rejected STORE_REFUSED, the message never comes through', async () => {
    const { adapter } = refundSetup(data(OVER_REFUND));
    const result = await adapter.createRefund(REQUEST);
    expect(result).toEqual({ outcome: 'rejected', reason: 'STORE_REFUSED' });
    expect(JSON.stringify(result)).not.toContain('greater');
    expect(JSON.stringify(stderr.mock.calls)).not.toContain('greater');
  });

  it('a refund AND userErrors: the refund exists -> created', async () => {
    const answer = data({
      refundCreate: {
        refund: { legacyResourceId: '77', totalRefundedSet: money('18.0') },
        userErrors: [{ field: null, message: 'x' }],
      },
    });
    expect(await refundSetup(answer).adapter.createRefund(REQUEST)).toEqual({
      outcome: 'created',
      storeRefundId: '77',
      amountCents: 1800,
    });
  });

  it.each([
    ['no answer', new TypeError('fetch failed')],
    ['a body cut off', new Response('{"data":{"refundCreate":', { status: 200 })],
    ['HTTP 403', json({ errors: 'Forbidden' }, 403)],
    ['HTTP 429', json({ errors: 'Throttled' }, 429)],
    ['HTTP 500', json({ errors: 'Internal error' }, 500)],
    ['HTTP 502 without JSON', new Response('Bad gateway', { status: 502 })],
    ['THROTTLED', json({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] })],
    [
      'ACCESS_DENIED next to data',
      json({
        data: { refundCreate: { refund: null, userErrors: [] } },
        errors: [{ message: 'denied', extensions: { code: 'ACCESS_DENIED' } }],
      }),
    ],
    ['refundCreate null', data({ refundCreate: null })],
    ['no refund and no userError', data({ refundCreate: { refund: null, userErrors: [] } })],
    ['an unreadable refund id', created({ legacyResourceId: 'abc' })],
    ['an unreadable amount', created({ totalRefundedSet: money('1,50') })],
    ['a negative amount', created({ totalRefundedSet: money('-18.0') })],
    ['an amount in another currency', created({ totalRefundedSet: money('18.0', 'EUR') })],
    ['a wrong shape', data({ refundCreate: { refund: { id: 'gid://shopify/Refund/1' }, userErrors: [] } })],
    ['no data', data(null)],
  ])('%s -> unknown, never retried', async (_label, answer) => {
    const { adapter, graphql } = refundSetup(answer);
    expect(await adapter.createRefund(REQUEST)).toEqual({ outcome: 'unknown' });
    expect(graphql('GatewayRefund')).toHaveLength(1);
  });

  it('HTTP 401 on the refund -> unknown (never retried); the write token is dropped for the next call', async () => {
    const { adapter, graphql } = refundSetup((_call, count) =>
      count === 1 ? json({ errors: '[API] Invalid API key or access token' }, 401) : created(),
    );
    expect(await adapter.createRefund(REQUEST)).toEqual({ outcome: 'unknown' });
    expect(graphql('GatewayRefund')).toHaveLength(1);
    await adapter.createRefund(REQUEST);
    const tokens = graphql('GatewayRefund').map((c) => c.token);
    expect(tokens).toEqual(['shpat_write_token_0001', 'shpat_write_token_0002']);
  });

  it('read-only (no write app): WRITE_KEY_MISSING without any request', async () => {
    const fake = setup({}, { write: false });
    expect(await fake.adapter.createRefund(REQUEST)).toEqual({ outcome: 'rejected', reason: 'WRITE_KEY_MISSING' });
    expect(fake.calls).toEqual([]);
  });

  it.each(['0', 'abc', '9007199254740992'])('order id %j -> ORDER_NOT_FOUND without any request', async (orderId) => {
    const { adapter, calls } = refundSetup();
    expect(await adapter.createRefund({ ...REQUEST, orderId })).toEqual({
      outcome: 'rejected',
      reason: 'ORDER_NOT_FOUND',
    });
    expect(calls).toEqual([]);
  });

  it.each([0, -100, 18.5, Number.NaN, 2 ** 53])(
    'amount %s is our bug: throws before any request',
    async (amountCents) => {
      const { adapter, calls } = refundSetup();
      await expect(adapter.createRefund({ ...REQUEST, amountCents })).rejects.toThrow(
        'whole, positive number of cents',
      );
      expect(calls).toEqual([]);
    },
  );

  it.each([
    '',
    'not-a-uuid',
    REQUEST_ID.toUpperCase(),
    `5A938B33${REQUEST_ID.slice(8)}`,
    `${REQUEST_ID}") { x }`,
    `${REQUEST_ID}\n`,
  ])('request id %j is our bug: throws before any request (it goes into the query text)', async (requestId) => {
    const { adapter, calls } = refundSetup();
    await expect(adapter.createRefund({ ...REQUEST, requestId })).rejects.toThrow('lowercase UUID');
    expect(calls).toEqual([]);
  });

  describe('the sale to refund: anything but exactly one successful SALE -> INVALID_REQUEST, nothing sent', () => {
    const sale = (overrides: Record<string, unknown> = {}) => ({
      id: SALE_GID,
      kind: 'SALE',
      status: 'SUCCESS',
      gateway: 'manual',
      ...overrides,
    });

    it.each([
      ['no transaction', []],
      ['two successful SALEs', [sale(), sale({ id: 'gid://shopify/OrderTransaction/2' })]],
      ['a failed SALE only', [sale({ status: 'FAILURE' })]],
      ['a pending SALE only', [sale({ status: 'PENDING' })]],
      ['authorize + capture', [sale({ kind: 'AUTHORIZATION' }), sale({ kind: 'CAPTURE' })]],
      ['an unreadable SALE id', [sale({ id: 'gid://shopify/Order/1' })]],
      ['a SALE id that is not a number', [sale({ id: 'gid://shopify/OrderTransaction/abc' })]],
      ['a SALE id 0', [sale({ id: 'gid://shopify/OrderTransaction/0' })]],
      ['an empty gateway', [sale({ gateway: '' })]],
      ['a gateway with a line break', [sale({ gateway: 'manual\n' })]],
      ['a gateway longer than 255', [sale({ gateway: 'g'.repeat(256) })]],
      [
        'a full page of 50 transactions (one SALE among them)',
        [
          sale(),
          ...Array.from({ length: 49 }, (_, i) =>
            sale({ kind: 'REFUND', id: `gid://shopify/OrderTransaction/${i + 1}` }),
          ),
        ],
      ],
    ])('%s', async (_label, transactions) => {
      const { adapter, calls } = refundSetup(created(), data({ order: saleOrder({ transactions }) }));
      expect(await adapter.createRefund(REQUEST)).toEqual({ outcome: 'rejected', reason: 'INVALID_REQUEST' });
      expect(calls.some((c) => c.app === 'write')).toBe(false);
      expect(String(stderr.mock.calls.at(-1)?.[0])).toBe(
        `[shopify] order ${ORDER_ID}: the refund was not sent: the order needs exactly one successful SALE ` +
          'transaction in the shop currency.',
      );
    });

    it('one SALE among refunds and failed attempts is fine', async () => {
      const transactions = [
        sale({ status: 'FAILURE', id: 'gid://shopify/OrderTransaction/1' }),
        sale(),
        sale({ kind: 'REFUND', id: 'gid://shopify/OrderTransaction/3' }),
      ];
      const { adapter } = refundSetup(created(), data({ order: saleOrder({ transactions }) }));
      expect((await adapter.createRefund(REQUEST)).outcome).toBe('created');
    });

    it('49 transactions are all of them', async () => {
      const transactions = [
        sale(),
        ...Array.from({ length: 48 }, (_, i) =>
          sale({ kind: 'REFUND', id: `gid://shopify/OrderTransaction/${i + 1}` }),
        ),
      ];
      const { adapter } = refundSetup(created(), data({ order: saleOrder({ transactions }) }));
      expect((await adapter.createRefund(REQUEST)).outcome).toBe('created');
    });

    it.each([
      ['an order paid in another currency', { presentmentCurrencyCode: 'EUR' }],
      ['a lowercase currency', { currencyCode: 'usd', presentmentCurrencyCode: 'usd' }],
    ])('%s', async (_label, overrides) => {
      const { adapter, calls } = refundSetup(created(), data({ order: saleOrder(overrides) }));
      expect(await adapter.createRefund(REQUEST)).toEqual({ outcome: 'rejected', reason: 'INVALID_REQUEST' });
      expect(calls.some((c) => c.app === 'write')).toBe(false);
    });
  });

  describe('the read before the write fails: rejected (nothing was sent), the write app is never used', () => {
    it.each([
      ['the order is gone', data({ order: null }), 'ORDER_NOT_FOUND'],
      ['ACCESS_DENIED', json({ errors: [{ message: 'denied', extensions: { code: 'ACCESS_DENIED' } }] }), 'AUTH'],
      ['HTTP 401 twice', json({ errors: 'Invalid' }, 401), 'AUTH'],
      ['no answer', new TypeError('fetch failed'), 'STORE_UNAVAILABLE'],
      ['THROTTLED', json({ errors: [{ message: 't', extensions: { code: 'THROTTLED' } }] }), 'STORE_UNAVAILABLE'],
      ['HTTP 500', json({ errors: 'x' }, 500), 'STORE_UNAVAILABLE'],
      ['another order id', data({ order: saleOrder({ legacyResourceId: '1' }) }), 'STORE_UNAVAILABLE'],
      ['a wrong shape', data({ order: { legacyResourceId: ORDER_ID } }), 'STORE_UNAVAILABLE'],
      ['data without order', data({}), 'STORE_UNAVAILABLE'],
    ])('%s -> %s', async (_label, answer, reason) => {
      const { adapter, calls } = refundSetup(created(), answer);
      expect(await adapter.createRefund(REQUEST)).toEqual({ outcome: 'rejected', reason });
      expect(calls.some((c) => c.app === 'write')).toBe(false);
    });

    it('the read app refused its token -> AUTH', async () => {
      const fake = setup({ 'token:read': json({ error: 'invalid_client' }, 401), GatewayRefund: created() });
      expect(await fake.adapter.createRefund(REQUEST)).toEqual({ outcome: 'rejected', reason: 'AUTH' });
      expect(fake.calls.some((c) => c.app === 'write')).toBe(false);
    });
  });

  it.each([
    ['refused', json({ error: 'invalid_client' }, 401), 'AUTH'],
    ['down', new TypeError('fetch failed'), 'STORE_UNAVAILABLE'],
    ['HTTP 500', json({}, 500), 'STORE_UNAVAILABLE'],
    ['a token about to expire', json({ access_token: 'shpat_write_token_x', expires_in: 10 }), 'STORE_UNAVAILABLE'],
  ])("the write app's token request %s -> %s, no refund request", async (_label, answer, reason) => {
    const fake = setup({
      GatewayRefundSource: data({ order: saleOrder() }),
      'token:write': answer,
      GatewayRefund: created(),
    });
    expect(await fake.adapter.createRefund(REQUEST)).toEqual({ outcome: 'rejected', reason });
    expect(fake.graphql('GatewayRefund')).toEqual([]);
  });
});

describe('Shopify adapter: cancelOrder (cancel_order is off on Shopify)', () => {
  it('rejected INVALID_REQUEST without any request', async () => {
    const { adapter, calls } = setup({});
    expect(await adapter.cancelOrder({ orderId: ORDER_ID, requestId: REQUEST_ID })).toEqual({
      outcome: 'rejected',
      reason: 'INVALID_REQUEST',
    });
    expect(calls).toEqual([]);
  });

  it('a bad request id is our bug', async () => {
    const { adapter } = setup({});
    await expect(adapter.cancelOrder({ orderId: ORDER_ID, requestId: 'x' })).rejects.toThrow('lowercase UUID');
  });
});

describe('Shopify adapter: findRefund', () => {
  const REQUEST = { orderId: ORDER_ID, requestId: REQUEST_ID };
  const refund = (overrides: Record<string, unknown> = {}) => ({
    legacyResourceId: '1123928309996',
    note: NOTE,
    totalRefundedSet: money('18.0'),
    ...overrides,
  });
  const found = (refunds: unknown[]) => data({ order: { legacyResourceId: ORDER_ID, refunds } });

  it('found (M2-3 read back): one refund with our note, read with the read app', async () => {
    const { adapter, calls, graphql } = setup({ GatewayFindRefund: found([refund()]) });
    expect(await adapter.findRefund(REQUEST)).toEqual({
      outcome: 'found',
      storeRefundId: '1123928309996',
      amountCents: 1800,
    });
    expect(calls.map((c) => `${c.kind}:${c.app}`)).toEqual(['token:read', 'graphql:read']);
    expect(graphql('GatewayFindRefund')[0]?.variables).toEqual({ id: ORDER_GID });
  });

  it('absent: refunds with other notes only, in the same answer that proves the order exists', async () => {
    const others = [
      refund({ note: null, legacyResourceId: '1' }),
      refund({ note: 'Customer changed mind', legacyResourceId: '2' }),
      refund({ note: `${NOTE} `, legacyResourceId: '3' }),
      refund({ note: NOTE.toUpperCase(), legacyResourceId: '4' }),
      refund({ note: `Action Gateway request 00000000-0000-4000-8000-000000000000`, legacyResourceId: '5' }),
    ];
    const { adapter, calls } = setup({ GatewayFindRefund: found(others) });
    expect(await adapter.findRefund(REQUEST)).toEqual({ outcome: 'absent' });
    expect(calls.filter((c) => c.kind === 'graphql')).toHaveLength(1);
    expect(await setup({ GatewayFindRefund: found([]) }).adapter.findRefund(REQUEST)).toEqual({ outcome: 'absent' });
  });

  it('duplicate: two refunds with our note -> both ids, never pick one', async () => {
    const refunds = [refund({ legacyResourceId: '11' }), refund({ legacyResourceId: '12' })];
    expect(await setup({ GatewayFindRefund: found(refunds) }).adapter.findRefund(REQUEST)).toEqual({
      outcome: 'duplicate',
      storeRefundIds: ['11', '12'],
    });
  });

  it.each([
    ['the order is gone', data({ order: null })],
    ['no answer', new TypeError('fetch failed')],
    ['ACCESS_DENIED', json({ errors: [{ message: 'denied', extensions: { code: 'ACCESS_DENIED' } }] })],
    ['HTTP 401 twice', json({ errors: 'Invalid' }, 401)],
    ['HTTP 500', json({}, 500)],
    ['another order id', data({ order: { legacyResourceId: '1', refunds: [] } })],
    ['a wrong shape', data({ order: { legacyResourceId: ORDER_ID } })],
    ['data without order', data({})],
    [
      'a full page of 100 refunds',
      found(Array.from({ length: 100 }, (_, i) => refund({ note: null, legacyResourceId: String(i + 1) }))),
    ],
    ['our refund with an unreadable amount', found([refund({ totalRefundedSet: money('1,50') })])],
    ['our refund with a negative amount', found([refund({ totalRefundedSet: money('-18.0') })])],
    ['our refund with an unreadable id', found([refund({ legacyResourceId: 'gid://shopify/Refund/1' })])],
  ])('%s -> unknown', async (_label, answer) => {
    expect(await setup({ GatewayFindRefund: answer }).adapter.findRefund(REQUEST)).toEqual({ outcome: 'unknown' });
  });

  it('99 refunds are all of them', async () => {
    const refunds = Array.from({ length: 99 }, (_, i) => refund({ note: null, legacyResourceId: String(i + 1) }));
    expect(await setup({ GatewayFindRefund: found(refunds) }).adapter.findRefund(REQUEST)).toEqual({
      outcome: 'absent',
    });
  });

  it('the read app refused its token -> unknown', async () => {
    const fake = setup({ 'token:read': json({ error: 'invalid_client' }, 401) });
    expect(await fake.adapter.findRefund(REQUEST)).toEqual({ outcome: 'unknown' });
  });

  it.each(['0', 'abc', '9007199254740992'])(
    'order id %j: no refund can exist -> absent without any request',
    async (orderId) => {
      const { adapter, calls } = setup({});
      expect(await adapter.findRefund({ orderId, requestId: REQUEST_ID })).toEqual({ outcome: 'absent' });
      expect(calls).toEqual([]);
    },
  );

  it('a bad request id is our bug: throws before any request', async () => {
    const { adapter, calls } = setup({});
    await expect(adapter.findRefund({ orderId: ORDER_ID, requestId: 'x' })).rejects.toThrow('lowercase UUID');
    expect(calls).toEqual([]);
  });

  it('works without a write app (reconciliation is read-only)', async () => {
    const { adapter, calls } = setup({ GatewayFindRefund: found([refund()]) }, { write: false });
    expect((await adapter.findRefund(REQUEST)).outcome).toBe('found');
    expect(calls.some((c) => c.app === 'write')).toBe(false);
  });
});