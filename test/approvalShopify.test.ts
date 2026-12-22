import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planReconcile, type ReconcileCandidate } from '../src/actions/reconcileRefund.js';
import { handleClick, housekeepingRound, postRound } from '../src/approvals/process.js';
import { loadPlatformPolicy } from '../src/policy/policyFile.js';
import { createShopifyAdapter, refundNote } from '../src/shopify/adapter.js';
import { createTokenSource } from '../src/shopify/token.js';
import { formatCents } from '../src/woo/money.js';
import type { FetchLike } from '../src/woo/request.js';
import { ALI, clickPayload, memoryDb, memorySlack, pendingRow, processDeps } from './approvalFakes.js';

// The approval flow on Shopify: the real process, the real Shopify adapter with its token handling and the real
// config/policy.shopify.json. Fakes: the database, Slack, and Shopify itself at the HTTP level, with its state (orders
// keep their refunds, an idempotency key is used once, an over-refund is refused). The answers have the shapes
// measured on the dev store (see shopifyAdapter.test.ts). The live run on a dev store is a separate step.

const loaded = loadPlatformPolicy('shopify');
if (loaded.platform !== 'shopify') throw new Error('expected the Shopify policy');
const { refund: POLICY, approval: APPROVAL, store: STORE } = loaded.policy;

const SHOP = 'lumio-gateway-demo';
const ID = 'f6393d45-808f-45f8-96b6-be02b28e3689';
const ORDER_ID = '19125480423660';
const ORDER_GID = `gid://shopify/Order/${ORDER_ID}`;
const SALE = { id: 'gid://shopify/OrderTransaction/21061860917484', kind: 'SALE', status: 'SUCCESS', gateway: 'manual' };
const COST = { cost: { requestedQueryCost: 5, actualQueryCost: 5 } };
const SECRET = 'text from Shopify that must not come through';

type App = 'read' | 'write';
type Refund = { id: string; note: string; cents: number };
type Order = {
  totalCents: number;
  refunds: Refund[];
  cancelledAt: string | null;
  deliveredAt: string | null;
  transactions: (typeof SALE)[];
};
type RefundInput = { orderId: string; note: string; notify: boolean; transactions: Record<string, string>[] };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** override[operation or 'token:<app>'](answer) replaces that answer; it runs after Shopify has done its work. */
function shopify(change: Partial<Order> = {}) {
  const order: Order = {
    totalCents: 8900,
    refunds: [],
    cancelledAt: null,
    deliveredAt: '2026-12-10T16:26:23Z',
    transactions: [SALE],
    ...change,
  };
  const orders = new Map([[ORDER_GID, order]]);
  const calls: string[] = []; // '<app>:<operation>'
  const inputs: RefundInput[] = [];
  const keys = new Map<string, Refund>();
  const override: Record<string, (answer: Response) => Response> = {};
  const money = (cents: number) => ({ shopMoney: { amount: formatCents(cents), currencyCode: 'USD' } });
  const refunded = (of: Order) => of.refunds.reduce((sum, r) => sum + r.cents, 0);
  const refundJson = (r: Refund) => ({ legacyResourceId: r.id, note: r.note, totalRefundedSet: money(r.cents) });

  function orderJson(of: Order) {
    const back = refunded(of);
    return {
      legacyResourceId: ORDER_ID,
      cancelledAt: of.cancelledAt,
      displayFinancialStatus: back === 0 ? 'PAID' : back < of.totalCents ? 'PARTIALLY_REFUNDED' : 'REFUNDED',
      displayFulfillmentStatus: 'FULFILLED',
      currencyCode: 'USD',
      presentmentCurrencyCode: 'USD',
      totalPriceSet: money(of.totalCents),
      totalRefundedSet: money(back),
      fulfillments: [{ status: 'SUCCESS', deliveredAt: of.deliveredAt }],
      transactions: of.transactions,
      refunds: of.refunds.map(refundJson),
    };
  }

  function refundCreate(key: string, input: RefundInput) {
    inputs.push(input);
    const target = orders.get(input.orderId);
    if (target === undefined) return { refund: null, userErrors: [{ field: null, message: SECRET }] };
    const known = keys.get(key);
    if (known !== undefined) return { refund: refundJson(known), userErrors: [] };
    const cents = Math.round(Number(input.transactions[0]?.amount) * 100);
    if (cents > target.totalCents - refunded(target)) {
      return { refund: null, userErrors: [{ field: null, message: SECRET }] };
    }
    const refund = { id: `112392830999${target.refunds.length}`, note: input.note, cents };
    target.refunds.push(refund);
    keys.set(key, refund);
    return { refund: refundJson(refund), userErrors: [] };
  }

  const fetchImpl: FetchLike = async (url, init) => {
    if (url.pathname === '/admin/oauth/access_token') {
      const app: App = new URLSearchParams(String(init.body)).get('client_id')?.startsWith('b') ? 'write' : 'read';
      calls.push(`${app}:token`);
      const token = { access_token: `shpat_${app}_token_0001`, scope: `${app}_orders`, expires_in: 86399 };
      return override[`token:${app}`]?.(json(token)) ?? json(token);
    }
    const token = (init.headers as Record<string, string>)['X-Shopify-Access-Token'] ?? '';
    const body = JSON.parse(String(init.body)) as { query: string; variables: { id: string; input: RefundInput } };
    const operation = /^(?:query|mutation) (\w+)/.exec(body.query)?.[1] ?? '?';
    calls.push(`${token.startsWith('shpat_write') ? 'write' : 'read'}:${operation}`);
    let data: unknown;
    if (operation === 'GatewayRefund') {
      const key = /@idempotent\(key: "([^"]+)"\)/.exec(body.query)?.[1] ?? '';
      data = { refundCreate: refundCreate(key, body.variables.input) };
    } else {
      const found = orders.get(body.variables.id);
      data = { order: found === undefined ? null : orderJson(found) };
    }
    const answer = json({ data, extensions: COST });
    return override[operation]?.(answer) ?? answer;
  };
  return { fetchImpl, order, orders, calls, inputs, override };
}

