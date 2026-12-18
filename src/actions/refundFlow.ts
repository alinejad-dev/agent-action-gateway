// The request_refund flow, in a fixed order:
// claim -> recent denial? -> live re-fetch of the order (read key) -> policy -> decision step -> store refund ->
// execution step.
// Each database step is one short statement or one short transaction; no transaction is open
// while the store is called, and the store refund is only sent after the decision step is committed.
// Once a request is claimed it always runs to the end (no abort): stopping halfway would leave it locked.
import {
  claimRefund,
  findRecentDenial,
  recordRefusal,
  recordReplay,
  recordStep,
  type RequestsDb,
} from '../db/refundRequests.js';
import type { ApprovalPolicy, RefundPolicy } from '../policy/policyFile.js';
import { calendarDateIn, decideRefund } from '../policy/refund.js';
import type { OrderSnapshot, RefundResult, StoreAdapter } from '../store/adapter.js';
import { StoreError } from '../store/errors.js';
import {
  answerFromRow,
  KEY_REUSED_ANSWER,
  REFUND_PENDING_ANSWER,
  rowAfterDecision,
  rowAfterExecution,
  rowAfterPreviousDenial,
  rowAfterReadError,
  type RefundAnswer,
  type StoredRefundRequest,
} from './refundAnswer.js';
import { readRefundInput, refundRequestHash, type RefundInput } from './refundInput.js';

/** Who called: the transport, not something the caller says about itself. */
export type Actor = 'stdio' | 'http';

/** Created once per process by the server. The clock and the adapter are injectable for tests. */
export type RefundFlowDeps = Readonly<{
  db: RequestsDb;
  adapter: StoreAdapter;
  policy: RefundPolicy;
  approval: ApprovalPolicy; // how long a person has to decide (expires_at)
  storeId: string;
  now: () => Date;
}>;

const LOG = '[request_refund]';
const SECONDS_PER_DAY = 86_400;

/**
 * Runs one request_refund call. The input already passed RefundInputSchema (checked by the MCP SDK).
 * Every answer is built from the stored row. Unexpected errors (database, bugs) are thrown:
 * the tool turns them into INTERNAL_ERROR, and the claimed row stays in_progress (order locked).
 */
export async function runRefund(deps: RefundFlowDeps, input: RefundInput, actor: Actor): Promise<RefundAnswer> {
  const request = readRefundInput(input);
  const claim = await claimRefund(deps.db, {
    storeId: deps.storeId,
    orderId: request.orderId,
    amountCents: request.amountCents,
    currency: request.currency,
    idempotencyKey: request.idempotencyKey,
    requestHash: refundRequestHash(deps.storeId, request),
    actor,
  });
  switch (claim.outcome) {
    case 'replay':
      await recordReplay(deps.db, claim.row, actor);
      return answerFromRow(claim.row, true);
    case 'key_reused':
      // No row of its own: the refusal is audited on the row that holds the key. Neither the key nor the
      // amount is logged or written.
      console.error(`${LOG} IDEMPOTENCY_KEY_REUSED order ${request.orderId} (actor ${actor})`);
      await recordRefusal(deps.db, {
        blockingId: claim.blockingId,
        code: 'IDEMPOTENCY_KEY_REUSED',
        actor,
        requestedOrderId: request.orderId,
      });
      return KEY_REUSED_ANSWER;
    case 'pending':
      // Audited on the open request that locks the order. If it finished in the meantime there is no row
      // to point to: the answer stays REFUND_PENDING (the caller simply tries again later).
      if (claim.blockingId === null) {
        console.error(`${LOG} REFUND_PENDING order ${request.orderId}: the open request finished in the meantime, ` +
          `no audit entry (actor ${actor})`);
      } else {
        await recordRefusal(deps.db, {
          blockingId: claim.blockingId,
          code: 'REFUND_PENDING',
          actor,
          requestedOrderId: request.orderId,
        });
      }
      return REFUND_PENDING_ANSWER;
    case 'claimed':
      return runClaimed(deps, claim.row, request.orderId);
  }
}

