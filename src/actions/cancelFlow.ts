// The cancel_order flow, in the same fixed order as request_refund:
// claim -> live re-fetch of the order (read key) -> policy -> decision step -> store cancel -> execution step.
// Each database step is one short statement or one short transaction; no transaction is open
// while the store is called, and the store cancel is only sent after the decision step is committed.
// Once a request is claimed it always runs to the end (no abort): stopping halfway would leave it locked.
import { claimCancel, recordCancelReplay, recordCancelStep } from '../db/cancelRequests.js';
import type { RequestsDb } from '../db/refundRequests.js';
import { decideCancel } from '../policy/cancel.js';
import type { CancelPolicy } from '../policy/policyFile.js';
import type { CancelResult, OrderSnapshot, StoreAdapter } from '../store/adapter.js';
import { StoreError } from '../store/errors.js';
import {
  answerFromCancelRow,
  CANCEL_KEY_REUSED_ANSWER,
  CANCEL_PENDING_ANSWER,
  rowAfterCancelDecision,
  rowAfterCancelExecution,
  type CancelAnswer,
  type StoredCancelRequest,
} from './cancelAnswer.js';
import { cancelRequestHash, readCancelInput, type CancelInput } from './cancelInput.js';
import { rowAfterReadError } from './refundAnswer.js';
import type { Actor } from './refundFlow.js';

/** Created once per process by the server (runtime.ts). No clock: no cancel rule depends on a date. */
export type CancelFlowDeps = Readonly<{
  db: RequestsDb;
  adapter: StoreAdapter;
  policy: CancelPolicy;
  storeId: string;
}>;

const LOG = '[cancel_order]';

/**
 * Runs one cancel_order call. The input already passed CancelInputSchema (checked by the MCP SDK).
 * Every answer is built from the stored row. Unexpected errors (database, bugs) are thrown:
 * the tool turns them into INTERNAL_ERROR, and the claimed row stays in_progress (order locked).
 */
export async function runCancel(deps: CancelFlowDeps, input: CancelInput, actor: Actor): Promise<CancelAnswer> {
  const request = readCancelInput(input);
  const claim = await claimCancel(deps.db, {
    storeId: deps.storeId,
    orderId: request.orderId,
    idempotencyKey: request.idempotencyKey,
    requestHash: cancelRequestHash(deps.storeId, request),
    actor,
  });
  switch (claim.outcome) {
    case 'replay':
      await recordCancelReplay(deps.db, claim.row, actor);
      return answerFromCancelRow(claim.row, true);
    case 'key_reused':
      // No row of its own, so no audit entry (migration 002). The key is not logged.
      console.error(`${LOG} IDEMPOTENCY_KEY_REUSED order ${request.orderId} (actor ${actor})`);
      return CANCEL_KEY_REUSED_ANSWER;
    case 'pending':
      return CANCEL_PENDING_ANSWER;
    case 'claimed':
      return runClaimed(deps, claim.row, request.orderId);
  }
}

async function runClaimed(deps: CancelFlowDeps, row: StoredCancelRequest, orderId: string): Promise<CancelAnswer> {
  let order: OrderSnapshot;
  try {
    order = await deps.adapter.getOrder(orderId);
  } catch (error) {
    if (!(error instanceof StoreError)) {
      throw error;
    }
    if (error.kind !== 'NOT_FOUND') {
      console.error(`[woo] ${error.kind}: ${error.message}`);
    }
    const failed = await recordCancelStep(deps.db, {
      id: row.id,
      storeId: deps.storeId,
      expectedStatus: 'in_progress',
      change: rowAfterReadError(error.kind),
      audit: { eventType: 'decision', outcome: null, detail: { step: 'read', error: error.kind } },
    });
    return answerFromCancelRow(failed, false);
  }

  const decision = decideCancel(order, deps.policy);
  const decided = await recordCancelStep(deps.db, {
    id: row.id,
    storeId: deps.storeId,
    expectedStatus: 'in_progress',
    change: rowAfterCancelDecision(decision),
    audit: { eventType: 'decision', outcome: null, detail: decisionDetail(order) },
  });
  if (decision.decision !== 'AUTO_APPROVE') {
    return answerFromCancelRow(decided, false);
  }

  // Only reached after the decision step was committed.
  const result = await deps.adapter.cancelOrder({ orderId, requestId: decided.id });
  const outcome = executionOutcome(result);
  if (result.outcome === 'unknown') {
    console.error(`${LOG} the store did not confirm the cancel for request ${decided.id} (order ${orderId}). ` +
      'It is never retried: reconciliation must check the store.');
  }
  try {
    const finished = await recordCancelStep(deps.db, {
      id: decided.id,
      storeId: deps.storeId,
      expectedStatus: 'in_progress',
      change: rowAfterCancelExecution(decision, result),
      audit: { eventType: 'execution', outcome, detail: {} },
    });
    return answerFromCancelRow(finished, false);
  } catch (error) {
    console.error(`${LOG} CRITICAL: the store answered "${outcome}" for request ${decided.id} ` +
      `(order ${orderId}), but saving it failed. The order stays locked until a person checks it.`);
    throw error;
  }
}

/** The audit detail of a decision: the order as the policy saw it (no customer data, no date: no clock). */
function decisionDetail(order: OrderSnapshot): Record<string, unknown> {
  // Field by field on purpose: a new snapshot field must not reach the audit log unnoticed.
  return {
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

/** audit_log.outcome of an execution: "cancelled", "rejected:<CODE>" or "unknown". */
function executionOutcome(result: CancelResult): string {
  return result.outcome === 'rejected' ? `rejected:${result.reason}` : result.outcome;
}