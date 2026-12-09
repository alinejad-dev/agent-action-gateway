// The input of the cancel_order tool and the request hash. Pure: no database, no store, no network.
// Only an order id and an idempotency key: no amount, no reason, no free text. The schema is strict,
// so an extra field is refused by the MCP SDK before any of our code runs.
import { createHash } from 'node:crypto';
import * as z from 'zod/v4';
import { MAX_ORDER_ID } from '../store/orderId.js';

export const CancelInputSchema = z.strictObject({
  order_id: z
    .number()
    .int()
    .positive()
    .max(MAX_ORDER_ID)
    .describe('The numeric WooCommerce order ID, e.g. 26'),
  idempotency_key: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,100}$/, 'must be 8-100 letters, digits, "_" or "-"')
    .describe(
      'A unique key you choose for this cancel request (8-100 letters, digits, "_" or "-"). ' +
        'Sending the same key for the same order again returns the first answer. ' +
        'Never reuse a key for a different request.',
    ),
});

export type CancelInput = z.infer<typeof CancelInputSchema>;

/** The checked input in the form the gateway works with: order id as text. */
export type CancelRequestInput = Readonly<{
  orderId: string;
  idempotencyKey: string;
}>;

/** Converts input that already passed CancelInputSchema. */
export function readCancelInput(input: CancelInput): CancelRequestInput {
  return Object.freeze({ orderId: String(input.order_id), idempotencyKey: input.idempotency_key });
}

/**
 * sha256 (64 hex) of the request's values, saved as action_requests.request_hash.
 * "action" is part of it, so a key first used for a refund of the same order is a reused key here,
 * never a replay. The idempotency key itself is not part of the hash. The key order is fixed.
 */
export function cancelRequestHash(storeId: string, request: Pick<CancelRequestInput, 'orderId'>): string {
  const canonical = JSON.stringify({
    v: 1,
    store_id: storeId,
    action: 'cancel',
    order_id: request.orderId,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}