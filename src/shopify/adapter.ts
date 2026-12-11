// Shopify implementation of the StoreAdapter (GraphQL Admin API, version in request.ts).
// It does NOT import config.ts: the shop, the two apps' token sources and the policy's time zone are
// arguments, so the tests run without a .env file.
// Every read uses the READ app (read_orders); only refundCreate uses the WRITE app (write_orders).
// No customer field is ever requested. Values go into GraphQL variables; the only text built into a
// query is the idempotency key, and only after it was checked to be a lowercase UUID.
// Measured on a Shopify dev store (Dec 10-11, 2026): M1 (order fields, fulfilled is not delivered),
// M2 (refundCreate: over-refund = userError without a code, idempotent replay), M3 (tokens, hidden fields).
import * as z from 'zod/v4';
import { calendarDateIn } from '../policy/refund.js';
import type {
  ActionRejection,
  CancelRequest,
  CancelResult,
  FindRefundRequest,
  FindRefundResult,
  OrderSnapshot,
  OrderStatus,
  RefundRequest,
  RefundResult,
  StoreAdapter,
} from '../store/adapter.js';
import { StoreError } from '../store/errors.js';
import { formatCents, parseMoneyToCents } from '../woo/money.js';
import type { FetchLike } from '../woo/request.js';
import { describeShopProblem } from './keys.js';
import { shopifyGraphql, shopifyRead, type GraphqlAnswer } from './request.js';
import type { ShopifyTokenSource } from './token.js';

export type ShopifyAdapterOptions = Readonly<{
  shop: string; // subdomain only, e.g. "lumio-gateway-demo"
  readTokens: ShopifyTokenSource; // the read app: every read, also right before a refund
  writeTokens: ShopifyTokenSource | null; // the write app: only refundCreate; null = every action is refused
  timeZone: string; // the policy's time zone: the delivery date is the calendar date there
  fetchImpl?: FetchLike; // tests only
}>;

/** The note on every refund we create. Shopify refunds have no metafields, so the note carries the id. */
export function refundNote(requestId: string): string {
  return `Action Gateway request ${requestId}`;
}

const ORDER_ID = /^[1-9][0-9]{0,15}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CURRENCY = /^[A-Z]{3}$/;
const LEGACY_ID = /^[1-9][0-9]{0,19}$/;
const TRANSACTION_GID = /^gid:\/\/shopify\/OrderTransaction\/[1-9][0-9]{0,19}$/;
// A payment gateway name such as "manual" (measured), sent back unchanged in the refund transaction.
const GATEWAY = /^[^\x00-\x1f\x7f]{1,255}$/;
// Shopify's DateTime as measured: "2026-12-10T16:26:23Z" (UTC, optional fraction).
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

// Page sizes. A full page may hide more items, so a full page is never treated as "all of them".
const FULFILLMENT_PAGE = 50;
const TRANSACTION_PAGE = 50;
const REFUND_PAGE = 100;

const MoneySchema = z.object({ shopMoney: z.object({ amount: z.string(), currencyCode: z.string() }) });

const ORDER_QUERY = `query GatewayOrder($id: ID!) {
  order(id: $id) {
    legacyResourceId
    cancelledAt
    displayFinancialStatus
    displayFulfillmentStatus
    currencyCode
    presentmentCurrencyCode
    totalPriceSet { shopMoney { amount currencyCode } }
    totalRefundedSet { shopMoney { amount currencyCode } }
    fulfillments(first: ${FULFILLMENT_PAGE}) { status deliveredAt }
  }
}`;

const OrderSchema = z.object({
  legacyResourceId: z.string(),
  cancelledAt: z.string().nullable(),
  displayFinancialStatus: z.string().nullable(),
  displayFulfillmentStatus: z.string(),
  currencyCode: z.string(),
  presentmentCurrencyCode: z.string(),
  totalPriceSet: MoneySchema,
  totalRefundedSet: MoneySchema,
  fulfillments: z.array(z.object({ status: z.string(), deliveredAt: z.string().nullable() })),
});
type ShopifyOrder = z.infer<typeof OrderSchema>;

const SALE_QUERY = `query GatewayRefundSource($id: ID!) {
  order(id: $id) {
    legacyResourceId
    currencyCode
    presentmentCurrencyCode
    transactions(first: ${TRANSACTION_PAGE}) { id kind status gateway }
  }
}`;

const SaleOrderSchema = z.object({
  legacyResourceId: z.string(),
  currencyCode: z.string(),
  presentmentCurrencyCode: z.string(),
  transactions: z.array(z.object({ id: z.string(), kind: z.string(), status: z.string(), gateway: z.string() })),
});

