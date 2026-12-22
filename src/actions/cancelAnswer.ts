// What a cancel request's database row becomes after each step, and the tool's answer.
// Pure: no database, no store, no network. The answer is built ONLY from the stored row,
// so a replay with the same idempotency key can never answer differently from the first call.
// The row after a failed read is the same as for a refund: use rowAfterReadError from refundAnswer.ts.
import type { CancelDecision } from '../policy/cancel.js';
import type { CancelResult } from '../store/adapter.js';
import type { ErrorCode } from '../tools/envelope.js';
import { STORE_UNAVAILABLE_MESSAGE, type Decision, type RequestStatus, type RowChange } from './refundAnswer.js';

/** The policy decided. AUTO_APPROVE keeps the row in_progress until the store has answered. */
export function rowAfterCancelDecision(decision: CancelDecision): RowChange {
  return {
    status: decision.decision === 'REJECT' ? 'rejected' : 'in_progress',
    decision: decision.decision,
    reasonCode: decision.reasonCode,
    policyVersion: decision.policyVersion,
    storeRefundId: null,
  };
}

type AutoCancel = Extract<CancelDecision, { decision: 'AUTO_APPROVE' }>;

/**
 * The store answered the cancel (only after AUTO_APPROVE).
 * A refusal replaces the reason code with the store's code; the policy's reason stays in the audit log.
 */
export function rowAfterCancelExecution(decision: AutoCancel, result: CancelResult): RowChange {
  const base = { decision: decision.decision, policyVersion: decision.policyVersion, storeRefundId: null };
  switch (result.outcome) {
    case 'cancelled':
      return { ...base, status: 'succeeded', reasonCode: decision.reasonCode };
    case 'rejected':
      return { ...base, status: 'failed', reasonCode: result.reason };
    case 'unknown':
      // The order may be cancelled. Never retried: reconciliation reads the order again.
      return { ...base, status: 'unknown', reasonCode: decision.reasonCode };
  }
}

/** The stored row, as the database layer reads it back (a cancel has no amount). */
export type StoredCancelRequest = Readonly<{
  id: string;
  status: RequestStatus;
  decision: Decision | null;
  reasonCode: string | null;
}>;

export type CancelAnswerData = {
  request_id: string;
  status: RequestStatus;
  decision: Decision | null;
  reason_code: string | null;
  replayed: boolean;
  next_step: string;
};

export type CancelAnswer =
  | { ok: true; data: CancelAnswerData }
  | { ok: false; code: ErrorCode; message: string };

// Fixed texts: the agent acts on them, so they say plainly whether to retry.
// A cancel never returns money, and the texts say so.
const NEXT_STEP: Record<RequestStatus, string> = {
  succeeded: 'The order is cancelled in the store. Nothing was refunded. Do not request it again.',
  rejected: 'This cancel is not allowed (see reason_code). Do not retry the same request.',
  pending_approval:
    'A person must approve this cancel. Nothing is changed yet. ' +
    'Do not retry: the order is locked until a decision is made.',
  approved: 'A person approved this cancel; it is being sent to the store. Do not retry.',
  denied: 'A person denied this cancel. Do not retry.',
  expired:
    'Nobody decided in time. Nothing was changed in the store. A new request needs a new idempotency_key.',
  unknown:
    'The store did not confirm the cancel. Do not retry: the gateway will check the store and finish this request.',
  failed: 'The order was not cancelled (see reason_code). To try again, use a new idempotency_key.',
  in_progress: 'This request is still being processed or was interrupted. Do not retry: a person must check it.',
  cancelled:
    'This request was cancelled. Nothing was changed in the store. A new request needs a new idempotency_key.',
};

const PAID_ORDER_NEXT_STEP =
  'The order is paid: cancelling it would not return the money. A person must handle it in the store. ' +
  'Do not retry.';

/** What the agent may know about a stored cancel request. Shared by cancel_order and get_action_status. */
export function cancelDataFromRow(row: StoredCancelRequest): Omit<CancelAnswerData, 'replayed'> {
  const paid = row.status === 'rejected' && row.reasonCode === 'PAID_ORDER';
  return {
    request_id: row.id,
    status: row.status,
    decision: row.decision,
    reason_code: row.reasonCode,
    next_step: paid ? PAID_ORDER_NEXT_STEP : NEXT_STEP[row.status],
  };
}

/** The tool's answer, built only from the stored row (first call and replay alike). */
export function answerFromCancelRow(row: StoredCancelRequest, replayed: boolean): CancelAnswer {
  if (row.status === 'failed' && row.reasonCode === 'STORE_UNAVAILABLE') {
    return { ok: false, code: 'STORE_UNAVAILABLE', message: STORE_UNAVAILABLE_MESSAGE };
  }
  const { next_step, ...data } = cancelDataFromRow(row);
  return { ok: true, data: { ...data, replayed, next_step } };
}

/** Same key, other values (another order, or the key was used for a refund). Nothing is saved. */
export const CANCEL_KEY_REUSED_ANSWER: CancelAnswer = Object.freeze({
  ok: false,
  code: 'IDEMPOTENCY_KEY_REUSED',
  message: 'This idempotency_key was already used for a different request. Use a new key for a new request.',
});

/** Another request for this order (a refund or a cancel) is still open. Nothing is saved. */
export const CANCEL_PENDING_ANSWER: CancelAnswer = Object.freeze({
  ok: false,
  code: 'CANCEL_PENDING',
  message:
    'Another request for this order is still open (in progress, waiting for approval, or not yet confirmed). ' +
    'Do not retry now: wait until it is finished.',
});