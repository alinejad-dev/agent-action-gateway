// Database access for refund requests: claim, row changes with their audit entry, replay.
// The shared helpers (singleRow, inTransaction, insertAudit, ...) are exported for cancelRequests.ts.
// Takes the pool as an argument (no import of pool.ts or dbConfig.ts, which exit the process),
// so the server can pass its own pool. No transaction is ever open while the store is called:
// each function below is one short statement or one short transaction.
import type { Pool, PoolClient } from 'pg';
import type { ReconcileCandidate } from '../actions/reconcileRefund.js';
import type { Decision, RequestStatus, RowChange, StoredRefundRequest } from '../actions/refundAnswer.js';

/** The tool name written into gateway.audit_log.tool. */
export const REFUND_TOOL = 'request_refund';

const KEY_CONSTRAINT = 'action_requests_idempotency_key';
const OPEN_ORDER_INDEX = 'action_requests_one_open_per_order';

/** The part of a pg Pool these functions use (a real Pool fits; tests pass a fake). */
export type RequestsDb = Pick<Pool, 'query' | 'connect'>;

/** Which of our two unique guards a 23505 came from. */
export type UniqueViolation = 'key' | 'open_order';

/** Decided by SQLSTATE + constraint name (+ table), never by the message text. */
export function classifyUniqueViolation(error: unknown): UniqueViolation | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const { code, constraint, table, schema } = error as Record<string, unknown>;
  if (code !== '23505' || table !== 'action_requests' || schema !== 'gateway') {
    return null;
  }
  if (constraint === KEY_CONSTRAINT) {
    return 'key';
  }
  if (constraint === OPEN_ORDER_INDEX) {
    return 'open_order';
  }
  return null;
}

export const STATUSES: readonly RequestStatus[] = [
  'in_progress',
  'rejected',
  'pending_approval',
  'approved',
  'denied',
  'expired',
  'succeeded',
  'failed',
  'unknown',
  'cancelled',
];
export const DECISIONS: readonly Decision[] = ['AUTO_APPROVE', 'NEEDS_APPROVAL', 'REJECT'];

export function badColumn(column: string, where = 'rowFromDb'): never {
  throw new Error(`${where}: unexpected value in column ${column}`);
}

/** A row of gateway.action_requests -> StoredRefundRequest. Anything unexpected is a bug: throw. */
export function rowFromDb(record: Readonly<Record<string, unknown>>): StoredRefundRequest {
  const { id, action, status, decision, reason_code, amount_cents, currency, store_refund_id } = record;
  if (typeof id !== 'string') badColumn('id');
  if (action !== 'refund') badColumn('action');
  if (!STATUSES.includes(status as RequestStatus)) badColumn('status');
  if (decision !== null && !DECISIONS.includes(decision as Decision)) badColumn('decision');
  if (reason_code !== null && typeof reason_code !== 'string') badColumn('reason_code');
  if (typeof amount_cents !== 'number' || !Number.isSafeInteger(amount_cents) || amount_cents <= 0) {
    badColumn('amount_cents');
  }
  if (typeof currency !== 'string') badColumn('currency');
  if (store_refund_id !== null && typeof store_refund_id !== 'string') badColumn('store_refund_id');
  return Object.freeze({
    id,
    status: status as RequestStatus,
    decision: decision as Decision | null,
    reasonCode: reason_code as string | null,
    amountCents: amount_cents,
    currency,
    storeRefundId: store_refund_id as string | null,
  });
}

// Explicit columns, never "*": the answer needs exactly these.
const ROW_COLUMNS = 'id, action, status, decision, reason_code, amount_cents, currency, store_refund_id';

const INSERT_CLAIM = `insert into gateway.action_requests
  (store_id, action, order_id, idempotency_key, request_hash, amount_cents, currency, actor)
  values ($1, 'refund', $2, $3, $4, $5, $6, $7)
  returning ${ROW_COLUMNS}`;

const SELECT_BY_KEY = `select request_hash, ${ROW_COLUMNS} from gateway.action_requests
  where store_id = $1 and idempotency_key = $2`;

// The open request (refund or cancel) that locks this order: the same statuses as the partial unique index
// action_requests_one_open_per_order (migration 002), so there is at most one.
const SELECT_OPEN_FOR_ORDER = `select id from gateway.action_requests
  where store_id = $1 and order_id = $2 and status in ('in_progress', 'pending_approval', 'approved', 'unknown')`;

// Only the 5 columns the app role may update. "status = $2" catches a change made in between;
// RLS hides finished rows and the trigger refuses a wrong transition.
const UPDATE_ROW = `update gateway.action_requests
  set status = $3, decision = $4, reason_code = $5, policy_version = $6, store_refund_id = $7
  where id = $1 and status = $2
  returning ${ROW_COLUMNS}`;

