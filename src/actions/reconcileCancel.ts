// Reconciliation of cancel requests that never got a clear store answer (npm run requests:reconcile).
// planCancelReconcile is pure: it decides what one old open cancel row becomes, from the order status the
// store shows now. readCancelStoreView makes the one store call it needs: getOrder, with the read key.
// Nothing here ever asks the store to cancel: the worst it does is leave a row open for a person.
import type { OrderStatus, StoreAdapter } from '../store/adapter.js';
import { StoreError } from '../store/errors.js';
import type { ReconcilePlan } from './reconcileRefund.js';
import type { Decision } from './refundAnswer.js';

/** One open cancel request older than the safe delay, as the database layer reads it. No customer data. */
export type CancelReconcileCandidate = Readonly<{
  id: string;
  orderId: string;
  status: 'unknown' | 'in_progress';
  decision: Decision | null;
  reasonCode: string | null;
  policyVersion: string | null;
  updatedAt: Date;
}>;

/** What the store shows about the order: its status, that it is gone (missing or trashed), or no certain answer. */
export type CancelStoreView =
  | Readonly<{ outcome: 'order'; status: OrderStatus }>
  | Readonly<{ outcome: 'not_found' }>
  | Readonly<{ outcome: 'unknown' }>;

/** Reads the order with getOrder. NOT_FOUND -> not_found; any other store error -> unknown; anything else throws. */
export async function readCancelStoreView(
  adapter: Pick<StoreAdapter, 'getOrder'>,
  orderId: string,
): Promise<CancelStoreView> {
  try {
    const order = await adapter.getOrder(orderId);
    return { outcome: 'order', status: order.status };
  } catch (error) {
    if (!(error instanceof StoreError)) {
      throw error;
    }
    return error.kind === 'NOT_FOUND' ? { outcome: 'not_found' } : { outcome: 'unknown' };
  }
}

/**
 * What one candidate becomes. A row with a decision to execute may have reached the store:
 * cancelled -> succeeded; still in a status a cancel starts from -> failed (NOT_IN_STORE); any other
 * status -> alert. A row without a decision was interrupted before the decision was committed, so the
 * cancel was never sent: not cancelled -> failed (INTERRUPTED), and a cancelled order is an alert.
 * cancellableStatuses: the policy's list (policy.json cancel.cancellableStatuses).
 */
export function planCancelReconcile(
  candidate: CancelReconcileCandidate,
  store: CancelStoreView,
  cancellableStatuses: readonly OrderStatus[],
): ReconcilePlan {
  const { id, orderId } = candidate;
  const executed = isExecuted(candidate);
  if (store.outcome === 'unknown') {
    return {
      kind: 'later',
      message: `the store gave no certain answer for cancel request ${id} (order ${orderId}). ` +
        'Nothing was changed: run again later.',
    };
  }
  if (store.outcome === 'not_found') {
    return {
      kind: 'alert',
      message: `ALERT: order ${orderId} of cancel request ${id} is not in the store (missing or trashed). ` +
        'Nothing was changed: a person must check the store.',
    };
  }
  const detail = { step: 'reconcile', from: candidate.status, storeStatus: store.status };
  if (store.status === 'cancelled') {
    if (executed === null) {
      return {
        kind: 'alert',
        message: `ALERT: order ${orderId} is cancelled in the store, but cancel request ${id} never got a ` +
          'decision. Nothing was changed: a person must check the store.',
      };
    }
    return {
      kind: 'apply',
      change: { ...decided(candidate, executed), status: 'succeeded', storeRefundId: null },
      outcome: 'reconciled:found',
      detail,
      warning: null,
    };
  }
  if (executed === null) {
    return {
      kind: 'apply',
      change: {
        status: 'failed',
        decision: null,
        reasonCode: 'INTERRUPTED',
        policyVersion: candidate.policyVersion,
        storeRefundId: null,
      },
      outcome: 'reconciled:interrupted',
      detail,
      warning: null,
    };
  }
  if (!cancellableStatuses.includes(store.status)) {
    return {
      kind: 'alert',
      message: `ALERT: order ${orderId} is ${store.status} in the store, neither cancelled nor a status a cancel ` +
        `starts from (cancel request ${id}). Nothing was changed: a person must check the store.`,
    };
  }
  return {
    kind: 'apply',
    change: { ...decided(candidate, executed), status: 'failed', reasonCode: 'NOT_IN_STORE', storeRefundId: null },
    outcome: 'reconciled:absent',
    detail,
    warning: null,
  };
}

/** The decision that was committed (only AUTO_APPROVE is possible), or null if interrupted before it. */
function isExecuted(candidate: CancelReconcileCandidate): 'AUTO_APPROVE' | null {
  const { status, decision, id } = candidate;
  if (decision === 'REJECT' || decision === 'NEEDS_APPROVAL') {
    throw new Error(`planCancelReconcile: cancel request ${id} is open with decision ${decision}`);
  }
  if (decision === null && status !== 'in_progress') {
    throw new Error(`planCancelReconcile: cancel request ${id} is ${status} without a decision`);
  }
  return decision;
}

/** The columns a decided request keeps: decision, reason_code and policy_version stay what the policy said. */
function decided(
  candidate: CancelReconcileCandidate,
  decision: 'AUTO_APPROVE',
): { decision: Decision; reasonCode: string; policyVersion: string | null } {
  if (candidate.reasonCode === null) {
    throw new Error(`planCancelReconcile: cancel request ${candidate.id} has a decision but no reason_code`);
  }
  return { decision, reasonCode: candidate.reasonCode, policyVersion: candidate.policyVersion };
}