async function world(change: Partial<Order> = {}, options: { amountCents?: number; write?: boolean } = {}) {
  const shop = shopify(change);
  const amountCents = options.amountCents ?? 8900;
  const db = memoryDb([pendingRow({ id: ID, orderId: ORDER_ID, storeId: STORE.storeId, amountCents })]);
  const slack = memorySlack();
  const tokens = (letter: string) =>
    createTokenSource({
      shop: SHOP,
      client: { clientId: letter.repeat(32), clientSecret: `shpss_${letter}_secret` },
      fetchImpl: shop.fetchImpl,
    });
  const adapter = createShopifyAdapter({
    shop: SHOP,
    readTokens: tokens('a'),
    writeTokens: options.write === false ? null : tokens('b'),
    timeZone: POLICY.timeZone,
    fetchImpl: shop.fetchImpl,
  });
  const { deps, logs } = processDeps(
    { db: db.db, slack: slack.slack, adapter },
    { platform: 'shopify', storeId: STORE.storeId, policy: POLICY, approval: APPROVAL },
  );
  expect(await postRound(deps)).toBe(1);
  const message = () => slack.message(db.row(ID).slackMessageTs);
  const posted = message();
  shop.calls.length = 0;
  const click = (action = 'approve_refund') =>
    handleClick(deps, clickPayload({ id: ID, ts: db.row(ID).slackMessageTs, action }));
  return { shop, db, slack, adapter, deps, logs, message, posted, click };
}

let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  stderr.mockRestore();
});

describe('Shopify: the message', () => {
  it('names Shopify, the store, the amount and what Shopify says now; buttons carry only the request id', async () => {
    const w = await world({ totalCents: 10_000, refunds: [{ id: '1', note: 'by hand', cents: 1000 }] });
    expect(w.posted.text).toBe(`Refund needs approval: order ${ORDER_ID}, 89.00 USD`);
    expect(w.posted.buttons).toBe(true);
    expect(w.posted.json).toContain(`(Shopify, store ${STORE.storeId})`);
    expect(w.posted.json).toContain('90.00 USD of 100.00 USD');
    expect(w.posted.json).toContain('8 days ago (2026-12-10)');
    expect(w.posted.json.match(new RegExp(`"value":"${ID}"`, 'g'))).toHaveLength(2);
  });

  it('is posted with the read app only: nothing can be refunded before a person approves', async () => {
    const shop = shopify();
    const db = memoryDb([pendingRow({ id: ID, orderId: ORDER_ID })]);
    const read = createTokenSource({
      shop: SHOP,
      client: { clientId: 'a'.repeat(32), clientSecret: 'x' },
      fetchImpl: shop.fetchImpl,
    });
    const adapter = createShopifyAdapter({
      shop: SHOP,
      readTokens: read,
      writeTokens: null,
      timeZone: 'UTC',
      fetchImpl: shop.fetchImpl,
    });
    const { deps } = processDeps({ db: db.db, slack: memorySlack().slack, adapter }, { platform: 'shopify' });
    await postRound(deps);
    expect(shop.calls).toEqual(['read:token', 'read:GatewayOrder']);
  });
});