// The same change for the step that makes a request wait for a person: it also sets expires_at, once,
// from the database clock (never the process's clock). The trigger accepts expires_at only in this step
// (in_progress -> pending_approval) and only in the future.
const UPDATE_ROW_PENDING = `update gateway.action_requests
  set status = $3, decision = $4, reason_code = $5, policy_version = $6, store_refund_id = $7,
    expires_at = now() + make_interval(mins => $8::int)
  where id = $1 and status = $2
  returning ${ROW_COLUMNS}`;

// The audit entry copies the request's values from the table itself (inside the same transaction),
// so it records what the database holds, not what the program believes.
const INSERT_AUDIT = `insert into gateway.audit_log
  (request_id, event_type, tool, store_id, order_id, amount_cents, decision, reason_code,
   policy_version, outcome, store_refund_id, actor, detail)
  select id, $2, $3, store_id, order_id, amount_cents, decision, reason_code,
   policy_version, $4, store_refund_id, coalesce($5::text, actor), $6::jsonb
  from gateway.action_requests where id = $1`;

/** Everything the claim writes. Fixed at claim time: the app role cannot change these columns later. */
export type RefundClaim = Readonly<{
  storeId: string;
  orderId: string;
  amountCents: number;
  currency: string;
  idempotencyKey: string;
  requestHash: string;
  actor: string; // the transport ("stdio" / "http"), not self-reported
}>;

export type ClaimResult =
  | { outcome: 'claimed'; row: StoredRefundRequest }
  | { outcome: 'replay'; row: StoredRefundRequest } // same key, same values: answer from this row
  | { outcome: 'key_reused'; blockingId: string } // same key, other values: nothing saved
  // Another request for this order is still open: nothing saved. null: it finished in the meantime.
  | { outcome: 'pending'; blockingId: string | null };

export function singleRow(rows: readonly Record<string, unknown>[], what: string): Record<string, unknown> {
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) {
    throw new Error(`${what}: expected exactly 1 row, got ${rows.length}`);
  }
  return row;
}

async function selectByKey(
  db: RequestsDb,
  storeId: string,
  idempotencyKey: string,
): Promise<Record<string, unknown> | null> {
  const result = await db.query(SELECT_BY_KEY, [storeId, idempotencyKey]);
  return result.rows.length === 0 ? null : singleRow(result.rows, 'selectByKey');
}

/**
 * Claims the request with one INSERT (autocommit). On a duplicate, the stored row decides,
 * not which unique index Postgres checked first: a row with this key exists -> replay or key_reused
 * (by request_hash); no such row and the order is locked -> pending.
 */
export async function claimRefund(db: RequestsDb, claim: RefundClaim): Promise<ClaimResult> {
  try {
    const result = await db.query(INSERT_CLAIM, [
      claim.storeId,
      claim.orderId,
      claim.idempotencyKey,
      claim.requestHash,
      claim.amountCents,
      claim.currency,
      claim.actor,
    ]);
    return { outcome: 'claimed', row: rowFromDb(singleRow(result.rows, 'claimRefund')) };
  } catch (error) {
    const violation = classifyUniqueViolation(error);
    if (violation === null) {
      throw error;
    }
    const existing = await selectByKey(db, claim.storeId, claim.idempotencyKey);
    if (existing !== null) {
      // Compared before rowFromDb: a row of another action (no amount) is simply another request.
      if (existing.request_hash !== claim.requestHash) {
        if (typeof existing.id !== 'string') badColumn('id', 'claimRefund');
        return { outcome: 'key_reused', blockingId: existing.id };
      }
      return { outcome: 'replay', row: rowFromDb(existing) };
    }
    if (violation === 'open_order') {
      return { outcome: 'pending', blockingId: await openRequestFor(db, claim.storeId, claim.orderId) };
    }
    throw new Error('claimRefund: the idempotency key was reported as used, but no row has it');
  }
}

/** The id of the open request that locks this order, or null if there is none (any more). */
async function openRequestFor(db: RequestsDb, storeId: string, orderId: string): Promise<string | null> {
  const result = await db.query(SELECT_OPEN_FOR_ORDER, [storeId, orderId]);
  if (result.rows.length === 0) {
    return null;
  }
  const { id } = singleRow(result.rows, 'openRequestFor');
  if (typeof id !== 'string') badColumn('id', 'openRequestFor');
  return id;
}

