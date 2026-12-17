// What happens to a refund after a person approved it. Pure: no database, no store, no Slack.
// The order is read again and the CURRENT policy decides once more: a person's approval never overrides a
// rule that has started to fail since the request was made (for example, the order was refunded in the
// meantime). NEEDS_APPROVAL (and AUTO_APPROVE) mean "send it": a person has approved it.
// The row keeps decision NEEDS_APPROVAL and the policy version that sent it to a person; what the fresh check
// said goes into the audit entry (recheckDetail). Only a rejection writes the current policy version.
import type { RowChange } from '../actions/refundAnswer.js';
import type { RefundPolicy } from '../policy/policyFile.js';
import { calendarDateIn, decideRefund, type RefundDecision, type RefundRejectCode } from '../policy/refund.js';
import type { OrderSnapshot, RefundResult } from '../store/adapter.js';
import type { StoreErrorKind } from '../store/errors.js';

/** The approved row, as far as these steps need it. */
export type ApprovedRow = Readonly<{
  id: string;
  amountCents: number;
  currency: string;
  decision: string | null;
  reasonCode: string | null;
  policyVersion: string | null;
}>;

type Reject = Extract<RefundDecision, { decision: 'REJECT' }>;

export type RecheckPlan =
  // The fresh check rejected it: approved -> rejected. Nothing is sent to the store.
  | Readonly<{ action: 'reject'; recheck: Reject; change: RowChange }>
  // Send the refund (the request id is the store's idempotency key / refund note).
  | Readonly<{ action: 'refund'; recheck: Exclude<RefundDecision, Reject> }>;

type Kept = Readonly<{ reasonCode: string; policyVersion: string }>;

/** An approved row always went through NEEDS_APPROVAL (constraint decided_means_needs_approval). */
function kept(row: ApprovedRow): Kept {
  if (row.decision !== 'NEEDS_APPROVAL' || row.reasonCode === null || row.policyVersion === null) {
    throw new Error(`recheck: request ${row.id} is not an approved NEEDS_APPROVAL request`);
  }
  return { reasonCode: row.reasonCode, policyVersion: row.policyVersion };
}

export function planAfterApproval(
  order: OrderSnapshot,
  row: ApprovedRow,
  policy: RefundPolicy,
  now: Date,
): RecheckPlan {
  kept(row);
  const recheck = decideRefund(order, { amountCents: row.amountCents, currency: row.currency }, policy, now);
  if (recheck.decision === 'REJECT') {
    return {
      action: 'reject',
      recheck,
      change: {
        status: 'rejected',
        decision: 'REJECT',
        reasonCode: recheck.reasonCode satisfies RefundRejectCode,
        policyVersion: recheck.policyVersion,
        storeRefundId: null,
      },
    };
  }
  return { action: 'refund', recheck };
}

/** The order could not be read again after the approval. Nothing was sent to the store. */
export function rowAfterApprovedReadError(kind: StoreErrorKind, row: ApprovedRow): RowChange {
  const { policyVersion } = kept(row);
  if (kind === 'NOT_FOUND') {
    return {
      status: 'rejected',
      decision: 'REJECT',
      reasonCode: 'ORDER_NOT_FOUND',
      policyVersion,
      storeRefundId: null,
    };
  }
  return {
    status: 'failed',
    decision: 'NEEDS_APPROVAL',
    reasonCode: 'STORE_UNAVAILABLE',
    policyVersion,
    storeRefundId: null,
  };
}

/** The store answered the approved refund. A refusal replaces the reason code with the store's code. */
export function rowAfterApprovedRefund(row: ApprovedRow, result: RefundResult): RowChange {
  const { reasonCode, policyVersion } = kept(row);
  const base = { decision: 'NEEDS_APPROVAL', policyVersion } as const;
  switch (result.outcome) {
    case 'created':
      return { ...base, status: 'succeeded', reasonCode, storeRefundId: result.storeRefundId };
    case 'rejected':
      return { ...base, status: 'failed', reasonCode: result.reason, storeRefundId: null };
    case 'unknown':
      // The refund may exist. Never retried: reconciliation finds it by the request id.
      return { ...base, status: 'unknown', reasonCode, storeRefundId: null };
  }
}

/** Audit detail of the fresh check: the order as the policy saw it (no customer data), the day, the result. */
export function recheckDetail(
  order: OrderSnapshot,
  recheck: RefundDecision,
  now: Date,
  timeZone: string,
): Record<string, unknown> {
  // Field by field on purpose: a new snapshot field must not reach the audit log unnoticed.
  return {
    step: 'approved-recheck',
    today: calendarDateIn(now, timeZone),
    recheck: { decision: recheck.decision, reasonCode: recheck.reasonCode, policyVersion: recheck.policyVersion },
    order: {
      orderId: order.orderId,
      status: order.status,
      paid: order.paid,
      currency: order.currency,
      totalCents: order.totalCents,
      refundedCents: order.refundedCents,
      deliveredOn: order.deliveredOn,
    },
  };
}