describe('Shopify: Approve', () => {
  it('reads the order again, then sends one refund with the write app, and shows Shopify\'s refund id', async () => {
    const w = await world();
    await w.click();
    expect(w.shop.calls).toEqual([
      'read:GatewayOrder', // the fresh check
      'read:GatewayRefundSource',
      'write:token',
      'write:GatewayRefund',
    ]);
    expect(w.shop.inputs).toEqual([
      {
        orderId: ORDER_GID,
        note: refundNote(ID),
        notify: false,
        transactions: [{ orderId: ORDER_GID, parentId: SALE.id, kind: 'REFUND', gateway: 'manual', amount: '89.00' }],
      },
    ]);
    expect(w.shop.order.refunds).toEqual([{ id: '1123928309990', note: refundNote(ID), cents: 8900 }]);
    expect(w.db.row(ID)).toMatchObject({ status: 'succeeded', approver: ALI, storeRefundId: '1123928309990' });
    expect(w.db.audit.map((e) => [e.event, e.outcome, e.actor])).toEqual([
      ['approval', 'approved', `slack:${ALI}`],
      ['execution', 'created', 'approvals'],
    ]);
    const result = `Approved by <@${ALI}>: refund recorded in the store (refund 1123928309990).`;
    expect(w.message()).toMatchObject({ text: `Refund for order ${ORDER_ID}: ${result}`, buttons: false });
    expect(w.slack.answers.map((a) => a.text)).toEqual([result]);
  });

  it('a partial refund: exactly the approved amount', async () => {
    const w = await world({ totalCents: 20_000 }, { amountCents: 5005 });
    await w.click();
    expect(w.shop.inputs[0]?.transactions[0]?.amount).toBe('50.05');
    expect(w.db.row(ID).status).toBe('succeeded');
  });

  it('five clicks at once: one refund in Shopify', async () => {
    const w = await world();
    await Promise.all(Array.from({ length: 5 }, () => w.click()));
    expect(w.shop.inputs).toHaveLength(1);
    expect(w.shop.order.refunds).toHaveLength(1);
    expect(w.db.row(ID).status).toBe('succeeded');
  });
});

describe('Shopify: Deny', () => {
  it('no request to Shopify at all', async () => {
    const w = await world();
    await w.click('deny_refund');
    expect(w.shop.calls).toEqual([]);
    expect(w.db.row(ID)).toMatchObject({ status: 'denied', approver: ALI, storeRefundId: null });
    expect(w.message()).toMatchObject({ buttons: false, text: expect.stringContaining('Denied by') });
  });
});

describe('Shopify: the fresh check after Approve rejects (the write app is never used)', () => {
  const byHand = (cents: number): Refund => ({ id: '5', note: 'by hand', cents });
  const cases: [string, (order: Order) => void, string][] = [
    ['refunded in the admin', (o) => o.refunds.push(byHand(8900)), 'ALREADY_REFUNDED'],
    ['partly refunded in the admin', (o) => o.refunds.push(byHand(1)), 'AMOUNT_EXCEEDS_REMAINING'],
    ['cancelled in the admin', (o) => (o.cancelledAt = '2026-12-18T07:00:00Z'), 'STATUS_NOT_ALLOWED'],
    ['no longer marked delivered', (o) => (o.deliveredAt = null), 'NOT_DELIVERED'],
    ['delivered too long ago', (o) => (o.deliveredAt = '2026-11-01T10:00:00Z'), 'OUTSIDE_RETURN_WINDOW'],
  ];
  it.each(cases)('%s', async (_name, change, code) => {
    const w = await world();
    change(w.shop.order);
    await w.click();
    expect(w.shop.calls).toEqual(['read:GatewayOrder']);
    expect(w.db.row(ID)).toMatchObject({
      status: 'rejected',
      decision: 'REJECT',
      reasonCode: code,
      policyVersion: POLICY.policyVersion,
    });
    expect(w.message()).toMatchObject({ buttons: false, text: expect.stringContaining(code) });
  });

  it('the order was deleted', async () => {
    const w = await world();
    w.shop.orders.clear();
    await w.click();
    expect(w.shop.calls).toEqual(['read:GatewayOrder']);
    expect(w.db.row(ID)).toMatchObject({ status: 'rejected', reasonCode: 'ORDER_NOT_FOUND' });
  });

  it.each([
    ['access denied next to data', { data: { order: null }, errors: [{ message: SECRET, extensions: { code: 'ACCESS_DENIED' } }] }],
    ['throttled', { errors: [{ message: SECRET, extensions: { code: 'THROTTLED' } }] }],
  ])('the order cannot be read (%s): failed, not "order not found"', async (_name, body) => {
    const w = await world();
    w.shop.override.GatewayOrder = () => json(body);
    await w.click();
    expect(w.shop.calls).toEqual(['read:GatewayOrder']);
    expect(w.db.row(ID)).toMatchObject({ status: 'failed', reasonCode: 'STORE_UNAVAILABLE' });
  });
});

