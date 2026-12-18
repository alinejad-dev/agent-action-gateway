// Reconciliation of refund requests that never got a clear store answer (npm run requests:reconcile).
// Pure: decides what one old open row becomes, from what findRefund saw in the store. No database,
// no store, no network. It never asks for a refund: the worst it does is leave a row open for a person.
import type { FindRefundResult } from '../store/adapter.js';
import type { Decision, RowChange } from './refundAnswer.js';

/** Rows younger than this are left alone: their request may still be running (store timeout is 10 s). */
export const SAFE_DELAY_SECONDS = 900;

/**
 * One open refund request older than the safe delay, as the database layer reads it. No customer data.
 * approved: a person approved it, but the approval process did not finish it (stopped, or saving failed).
 */
export type ReconcileCandidate = Readonly<{
  id: string;
  orderId: string;
  status: 'unknown' | 'in_progress' | 'approved';
  decision: Decision | null;
  reasonCode: string | null;
  policyVersion: string | null;
  amountCents: number;
  currency: string;
  updatedAt: Date;
}>;

/** audit_log.outcome of a reconciliation. */
export type ReconcileOutcome = 'reconciled:found' | 'reconciled:absent' | 'reconciled:interrupted';

export type ReconcilePlan =
  // Change the row (and write its audit entry). warning: the store recorded another amount.
  | {
      kind: 'apply';
      change: RowChange;
      outcome: ReconcileOutcome;
      detail: Readonly<Record<string, unknown>>;
      warning: string | null;
    }
  // Something no program should decide: nothing changes, a person must look at the store.
  | { kind: 'alert'; message: string }
  // The store gave no certain answer: nothing changes, run again later.
  | { kind: 'later'; message: string };

/**
 * What one candidate becomes. A row with a decision to execute may have reached the store:
 * found -> succeeded, absent -> failed (NOT_IN_STORE). A row without a decision was interrupted
 * before the decision was committed, so the refund was never sent: absent -> failed (INTERRUPTED),
 * and a refund found anyway is an alert, never a guess.
 */
export function planReconcile(candidate: ReconcileCandidate, store: FindRefundResult): ReconcilePlan {
  const { id, orderId } = candidate;
  const executed = isExecuted(candidate);
  switch (store.outcome) {
    case 'unknown':
      return {
        kind: 'later',
        message: `the store gave no certain answer for request ${id} (order ${orderId}). ` +
          'Nothing was changed: run again later.',
      };
    case 'duplicate':
      return {
        kind: 'alert',
        message: `ALERT: store refunds ${store.storeRefundIds.join(', ')} all carry request ${id} ` +
          `(order ${orderId}). Nothing was changed: a person must check the store.`,
      };
    case 'found':
      if (!executed) {
        return {
          kind: 'alert',
          message: `ALERT: store refund ${store.storeRefundId} carries request ${id} (order ${orderId}), ` +
            'which never got a decision. Nothing was changed: a person must check the store.',
        };
      }
      return {
        kind: 'apply',
        change: { ...decided(candidate, executed), status: 'succeeded', storeRefundId: store.storeRefundId },
        outcome: 'reconciled:found',
        detail: { step: 'reconcile', from: candidate.status, storeAmountCents: store.amountCents },
        warning:
          store.amountCents === candidate.amountCents
            ? null
            : `WARNING: the store recorded ${store.amountCents} cents for request ${id}, ` +
              `${candidate.amountCents} cents were requested.`,
      };
    case 'absent':
      return {
        kind: 'apply',
        change: executed
          ? { ...decided(candidate, executed), status: 'failed', reasonCode: 'NOT_IN_STORE', storeRefundId: null }
          : {
              status: 'failed',
              decision: null,
              reasonCode: 'INTERRUPTED',
              policyVersion: candidate.policyVersion,
              storeRefundId: null,
            },
        outcome: executed ? 'reconciled:absent' : 'reconciled:interrupted',
        detail: { step: 'reconcile', from: candidate.status },
        warning: null,
      };
  }
}

/** The decision that was committed, or null if the request was interrupted before its decision. */
function isExecuted(candidate: ReconcileCandidate): Decision | null {
  const { status, decision, id } = candidate;
  if (decision === 'REJECT') {
    throw new Error(`planReconcile: request ${id} is open with decision REJECT`);
  }
  if (decision === null && status !== 'in_progress') {
    throw new Error(`planReconcile: request ${id} is ${status} without a decision`);
  }
  // Only a person's approval leads to "approved" (constraint decided_means_needs_approval in migration 002).
  if (status === 'approved' && decision !== 'NEEDS_APPROVAL') {
    throw new Error(`planReconcile: request ${id} is approved with decision ${decision}`);
  }
  return decision;
}

/** The columns a decided request keeps: decision, reason_code and policy_version stay what the policy said. */
function decided(candidate: ReconcileCandidate, decision: Decision): Omit<RowChange, 'status' | 'storeRefundId'> {
  if (candidate.reasonCode === null) {
    throw new Error(`planReconcile: request ${candidate.id} has a decision but no reason_code`);
  }
  return { decision, reasonCode: candidate.reasonCode, policyVersion: candidate.policyVersion };
}