const FIND_QUERY = `query GatewayFindRefund($id: ID!) {
  order(id: $id) {
    legacyResourceId
    refunds(first: ${REFUND_PAGE}) {
      legacyResourceId
      note
      totalRefundedSet { shopMoney { amount currencyCode } }
    }
  }
}`;

const FindOrderSchema = z.object({
  legacyResourceId: z.string(),
  refunds: z.array(
    z.object({ legacyResourceId: z.string(), note: z.string().nullable(), totalRefundedSet: MoneySchema }),
  ),
});

const RefundCreateSchema = z.object({
  refundCreate: z
    .object({
      refund: z.object({ legacyResourceId: z.string(), totalRefundedSet: MoneySchema }).nullable(),
      userErrors: z.array(z.object({ message: z.string() })),
    })
    .nullable(),
});

// displayFinancialStatus values that mean the customer paid (the money may have been refunded since).
const PAID: ReadonlySet<string> = new Set(['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED']);

const UNKNOWN = { outcome: 'unknown' } as const;
const ABSENT = { outcome: 'absent' } as const;
const LOG = '[shopify]';

export function createShopifyAdapter(options: ShopifyAdapterOptions): StoreAdapter {
  const { shop, readTokens, writeTokens, timeZone, fetchImpl } = options;
  if (describeShopProblem(shop) !== null) {
    throw new Error('Shopify adapter: the shop name has characters that are not allowed'); // our bug
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new Error('Shopify adapter: the time zone is not valid'); // our bug: the policy file was checked
  }
  const readOptions = { shop, tokens: readTokens, ...(fetchImpl === undefined ? {} : { fetchImpl }) };

  /** The order object of a read query; null when Shopify has no such order. Throws StoreError. */
  async function readOrder(query: string, orderId: string): Promise<unknown> {
    const data = await shopifyRead(readOptions, query, { id: orderGid(orderId) });
    return data.order; // undefined (no "order" at all) fails the shape check of every caller
  }

  /** The one successful SALE to refund against, or null when the order does not have exactly one. */
  async function readSale(orderId: string): Promise<{ id: string; gateway: string; currency: string } | null> {
    const order = await readOrder(SALE_QUERY, orderId);
    if (order === null) {
      throw new StoreError('NOT_FOUND', 'Resource not found');
    }
    const parsed = SaleOrderSchema.safeParse(order);
    if (!parsed.success || parsed.data.legacyResourceId !== orderId) {
      throw new StoreError('BAD_RESPONSE', 'Unexpected order shape from store');
    }
    const { currencyCode, presentmentCurrencyCode, transactions } = parsed.data;
    if (!CURRENCY.test(currencyCode) || presentmentCurrencyCode !== currencyCode) {
      return null; // a multi-currency order: not supported, a person handles it
    }
    if (transactions.length >= TRANSACTION_PAGE) {
      return null; // we may not have seen every transaction
    }
    const sales = transactions.filter((t) => t.kind === 'SALE' && t.status === 'SUCCESS');
    const sale = sales.length === 1 ? sales[0] : undefined;
    const readable = sale !== undefined && TRANSACTION_GID.test(sale.id) && GATEWAY.test(sale.gateway);
    if (sale === undefined || !readable) {
      return null; // none, several (e.g. authorize + capture) or unreadable: never guess the parent
    }
    return { id: sale.id, gateway: sale.gateway, currency: currencyCode };
  }

  return {
    platform: 'shopify',

    async getOrder(orderId: string): Promise<OrderSnapshot> {
      if (!isOrderId(orderId)) {
        throw new StoreError('NOT_FOUND', 'Resource not found');
      }
      const order = await readOrder(ORDER_QUERY, orderId);
      if (order === null) {
        throw new StoreError('NOT_FOUND', 'Resource not found');
      }
      const parsed = OrderSchema.safeParse(order);
      if (!parsed.success || parsed.data.legacyResourceId !== orderId) {
        throw new StoreError('BAD_RESPONSE', 'Unexpected order shape from store');
      }
      return toSnapshot(parsed.data, timeZone);
    },

    async createRefund({ orderId, amountCents, requestId }: RefundRequest): Promise<RefundResult> {
      // Bugs in our own code, caught before anything is sent.
      if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
        throw new Error('Shopify adapter: the refund amount must be a whole, positive number of cents');
      }
      assertRequestId(requestId);
      if (writeTokens === null) {
        return { outcome: 'rejected', reason: 'WRITE_KEY_MISSING' }; // fail closed, nothing sent
      }
      if (!isOrderId(orderId)) {
        return { outcome: 'rejected', reason: 'ORDER_NOT_FOUND' };
      }

      // Step 1, read app: the sale to refund against. Nothing has been written yet, so a failure here is a
      // certain "nothing happened".
      let sale: Awaited<ReturnType<typeof readSale>>;
      try {
        sale = await readSale(orderId);
      } catch (error) {
        return { outcome: 'rejected', reason: rejectionFor(error) };
      }
      if (sale === null) {
        console.error(`${LOG} order ${orderId}: the refund was not sent: the order needs exactly one ` +
          'successful SALE transaction in the shop currency.');
        return { outcome: 'rejected', reason: 'INVALID_REQUEST' };
      }
      let token: string;
      try {
        token = await writeTokens.getToken();
      } catch (error) {
        return { outcome: 'rejected', reason: rejectionFor(error) }; // no token, so no refund request was sent
      }

      // Step 2, write app: one refundCreate, never repeated. The idempotency key is our request id.
      const gid = orderGid(orderId);
      const input = {
        orderId: gid,
        note: refundNote(requestId), // fixed text: no model or customer input
        notify: false,
        // Amount only, no line items: nothing is restocked. Built from cents, never from text we were given.
        transactions: [
          {
            orderId: gid,
            parentId: sale.id,
            kind: 'REFUND',
            gateway: sale.gateway,
            amount: formatCents(amountCents),
          },
        ],
      };
      const answer = await shopifyGraphql(
        { shop, token, query: refundMutation(requestId), variables: { input } },
        fetchImpl,
      );
      if (answer !== null && answer.status === 401) {
        writeTokens.invalidate(token);
      }
      return readRefundAnswer(answer, sale.currency);
    },

    // cancel_order is not offered on Shopify (no cancel rules in config/policy.shopify.json).
    async cancelOrder({ requestId }: CancelRequest): Promise<CancelResult> {
      assertRequestId(requestId);
      return { outcome: 'rejected', reason: 'INVALID_REQUEST' }; // nothing sent
    },

    // Read only, with the read app. See the warning about 'absent' in src/store/adapter.ts.
    async findRefund({ orderId, requestId }: FindRefundRequest): Promise<FindRefundResult> {
      assertRequestId(requestId);
      if (!isOrderId(orderId)) {
        return ABSENT; // createRefund never sends a request for such an id, so no refund can exist
      }
      let order: unknown;
      try {
        order = await readOrder(FIND_QUERY, orderId);
      } catch {
        return UNKNOWN; // no complete answer, access denied, throttled, ...
      }
      if (order === null) {
        return UNKNOWN; // the order is gone: we cannot prove anything
      }
      const parsed = FindOrderSchema.safeParse(order);
      if (!parsed.success || parsed.data.legacyResourceId !== orderId) {
        return UNKNOWN;
      }
      const { refunds } = parsed.data;
      if (refunds.length >= REFUND_PAGE) {
        return UNKNOWN; // a full page may have more refunds after it: we have not seen them all
      }
      // Matched only by the exact note (Shopify refunds have no metafields).
      const note = refundNote(requestId);
      const matches = refunds.filter((refund) => refund.note === note);
      if (matches.length > 1) {
        return { outcome: 'duplicate', storeRefundIds: matches.map((refund) => refund.legacyResourceId) };
      }
      const match = matches[0];
      if (match === undefined) {
        return ABSENT; // the same answer proves the order exists
      }
      const cents = parseMoneyToCents(match.totalRefundedSet.shopMoney.amount);
      return cents === null || cents < 0 || !LEGACY_ID.test(match.legacyResourceId)
        ? UNKNOWN
        : { outcome: 'found', storeRefundId: match.legacyResourceId, amountCents: cents };
    },
  };
}