/** Reads the request stored under this key, or null. */
export async function readByKey(
  db: RequestsDb,
  storeId: string,
  idempotencyKey: string,
): Promise<StoredRefundRequest | null> {
  const record = await selectByKey(db, storeId, idempotencyKey);
  return record === null ? null : rowFromDb(record);
}

// A person's denial of a refund for this order, within the cooldown (database clock). Only "denied" counts:
// not "expired", and not the rejections this rule itself writes (they never extend the cooldown).
const SELECT_RECENT_DENIAL = `select id from gateway.action_requests
  where store_id = $1 and order_id = $2 and action = 'refund' and status = 'denied'
    and approval_decided_at > now() - $3::int * interval '1 second'
  order by approval_decided_at desc, id
  limit 1`;

/** The most recent refund denied by a person for this order within withinSeconds, or null. One SELECT. */
export async function findRecentDenial(
  db: RequestsDb,
  options: Readonly<{ storeId: string; orderId: string; withinSeconds: number }>,
): Promise<Readonly<{ id: string }> | null> {
  const { withinSeconds } = options;
  if (!Number.isSafeInteger(withinSeconds) || withinSeconds <= 0 || withinSeconds > 2_147_483_647) {
    throw new Error('findRecentDenial: withinSeconds must be a positive integer (int4)');
  }
  const result = await db.query(SELECT_RECENT_DENIAL, [options.storeId, options.orderId, withinSeconds]);
  if (result.rows.length === 0) {
    return null;
  }
  const { id } = singleRow(result.rows, 'findRecentDenial');
  if (typeof id !== 'string') badColumn('id', 'findRecentDenial');
  return Object.freeze({ id });
}

/** One short transaction. A client in an unknown state is destroyed, never returned to the pool. */
export async function inTransaction<T>(db: RequestsDb, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let destroy: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      destroy = rollbackError instanceof Error ? rollbackError : new Error('ROLLBACK failed');
    }
    throw error;
  } finally {
    client.release(destroy);
  }
}

/** The audit entry written together with a row change. detail: no customer data. */
export type StepAudit = Readonly<{
  eventType: 'decision' | 'execution';
  outcome: string | null; // execution: "created", "rejected:<CODE>" or "unknown"
  detail: Readonly<Record<string, unknown>>;
  actor?: string; // a script; left out, the request row's actor is copied
}>;

export type RefundStep = Readonly<{
  id: string;
  expectedStatus: RequestStatus;
  change: RowChange;
  audit: StepAudit;
  // Required when change.status is pending_approval, never set otherwise (policy approval.expiresAfterMinutes).
  // The database would accept a waiting row without an expiry, but nobody could ever approve or expire it.
  expiresAfterMinutes?: number;
}>;

/** The UPDATE and its values for one step. A pending_approval step without minutes (or minutes elsewhere) is a bug. */
function updateFor(step: RefundStep): { sql: string; values: unknown[] } {
  const { change } = step;
  const values: unknown[] = [
    step.id,
    step.expectedStatus,
    change.status,
    change.decision,
    change.reasonCode,
    change.policyVersion,
    change.storeRefundId,
  ];
  const minutes = step.expiresAfterMinutes;
  if (change.status !== 'pending_approval') {
    if (minutes !== undefined) {
      throw new Error(`recordStep: expiresAfterMinutes is only for pending_approval (not ${change.status})`);
    }
    return { sql: UPDATE_ROW, values };
  }
  if (minutes === undefined || !Number.isSafeInteger(minutes) || minutes <= 0) {
    throw new Error('recordStep: pending_approval needs expiresAfterMinutes (a positive integer)');
  }
  return { sql: UPDATE_ROW_PENDING, values: [...values, minutes] };
}

/**
 * Row change + its audit entry in ONE transaction: both are saved or neither.
 * Throws if the row was not exactly one open row in the expected status.
 */
export async function recordStep(db: RequestsDb, step: RefundStep): Promise<StoredRefundRequest> {
  // Checked before the transaction: a bug never opens one.
  const update = updateFor(step);
  return inTransaction(db, async (client) => {
    const updated = await client.query(update.sql, update.values);
    if (updated.rowCount !== 1) {
      throw new Error(
        `recordStep: expected to update 1 row in status ${step.expectedStatus}, updated ${updated.rowCount}`,
      );
    }
    const row = rowFromDb(singleRow(updated.rows, 'recordStep'));
    const { audit } = step;
    const actor = audit.actor ?? null;
    await insertAudit(client, REFUND_TOOL, step.id, audit.eventType, audit.outcome, actor, audit.detail);
    return row;
  });
}

/** A call that was refused without a row of its own (migration 002, event type "refusal"). */
export type RefusalCode = 'IDEMPOTENCY_KEY_REUSED' | 'REFUND_PENDING';