describe('Shopify: no refund is made', () => {
  const failed = (code: string) =>
    `Approved by <@${ALI}>, but no refund was recorded in the store: ${code}. Nothing was refunded.`;

  it('Shopify refuses (refunded in the admin after the fresh check): its own text never comes through', async () => {
    const w = await world();
    // The last read before the refund: right after it, someone refunds the order in the admin.
    w.shop.override.GatewayRefundSource = (answer) => {
      w.shop.order.refunds.push({ id: '5', note: 'by hand', cents: 8900 });
      return answer;
    };
    await w.click();
    expect(w.shop.inputs).toHaveLength(1);
    expect(w.shop.order.refunds).toHaveLength(1);
    expect(w.db.row(ID)).toMatchObject({ status: 'failed', reasonCode: 'STORE_REFUSED', storeRefundId: null });
    expect(w.slack.answers.at(-1)?.text).toBe(failed('STORE_REFUSED'));
    expect(JSON.stringify([w.logs, [...w.slack.messages], w.slack.answers, stderr.mock.calls])).not.toContain(SECRET);
  });

  it.each([
    ['no write app', { write: false }, {}, 'WRITE_KEY_MISSING'],
    ['two sales (no single payment to refund)', {}, { transactions: [SALE, SALE] }, 'INVALID_REQUEST'],
  ])('%s: refused before the refund is sent', async (_name, options, change, code) => {
    const w = await world(change, options);
    await w.click();
    expect(w.shop.inputs).toEqual([]);
    expect(w.db.row(ID)).toMatchObject({ status: 'failed', reasonCode: code });
    expect(w.slack.answers.at(-1)?.text).toBe(failed(code));
  });

  it('Shopify refuses the write app\'s credentials: AUTH, no refund sent', async () => {
    const w = await world();
    w.shop.override['token:write'] = () => json({ error: 'invalid_client' }, 401);
    await w.click();
    expect(w.shop.inputs).toEqual([]);
    expect(w.db.row(ID)).toMatchObject({ status: 'failed', reasonCode: 'AUTH' });
  });
});

describe('Shopify: no certain answer', () => {
  const lost: [string, () => Response][] = [
    [
      'the connection breaks after Shopify made the refund',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
    ['HTTP 502', () => json({}, 502)],
    ['HTTP 401 on the refund itself', () => json({ errors: SECRET }, 401)],
    ['errors next to the refund', () => json({ data: null, errors: [{ message: SECRET }] })],
  ];
  it.each(lost)('%s: unknown, sent once, never again; reconciliation finds it by its note', async (_name, answer) => {
    const w = await world();
    w.shop.override.GatewayRefund = answer;
    await w.click();
    expect(w.db.row(ID)).toMatchObject({ status: 'unknown', storeRefundId: null });
    expect(w.message().text).toContain('Do not refund by hand');
    await w.click();
    await housekeepingRound(w.deps);
    expect(w.shop.inputs).toHaveLength(1);

    // npm run requests:reconcile, 15 minutes later: Shopify knows the refund by the request id in its note.
    const store = await w.adapter.findRefund({ orderId: ORDER_ID, requestId: ID });
    expect(store).toEqual({ outcome: 'found', storeRefundId: '1123928309990', amountCents: 8900 });
    const plan = planReconcile({ ...w.db.row(ID), updatedAt: new Date() } as ReconcileCandidate, store);
    if (plan.kind !== 'apply') throw new Error('expected apply');
    w.db.table.set(ID, { ...w.db.row(ID), ...plan.change });
    expect(await housekeepingRound(w.deps)).toBe(1);
    expect(w.message().text).toContain('refund recorded in the store (refund 1123928309990)');
  });
});