function isOrderId(orderId: string): boolean {
  return ORDER_ID.test(orderId) && Number(orderId) <= Number.MAX_SAFE_INTEGER;
}

function orderGid(orderId: string): string {
  return `gid://shopify/Order/${orderId}`;
}

function assertRequestId(requestId: string): void {
  if (!UUID.test(requestId)) {
    throw new Error('Shopify adapter: the request id must be a lowercase UUID');
  }
}

/** The key goes into the query text (as measured in M2), so it is checked first: a lowercase UUID only. */
function refundMutation(requestId: string): string {
  assertRequestId(requestId);
  return `mutation GatewayRefund($input: RefundInput!) {
  refundCreate(input: $input) @idempotent(key: "${requestId}") {
    refund { legacyResourceId totalRefundedSet { shopMoney { amount currencyCode } } }
    userErrors { field message }
  }
}`;
}

/** A read before any write failed: nothing was sent. Anything that is not a StoreError is our bug. */
function rejectionFor(error: unknown): ActionRejection {
  if (!(error instanceof StoreError)) {
    throw error;
  }
  if (error.kind === 'NOT_FOUND') return 'ORDER_NOT_FOUND';
  if (error.kind === 'AUTH') return 'AUTH';
  return 'STORE_UNAVAILABLE';
}

