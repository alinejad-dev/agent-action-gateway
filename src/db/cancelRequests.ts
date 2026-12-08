// Database access for cancel requests: claim, row changes with their audit entry, replay.
// Same rules as refundRequests.ts (and its shared helpers): takes the pool as an argument, and no
// transaction is ever open while the store is called. A cancel row has no amount, no currency and
// never a store refund id; the database allows that only for action = 'cancel' (refund_has_amount).
import type { StoredCancelRequest } from '../actions/cancelAnswer.js';
import type { CancelReconcileCandidate } from '../actions/reconcileCancel.js';
import type { Decision, RequestStatus } from '../actions/refundAnswer.js';
import {
  badColumn,
  classifyUniqueViolation,
  DECISIONS,
  inTransaction,
  insertAudit,
  singleRow,
  STATUSES,
  type RefundStep,
  type RequestsDb,
} from './refundRequests.js';

/** The tool name written into gateway.audit_log.tool. */
export const CANCEL_TOOL = 'cancel_order';

/** A row of gateway.action_requests -> StoredCancelRequest. Anything unexpected is a bug: throw. */
export function cancelRowFromDb(record: Readonly<Record<string, unknown>>): StoredCancelRequest {
  const WHERE = 'cancelRowFromDb';
  const { id, action, status, decision, reason_code, amount_cents, currency, store_refund_id } = record;
  if (typeof id !== 'string') badColumn('id', WHERE);
  if (action !== 'cancel') badColumn('action', WHERE);
  if (!STATUSES.includes(status as RequestStatus)) badColumn('status', WHERE);
  if (decision !== null && !DECISIONS.includes(decision as Decision)) badColumn('decision', WHERE);
  if (reason_code !== null && typeof reason_code !== 'string') badColumn('reason_code', WHERE);
  if (amount_cents !== null) badColumn('amount_cents', WHERE);
  if (currency !== null) badColumn('currency', WHERE);
  if (store_refund_id !== null) badColumn('store_refund_id', WHERE);
  return Object.freeze({
    id,
    status: status as RequestStatus,
    decision: decision as Decision | null,
    reasonCode: reason_code as string | null,
  });
}

// Explicit columns, never "*". amount_cents, currency and store_refund_id are read only to check they are null.
const ROW_COLUMNS = 'id, action, status, decision, reason_code, amount_cents, currency, store_refund_id';

const INSERT_CLAIM = `insert into gateway.action_requests
  (store_id, action, order_id, idempotency_key, request_hash, amount_cents, currency, actor)
  values ($1, 'cancel', $2, $3, $4, null, null, $5)
  returning ${ROW_COLUMNS}`;

const SELECT_BY_KEY = `select request_hash, ${ROW_COLUMNS} from gateway.action_requests
  where store_id = $1 and idempotency_key = $2`;

// Only 4 columns: a cancel never sets store_refund_id. "action = 'cancel'" keeps this from ever changing
// a refund row; "status = $3" catches a change made in between; RLS hides finished rows and the trigger
// refuses a wrong transition.
const UPDATE_ROW = `update gateway.action_requests
  set status = $4, decision = $5, reason_code = $6, policy_version = $7
  where id = $1 and action = 'cancel' and status = $3 and store_id = $2
  returning ${ROW_COLUMNS}`;

/** Everything the claim writes. Fixed at claim time: the app role cannot change these columns later. */
export type CancelClaim = Readonly<{
  storeId: string;
  orderId: string;
  idempotencyKey: string;
  requestHash: string;
  actor: string; // the transport ("stdio" / "http"), not self-reported
}>;

export type CancelClaimResult =
  | { outcome: 'claimed'; row: StoredCancelRequest }
  | { outcome: 'replay'; row: StoredCancelRequest } // same key, same order: answer from this row
  | { outcome: 'key_reused' } // same key, other request (other order, or a refund): nothing saved
  | { outcome: 'pending' }; // another request (refund or cancel) for this order is still open: nothing saved

/**
 * Claims the cancel with one INSERT (autocommit). On a duplicate, the stored row decides, as for a refund:
 * a row with this key exists -> replay or key_reused (by request_hash); no such row and the order is
 * locked -> pending. The lock is per order across actions: an open refund blocks a cancel and the reverse.
 */
export async function claimCancel(db: RequestsDb, claim: CancelClaim): Promise<CancelClaimResult> {
  try {
    const result = await db.query(INSERT_CLAIM, [
      claim.storeId,
      claim.orderId,
      claim.idempotencyKey,
      claim.requestHash,
      claim.actor,
    ]);
    return { outcome: 'claimed', row: cancelRowFromDb(singleRow(result.rows, 'claimCancel')) };
  } catch (error) {
    const violation = classifyUniqueViolation(error);
    if (violation === null) {
      throw error;
    }
    const selected = await db.query(SELECT_BY_KEY, [claim.storeId, claim.idempotencyKey]);
    if (selected.rows.length > 0) {
      const existing = singleRow(selected.rows, 'claimCancel');
      // Compared before cancelRowFromDb: a refund row under this key has another hash (action is part of it).
      if (existing.request_hash !== claim.requestHash) {
        return { outcome: 'key_reused' };
      }
      return { outcome: 'replay', row: cancelRowFromDb(existing) };
    }
    if (violation === 'open_order') {
      return { outcome: 'pending' };
    }
    throw new Error('claimCancel: the idempotency key was reported as used, but no row has it');
  }
}