// request_id, store_id and order_id come from the row that blocked the call. Amount, decision, reason,
// policy version and store refund id stay null: they belong to that other row, not to this event, and the
// refused call's amount and key are never written. The order the caller asked for goes into detail.
const INSERT_REFUSAL = `insert into gateway.audit_log
  (request_id, event_type, tool, store_id, order_id, outcome, actor, detail)
  select id, 'refusal', $2, store_id, order_id, $3, $4, $5::jsonb
  from gateway.action_requests where id = $1`;

/** Audit entry for a refused call. Throws if it was not written (like a replay: no answer without its entry). */
export async function recordRefusal(
  db: RequestsDb,
  refusal: Readonly<{ blockingId: string; code: RefusalCode; actor: string; requestedOrderId: string }>,
): Promise<void> {
  const result = await db.query(INSERT_REFUSAL, [
    refusal.blockingId,
    REFUND_TOOL,
    refusal.code,
    refusal.actor,
    JSON.stringify({ requestedOrderId: refusal.requestedOrderId }),
  ]);
  if (result.rowCount !== 1) {
    throw new Error(`recordRefusal: expected to insert 1 row, inserted ${result.rowCount}`);
  }
}

/** Audit entry for a replay (same key, same values). actor = who called again. */
export async function recordReplay(db: RequestsDb, row: StoredRefundRequest, actor: string): Promise<void> {
  await insertAudit(db, REFUND_TOOL, row.id, 'replay', row.status, actor, {});
}

/** One audit row, values copied from the request row. tool: REFUND_TOOL or CANCEL_TOOL. */
export async function insertAudit(
  db: Pick<Pool, 'query'> | PoolClient,
  tool: string,
  requestId: string,
  // 'approval' only as gateway_approver (src/db/approvals.ts): the app role's insert policy refuses it.
  eventType: 'decision' | 'execution' | 'replay' | 'approval',
  outcome: string | null,
  actor: string | null,
  detail: Readonly<Record<string, unknown>>,
): Promise<void> {
  const result = await db.query(INSERT_AUDIT, [
    requestId,
    eventType,
    tool,
    outcome,
    actor,
    JSON.stringify(detail),
  ]);
  if (result.rowCount !== 1) {
    throw new Error(`insertAudit: expected to insert 1 row, inserted ${result.rowCount}`);
  }
}

// ---- Cancelling requests that wait for a person (npm run requests:cancel-pending) ----
// An operator's way to end a pending_approval request; the others are a decision in Slack and the expiry (both made
// by the approval process). Each one locks its order. A pending request never reached the store, so cancelling it only changes the row.

/** The audit actor of a cancel made by the cancel-pending script. */
export const CANCEL_PENDING_ACTOR = 'script:cancel-pending';

/** One request waiting for approval, as the script lists it. No customer data. */
export type PendingRefund = Readonly<{
  id: string;
  orderId: string;
  amountCents: number;
  currency: string;
  createdAt: Date;
}>;

const SELECT_PENDING = `select id, order_id, amount_cents, currency, created_at from gateway.action_requests
  where store_id = $1 and action = 'refund' and status = 'pending_approval'
  order by created_at, id`;

// Only the status changes: decision, reason_code and policy_version keep what the policy decided.
// The trigger allows pending_approval -> cancelled; "status = 'pending_approval'" catches a change in between.
const CANCEL_PENDING = `update gateway.action_requests
  set status = 'cancelled'
  where id = $1 and store_id = $2 and action = 'refund' and status = 'pending_approval'
  returning ${ROW_COLUMNS}`;

function pendingFromDb(record: Readonly<Record<string, unknown>>): PendingRefund {
  const WHERE = 'listPendingRefunds';
  const { id, order_id, amount_cents, currency, created_at } = record;
  if (typeof id !== 'string') badColumn('id', WHERE);
  if (typeof order_id !== 'string') badColumn('order_id', WHERE);
  if (typeof amount_cents !== 'number' || !Number.isSafeInteger(amount_cents) || amount_cents <= 0) {
    badColumn('amount_cents', WHERE);
  }
  if (typeof currency !== 'string') badColumn('currency', WHERE);
  if (!(created_at instanceof Date) || Number.isNaN(created_at.getTime())) badColumn('created_at', WHERE);
  return Object.freeze({ id, orderId: order_id, amountCents: amount_cents, currency, createdAt: created_at });
}

/** This store's refund requests in status pending_approval, oldest first. */
export async function listPendingRefunds(db: RequestsDb, storeId: string): Promise<PendingRefund[]> {
  const result = await db.query(SELECT_PENDING, [storeId]);
  return result.rows.map((record) => pendingFromDb(record));
}

