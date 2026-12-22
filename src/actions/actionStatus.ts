// The input and the answer of the get_action_status tool. Pure: no database, no store, no network.
// The answer is built ONLY from the stored row, with the same fields and next_step texts as request_refund and
// cancel_order. It never says who approved or denied a request.
import * as z from 'zod/v4';
import type { ErrorCode } from '../tools/envelope.js';
import { cancelDataFromRow, type CancelAnswerData, type StoredCancelRequest } from './cancelAnswer.js';
import { refundDataFromRow, type RefundAnswerData, type StoredRefundRequest } from './refundAnswer.js';

export const ActionStatusInputSchema = z.strictObject({
  idempotency_key: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,100}$/, 'must be 8-100 letters, digits, "_" or "-"')
    .describe('The idempotency_key you sent with request_refund or cancel_order.'),
});

export type ActionStatusInput = z.infer<typeof ActionStatusInputSchema>;

/** A stored request of either tool, with its order. */
export type StoredAction =
  | Readonly<{ action: 'refund'; orderId: string; row: StoredRefundRequest }>
  | Readonly<{ action: 'cancel'; orderId: string; row: StoredCancelRequest }>;

export type ActionStatusData =
  | ({ action: 'refund'; order_id: string } & Omit<RefundAnswerData, 'replayed'>)
  | ({ action: 'cancel'; order_id: string } & Omit<CancelAnswerData, 'replayed'>);

export type ActionStatusAnswer =
  | { ok: true; data: ActionStatusData }
  | { ok: false; code: ErrorCode; message: string };

/** Also the answer for a key that was refused with REFUND_PENDING / CANCEL_PENDING: such a call saves nothing. */
export const REQUEST_NOT_FOUND_ANSWER: ActionStatusAnswer = Object.freeze({
  ok: false,
  code: 'REQUEST_NOT_FOUND',
  message:
    'No request is saved under this idempotency_key. Check the key. ' +
    'A call that was refused with REFUND_PENDING or CANCEL_PENDING is not saved.',
});

/**
 * null = no request under this key. A request that failed because the store could not be read is an ok answer with
 * status "failed" here (request_refund answers STORE_UNAVAILABLE): this lookup itself worked.
 */
export function answerFromAction(stored: StoredAction | null): ActionStatusAnswer {
  if (stored === null) {
    return REQUEST_NOT_FOUND_ANSWER;
  }
  return {
    ok: true,
    data:
      stored.action === 'refund'
        ? { action: 'refund', order_id: stored.orderId, ...refundDataFromRow(stored.row) }
        : { action: 'cancel', order_id: stored.orderId, ...cancelDataFromRow(stored.row) },
  };
}