/** A row change of a cancel request. storeId is checked too, so a wrong id can't touch another store's row. */
export type CancelStep = RefundStep & Readonly<{ storeId: string }>;

/**
 * Row change + its audit entry (tool cancel_order) in ONE transaction: both are saved or neither.
 * Throws if the row was not exactly one open cancel row of this store in the expected status.
 */
export async function recordCancelStep(db: RequestsDb, step: CancelStep): Promise<StoredCancelRequest> {
  const { change } = step;
  if (change.storeRefundId !== null) {
    throw new Error('recordCancelStep: a cancel request never has a store refund id');
  }
  return inTransaction(db, async (client) => {
    const updated = await client.query(UPDATE_ROW, [
      step.id,
      step.storeId,
      step.expectedStatus,
      change.status,
      change.decision,
      change.reasonCode,
      change.policyVersion,
    ]);
    if (updated.rowCount !== 1) {
      throw new Error(
        `recordCancelStep: expected to update 1 row in status ${step.expectedStatus}, updated ${updated.rowCount}`,
      );
    }
    const row = cancelRowFromDb(singleRow(updated.rows, 'recordCancelStep'));
    const { audit } = step;
    const actor = audit.actor ?? null;
    await insertAudit(client, CANCEL_TOOL, step.id, audit.eventType, audit.outcome, actor, audit.detail);
    return row;
  });
}

/** Audit entry for a replay (same key, same order). actor = who called again. */
export async function recordCancelReplay(db: RequestsDb, row: StoredCancelRequest, actor: string): Promise<void> {
  await insertAudit(db, CANCEL_TOOL, row.id, 'replay', row.status, actor, {});
}

// ---- Reconciling cancel requests without a clear store answer (npm run requests:reconcile) ----
// Same rules as the refund side (listReconcileCandidates): unknown and old in_progress rows lock their order.
// The script reads the order's status with the read key only, decides with planCancelReconcile (pure) and
// changes the row with recordCancelStep (audit actor RECONCILE_ACTOR from refundRequests.ts).

export type CancelReconcileList = Readonly<{
  candidates: CancelReconcileCandidate[]; // older than the safe delay, oldest first
  recent: number; // open rows that are still too young to touch (their request may still be running)
}>;

// One statement, so the list and the count come from the same moment. Age by the database clock.
const SELECT_OPEN = `select id, order_id, status, decision, reason_code, policy_version,
  updated_at, updated_at < now() - $2::int * interval '1 second' as old
  from gateway.action_requests
  where store_id = $1 and action = 'cancel' and status in ('unknown', 'in_progress')
  order by updated_at, id`;

function cancelCandidateFromDb(record: Readonly<Record<string, unknown>>): CancelReconcileCandidate {
  const WHERE = 'listCancelReconcileCandidates';
  const { id, order_id, status, decision, reason_code, policy_version, updated_at } = record;
  if (typeof id !== 'string') badColumn('id', WHERE);
  if (typeof order_id !== 'string') badColumn('order_id', WHERE);
  if (status !== 'unknown' && status !== 'in_progress') badColumn('status', WHERE);
  if (decision !== null && !DECISIONS.includes(decision as Decision)) badColumn('decision', WHERE);
  if (reason_code !== null && typeof reason_code !== 'string') badColumn('reason_code', WHERE);
  if (policy_version !== null && typeof policy_version !== 'string') badColumn('policy_version', WHERE);
  if (!(updated_at instanceof Date) || Number.isNaN(updated_at.getTime())) badColumn('updated_at', WHERE);
  return Object.freeze({
    id,
    orderId: order_id,
    status,
    decision: decision as Decision | null,
    reasonCode: reason_code as string | null,
    policyVersion: policy_version as string | null,
    updatedAt: updated_at,
  });
}

/** This store's open cancel requests that are unknown or in_progress: the old ones, and how many are recent. */
export async function listCancelReconcileCandidates(
  db: RequestsDb,
  options: Readonly<{ storeId: string; minAgeSeconds: number }>,
): Promise<CancelReconcileList> {
  if (!Number.isSafeInteger(options.minAgeSeconds) || options.minAgeSeconds < 0) {
    throw new Error('listCancelReconcileCandidates: minAgeSeconds must be a non-negative integer');
  }
  const result = await db.query(SELECT_OPEN, [options.storeId, options.minAgeSeconds]);
  const candidates: CancelReconcileCandidate[] = [];
  let recent = 0;
  for (const record of result.rows) {
    if (typeof record.old !== 'boolean') badColumn('old', 'listCancelReconcileCandidates');
    if (record.old) {
      candidates.push(cancelCandidateFromDb(record));
    } else {
      recent += 1;
    }
  }
  return Object.freeze({ candidates, recent });
}