export type CancelPendingResult =
  | { outcome: 'cancelled'; row: StoredRefundRequest }
  | { outcome: 'not_pending' }; // no longer pending (or not this store's): nothing changed

/** Cancels one pending_approval request + its audit entry in ONE transaction: both are saved or neither. */
export async function cancelPendingRefund(
  db: RequestsDb,
  request: Readonly<{ id: string; storeId: string }>,
): Promise<CancelPendingResult> {
  return inTransaction(db, async (client) => {
    const updated = await client.query(CANCEL_PENDING, [request.id, request.storeId]);
    if (updated.rowCount === 0) {
      return { outcome: 'not_pending' };
    }
    const row = rowFromDb(singleRow(updated.rows, 'cancelPendingRefund'));
    await insertAudit(client, REFUND_TOOL, request.id, 'decision', 'cancelled', CANCEL_PENDING_ACTOR, {
      step: 'cancel-pending',
    });
    return { outcome: 'cancelled', row };
  });
}

// ---- Reconciling requests without a clear store answer (npm run requests:reconcile) ----
// unknown: the store did not confirm a refund. Old in_progress: the process stopped after the claim.
// Old approved: a person approved it, but the approval process did not finish it (C3).
// All three lock their order. The script reads the store with the read key only and changes the row with
// recordStep (actor RECONCILE_ACTOR); the decision what to change is planReconcile (pure).

/** The audit actor of a change made by the reconcile script. */
export const RECONCILE_ACTOR = 'script:reconcile';

export type ReconcileList = Readonly<{
  candidates: ReconcileCandidate[]; // older than the safe delay, oldest first
  recent: number; // open rows that are still too young to touch (their request may still be running)
}>;

// One statement, so the list and the count come from the same moment. Age by the database clock.
const SELECT_OPEN = `select id, order_id, status, decision, reason_code, policy_version, amount_cents, currency,
  updated_at, updated_at < now() - $2::int * interval '1 second' as old
  from gateway.action_requests
  where store_id = $1 and action = 'refund' and status in ('unknown', 'in_progress', 'approved')
  order by updated_at, id`;

function candidateFromDb(record: Readonly<Record<string, unknown>>): ReconcileCandidate {
  const WHERE = 'listReconcileCandidates';
  const { id, order_id, status, decision, reason_code, policy_version, amount_cents, currency, updated_at } = record;
  if (typeof id !== 'string') badColumn('id', WHERE);
  if (typeof order_id !== 'string') badColumn('order_id', WHERE);
  if (status !== 'unknown' && status !== 'in_progress' && status !== 'approved') badColumn('status', WHERE);
  if (decision !== null && !DECISIONS.includes(decision as Decision)) badColumn('decision', WHERE);
  if (reason_code !== null && typeof reason_code !== 'string') badColumn('reason_code', WHERE);
  if (policy_version !== null && typeof policy_version !== 'string') badColumn('policy_version', WHERE);
  if (typeof amount_cents !== 'number' || !Number.isSafeInteger(amount_cents) || amount_cents <= 0) {
    badColumn('amount_cents', WHERE);
  }
  if (typeof currency !== 'string') badColumn('currency', WHERE);
  if (!(updated_at instanceof Date) || Number.isNaN(updated_at.getTime())) badColumn('updated_at', WHERE);
  return Object.freeze({
    id,
    orderId: order_id,
    status,
    decision: decision as Decision | null,
    reasonCode: reason_code as string | null,
    policyVersion: policy_version as string | null,
    amountCents: amount_cents,
    currency,
    updatedAt: updated_at,
  });
}

/** This store's unknown, in_progress or approved refund requests: the old ones, and how many are recent. */
export async function listReconcileCandidates(
  db: RequestsDb,
  options: Readonly<{ storeId: string; minAgeSeconds: number }>,
): Promise<ReconcileList> {
  if (!Number.isSafeInteger(options.minAgeSeconds) || options.minAgeSeconds < 0) {
    throw new Error('listReconcileCandidates: minAgeSeconds must be a non-negative integer');
  }
  const result = await db.query(SELECT_OPEN, [options.storeId, options.minAgeSeconds]);
  const candidates: ReconcileCandidate[] = [];
  let recent = 0;
  for (const record of result.rows) {
    if (typeof record.old !== 'boolean') badColumn('old', 'listReconcileCandidates');
    if (record.old) {
      candidates.push(candidateFromDb(record));
    } else {
      recent += 1;
    }
  }
  return Object.freeze({ candidates, recent });
}