/**
 * created: a complete answer with the refund. rejected STORE_REFUSED: a complete answer, no refund and
 * at least one userError (measured for an over-refund; the messages are never passed on). Everything
 * else is unknown: the refund may exist, and reconciliation looks for it by its note.
 */
function readRefundAnswer(answer: GraphqlAnswer | null, currency: string): RefundResult {
  if (answer === null || answer.status !== 200 || answer.hasErrors) {
    return UNKNOWN;
  }
  const parsed = RefundCreateSchema.safeParse(answer.data);
  const payload = parsed.success ? parsed.data.refundCreate : null;
  if (payload === null) {
    return UNKNOWN;
  }
  const { refund, userErrors } = payload;
  if (refund === null) {
    return userErrors.length > 0 ? { outcome: 'rejected', reason: 'STORE_REFUSED' } : UNKNOWN;
  }
  const money = refund.totalRefundedSet.shopMoney;
  const cents = parseMoneyToCents(money.amount);
  if (!LEGACY_ID.test(refund.legacyResourceId) || cents === null || cents < 0 || money.currencyCode !== currency) {
    return UNKNOWN; // created, but we can't read it: find it by the request id
  }
  return { outcome: 'created', storeRefundId: refund.legacyResourceId, amountCents: cents };
}

function toSnapshot(order: ShopifyOrder, timeZone: string): OrderSnapshot {
  const total = order.totalPriceSet.shopMoney;
  const refunded = order.totalRefundedSet.shopMoney;
  const totalCents = parseMoneyToCents(total.amount);
  const refundedCents = parseMoneyToCents(refunded.amount);
  const currency = order.currencyCode;
  if (
    totalCents === null ||
    totalCents < 0 ||
    refundedCents === null ||
    refundedCents < 0 ||
    !CURRENCY.test(currency) ||
    total.currencyCode !== currency ||
    refunded.currencyCode !== currency
  ) {
    throw new StoreError('BAD_RESPONSE', 'Unexpected order amount or currency from store');
  }
  if (order.presentmentCurrencyCode !== currency) {
    // The customer paid in another currency: amounts in the shop currency would not match the refund.
    throw new StoreError('BAD_RESPONSE', 'Orders in more than one currency are not supported');
  }
  const financial = order.displayFinancialStatus;
  return {
    orderId: order.legacyResourceId,
    status: toStatus(order),
    paid: financial !== null && PAID.has(financial),
    currency,
    totalCents,
    refundedCents,
    deliveredOn: readDeliveredOn(order.fulfillments, timeZone),
  };
}

function toStatus(order: ShopifyOrder): OrderStatus {
  if (order.cancelledAt !== null) return 'cancelled';
  const financial = order.displayFinancialStatus;
  if (financial === 'REFUNDED') return 'refunded';
  if (financial === 'PAID' || financial === 'PARTIALLY_REFUNDED') {
    // "closed" (archived in the admin, set right after fulfillment) is ignored on purpose.
    if (order.displayFulfillmentStatus === 'FULFILLED') return 'completed';
    if (order.displayFulfillmentStatus === 'UNFULFILLED') return 'processing';
  }
  return 'other';
}

/**
 * The calendar date (in the policy's time zone) of the LATEST deliveredAt, only when every fulfillment
 * succeeded and has one. Fulfilled is not delivered (measured: deliveredAt stays null until the
 * fulfillment is marked delivered). Anything uncertain -> null; a malformed timestamp -> BAD_RESPONSE.
 */
function readDeliveredOn(fulfillments: ShopifyOrder['fulfillments'], timeZone: string): string | null {
  let latest: number | null = null;
  let complete = fulfillments.length < FULFILLMENT_PAGE; // no fulfillment at all leaves latest null
  for (const fulfillment of fulfillments) {
    const at = fulfillment.deliveredAt;
    if (at === null) {
      complete = false;
      continue;
    }
    const ms = Date.parse(at);
    // Date.parse rolls 2026-02-30 over to March: only a timestamp that reads back the same counts.
    if (!DATE_TIME.test(at) || Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== at.slice(0, 19)) {
      throw new StoreError('BAD_RESPONSE', 'Unexpected delivery time from store');
    }
    if (fulfillment.status !== 'SUCCESS') {
      complete = false;
    }
    latest = latest === null ? ms : Math.max(latest, ms);
  }
  return complete && latest !== null ? calendarDateIn(new Date(latest), timeZone) : null;
}