async function runClaimed(deps: RefundFlowDeps, row: StoredRefundRequest, orderId: string): Promise<RefundAnswer> {
  // A person denied a refund for this order recently: reject before the store is read, any amount, no Slack.
  // Stable until the row is saved: a new denial needs a pending request for this order, and while one is open
  // this request could not have been claimed.
  const denial = await findRecentDenial(deps.db, {
    storeId: deps.storeId,
    orderId,
    withinSeconds: deps.approval.deniedCooldownDays * SECONDS_PER_DAY,
  });
  if (denial !== null) {
    const rejected = await recordStep(deps.db, {
      id: row.id,
      expectedStatus: 'in_progress',
      change: rowAfterPreviousDenial(deps.approval.policyVersion),
      audit: { eventType: 'decision', outcome: null, detail: { step: 'denied-check', deniedRequestId: denial.id } },
    });
    return answerFromRow(rejected, false);
  }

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
    const failed = await recordStep(deps.db, {
      id: row.id,
      expectedStatus: 'in_progress',
      change: rowAfterReadError(error.kind),
      audit: { eventType: 'decision', outcome: null, detail: { step: 'read', error: error.kind } },
    });
    return answerFromRow(failed, false);
  }

  // One clock reading per request: the same moment for the policy and for "today" in the audit.
  const now = deps.now();
  const decision = decideRefund(order, { amountCents: row.amountCents, currency: row.currency }, deps.policy, now);
  // A request that waits for a person gets its expiry in the same step (database clock).
  const expiry =
    decision.decision === 'NEEDS_APPROVAL' ? { expiresAfterMinutes: deps.approval.expiresAfterMinutes } : {};
  const decided = await recordStep(deps.db, {
    id: row.id,
    expectedStatus: 'in_progress',
    change: rowAfterDecision(decision),
    audit: {
      eventType: 'decision',
      outcome: null,
      detail: decisionDetail(order, calendarDateIn(now, deps.policy.timeZone)),
    },
    ...expiry,
  });
  if (decision.decision !== 'AUTO_APPROVE') {
    return answerFromRow(decided, false);
  }

  // Only reached after the decision step was committed.
  const result = await deps.adapter.createRefund({
    orderId,
    amountCents: decided.amountCents,
    requestId: decided.id,
  });
  const outcome = executionOutcome(result);
  if (result.outcome === 'unknown') {
    console.error(`${LOG} the store did not confirm the refund for request ${decided.id} (order ${orderId}). ` +
      'It is never retried: reconciliation must check the store.');
  }
  if (result.outcome === 'created' && result.amountCents !== decided.amountCents) {
    console.error(`${LOG} WARNING: the store recorded ${result.amountCents} cents for request ${decided.id}, ` +
      `${decided.amountCents} cents were requested.`);
  }
  try {
    const finished = await recordStep(deps.db, {
      id: decided.id,
      expectedStatus: 'in_progress',
      change: rowAfterExecution(decision, result),
      audit: { eventType: 'execution', outcome, detail: executionDetail(result) },
    });
    return answerFromRow(finished, false);
  } catch (error) {
    const refund = result.outcome === 'created' ? `, store refund ${result.storeRefundId}` : '';
    console.error(`${LOG} CRITICAL: the store answered "${outcome}"${refund} for request ${decided.id} ` +
      `(order ${orderId}), but saving it failed. The order stays locked until a person checks it.`);
    throw error;
  }
}

/** The audit detail of a decision: the order as the policy saw it (no customer data) and the day used. */
function decisionDetail(order: OrderSnapshot, today: string): Record<string, unknown> {
  // Field by field on purpose: a new snapshot field must not reach the audit log unnoticed.
  return {
    today,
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

/** audit_log.outcome of an execution: "created", "rejected:<CODE>" or "unknown". Shared with the approval process. */
export function executionOutcome(result: RefundResult): string {
  return result.outcome === 'rejected' ? `rejected:${result.reason}` : result.outcome;
}

/** What the store recorded, kept as evidence. Shared with the approval process. */
export function executionDetail(result: RefundResult): Record<string, unknown> {
  return result.outcome === 'created' ? { storeAmountCents: result.amountCents } : {};
}