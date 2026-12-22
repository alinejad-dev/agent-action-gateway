// The database side of the approval process (Phase 3), run as the role gateway_approver (migration 002).
// Not used by the MCP server. Every decision is ONE atomic update on the stored row, saved together with its
// audit entry: Slack clicks can arrive twice and old messages stay clickable, so the row decides, never the
// process's memory. Times (expiry, decision time) come from the database clock only.
// Similar names: src/approvals/* are the pure parts (message, click, recheck); this file is the SQL.
import type { Pool, PoolClient } from 'pg';
import type { Decision, RequestStatus } from '../actions/refundAnswer.js';
import {
  badColumn,
  DECISIONS,
  inTransaction,
  insertAudit,
  REFUND_TOOL,
  singleRow,
  STATUSES,
  type RequestsDb,
} from './refundRequests.js';

/** The audit actor of what the approval process does on its own (expiry, execution after an approval). */
export const APPROVALS_ACTOR = 'approvals';

/** The audit actor of a person's click: the Slack user ID (also stored in the approver column). */
export function slackActor(userId: string): string {
  return `slack:${userId}`;
}

/** Advisory lock class of the approval process (7340001 is the migration runner's). */
export const APPROVALS_LOCK_CLASS = 7_340_002;

/** A refund request as the approval process sees it. No customer data exists in this table. */
export type ApprovalRow = Readonly<{
  id: string;
  storeId: string;
  orderId: string;
  amountCents: number;
  currency: string;
  status: RequestStatus;
  decision: Decision | null;
  reasonCode: string | null;
  policyVersion: string | null;
  storeRefundId: string | null;
  approver: string | null;
  expiresAt: Date | null;
  slackChannel: string | null;
  slackMessageTs: string | null;
}>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Same rules as src/slack/keys.ts (SLACK_APPROVAL_CHANNEL, SLACK_APPROVER_IDS); they fit the columns of 002.
const CHANNEL_ID = /^C[A-Z0-9]{8,31}$/;
const MEMBER_ID = /^[UW][A-Z0-9]{8,31}$/;
// The slack_message_ts column of migration 002.
const MESSAGE_TS = /^[0-9]{1,12}\.[0-9]{1,8}$/;

// Explicit columns, never "*".
const COLUMNS = `id, action, store_id, order_id, amount_cents, currency, status, decision, reason_code,
  policy_version, store_refund_id, approver, expires_at, slack_channel, slack_message_ts`;

function nullOrString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

/** A row of gateway.action_requests -> ApprovalRow. Anything unexpected is a bug: throw (column name, no value). */
export function approvalRowFromDb(record: Readonly<Record<string, unknown>>): ApprovalRow {
  const WHERE = 'approvalRowFromDb';
  const { id, action, store_id, order_id, amount_cents, currency, status, decision, reason_code } = record;
  const { policy_version, store_refund_id, approver, expires_at, slack_channel, slack_message_ts } = record;
  if (typeof id !== 'string' || !UUID.test(id)) badColumn('id', WHERE);
  if (action !== 'refund') badColumn('action', WHERE);
  if (typeof store_id !== 'string') badColumn('store_id', WHERE);
  if (typeof order_id !== 'string') badColumn('order_id', WHERE);
  if (typeof amount_cents !== 'number' || !Number.isSafeInteger(amount_cents) || amount_cents <= 0) {
    badColumn('amount_cents', WHERE);
  }
  if (typeof currency !== 'string') badColumn('currency', WHERE);
  if (!STATUSES.includes(status as RequestStatus)) badColumn('status', WHERE);
  if (decision !== null && !DECISIONS.includes(decision as Decision)) badColumn('decision', WHERE);
  if (!nullOrString(reason_code)) badColumn('reason_code', WHERE);
  if (!nullOrString(policy_version)) badColumn('policy_version', WHERE);
  if (!nullOrString(store_refund_id)) badColumn('store_refund_id', WHERE);
  if (!nullOrString(approver)) badColumn('approver', WHERE);
  if (expires_at !== null && !(expires_at instanceof Date && !Number.isNaN(expires_at.getTime()))) {
    badColumn('expires_at', WHERE);
  }
  if (!nullOrString(slack_channel)) badColumn('slack_channel', WHERE);
  if (!nullOrString(slack_message_ts) || (slack_channel === null) !== (slack_message_ts === null)) {
    badColumn('slack_message_ts', WHERE);
  }
  return Object.freeze({
    id,
    storeId: store_id,
    orderId: order_id,
    amountCents: amount_cents,
    currency,
    status: status as RequestStatus,
    decision: decision as Decision | null,
    reasonCode: reason_code,
    policyVersion: policy_version,
    storeRefundId: store_refund_id,
    approver,
    expiresAt: expires_at as Date | null,
    slackChannel: slack_channel,
    slackMessageTs: slack_message_ts,
  });
}

function checkId(id: string, where: string): void {
  if (!UUID.test(id)) {
    throw new Error(`${where}: the request id must be a lowercase UUID`);
  }
}

function checkLimit(limit: number, max: number, where: string): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
    throw new Error(`${where}: limit must be a whole number from 1 to ${max}`);
  }
}

function checkSlackRef(channel: string, messageTs: string, where: string): void {
  if (!CHANNEL_ID.test(channel)) {
    throw new Error(`${where}: not a Slack channel ID`);
  }
  if (!MESSAGE_TS.test(messageTs)) {
    throw new Error(`${where}: not a Slack message timestamp`);
  }
}

// ---- Posting (B6): requests that wait for a person and have no message yet ----

const SELECT_TO_POST = `select ${COLUMNS}, now() as db_now from gateway.action_requests
  where store_id = $1 and action = 'refund' and status = 'pending_approval'
    and slack_message_ts is null and expires_at > now()
  order by created_at, id
  limit $2`;

export type ToPost = Readonly<{ rows: ApprovalRow[]; dbNow: Date | null }>;

/** Oldest first. dbNow = the database clock (for "delivered N days ago"); null when there is nothing to post. */
export async function listToPost(
  db: RequestsDb,
  options: Readonly<{ storeId: string; limit: number }>,
): Promise<ToPost> {
  checkLimit(options.limit, 100, 'listToPost');
  const result = await db.query(SELECT_TO_POST, [options.storeId, options.limit]);
  const first = result.rows[0] as Record<string, unknown> | undefined;
  const dbNow = first === undefined ? null : first.db_now;
  if (dbNow !== null && !(dbNow instanceof Date)) {
    badColumn('db_now', 'listToPost');
  }
  return { rows: result.rows.map((record) => approvalRowFromDb(record)), dbNow };
}

// Set once (the trigger refuses a second change). Only while the request still waits: a request decided,
// cancelled or expired in the meantime keeps no message reference; the process then logs it.
const SAVE_MESSAGE = `update gateway.action_requests
  set slack_channel = $3, slack_message_ts = $4
  where id = $1 and store_id = $2 and action = 'refund' and status = 'pending_approval'
    and slack_message_ts is null`;

/** true = saved. false = the request no longer waits, or already has a message. Not an audit event. */
export async function saveMessage(
  db: RequestsDb,
  message: Readonly<{ id: string; storeId: string; channel: string; messageTs: string }>,
): Promise<boolean> {
  checkId(message.id, 'saveMessage');
  checkSlackRef(message.channel, message.messageTs, 'saveMessage');
  const result = await db.query(SAVE_MESSAGE, [message.id, message.storeId, message.channel, message.messageTs]);
  return result.rowCount === 1;
}

// ---- A person's decision (B8 steps 4-5) ----

// The one atomic decision. Two clicks (two people, two devices, a duplicate message) end as one decision:
// the second update finds the row no longer pending. "expires_at > now()": the database clock decides.
// The click must come from the message saved with this request: a button on any other message could show another
// order or amount than the one it decides. No message saved yet = null = no match: nothing changes.
const DECIDE = `update gateway.action_requests
  set status = $3, approver = $4
  where id = $1 and store_id = $2 and action = 'refund' and status = 'pending_approval' and expires_at > now()
    and slack_channel = $5 and slack_message_ts = $6
  returning ${COLUMNS}`;

const SELECT_ONE = `select ${COLUMNS},
    (expires_at is not null and expires_at <= now()) as past_expiry
  from gateway.action_requests
  where id = $1 and store_id = $2 and action = 'refund'`;

export type DecideRequest = Readonly<{
  id: string;
  storeId: string;
  decision: 'approve' | 'deny';
  approver: string; // Slack user ID, already on the approver list
  channel: string; // the clicked message: must be the one saved with the request (also the audit detail)
  messageTs: string;
}>;

export type DecideResult =
  | Readonly<{ outcome: 'decided'; row: ApprovalRow }>
  // Already decided, finished, cancelled, its expiry has passed, or the click came from a message that is not the
  // saved one (row.slackChannel / slackMessageTs tell): nothing changed, no audit entry.
  | Readonly<{ outcome: 'not_open'; row: ApprovalRow; pastExpiry: boolean }>
  // No refund request with this id in this store: nothing changed.
  | Readonly<{ outcome: 'not_found' }>;

/** Approve or deny + its audit entry ("approval", actor slack:<id>) in ONE transaction. */
export async function decide(db: RequestsDb, request: DecideRequest): Promise<DecideResult> {
  checkId(request.id, 'decide');
  if (!MEMBER_ID.test(request.approver)) {
    throw new Error('decide: the approver must be a Slack member ID');
  }
  checkSlackRef(request.channel, request.messageTs, 'decide');
  const status = request.decision === 'approve' ? 'approved' : 'denied';
  return inTransaction(db, async (client) => {
    const updated = await client.query(DECIDE, [
      request.id,
      request.storeId,
      status,
      request.approver,
      request.channel,
      request.messageTs,
    ]);
    if (updated.rowCount === 1) {
      const row = approvalRowFromDb(singleRow(updated.rows, 'decide'));
      await insertAudit(client, REFUND_TOOL, row.id, 'approval', status, slackActor(request.approver), {
        channel: request.channel,
        messageTs: request.messageTs,
      });
      return { outcome: 'decided', row };
    }
    const current = await client.query(SELECT_ONE, [request.id, request.storeId]);
    if (current.rowCount === 0) {
      return { outcome: 'not_found' };
    }
    const record = singleRow(current.rows, 'decide');
    if (typeof record.past_expiry !== 'boolean') {
      badColumn('past_expiry', 'decide');
    }
    return { outcome: 'not_open', row: approvalRowFromDb(record), pastExpiry: record.past_expiry };
  });
}

/** One request of this store (a click on a decided request re-shows its result), or null. */
export async function readRequest(
  db: RequestsDb,
  request: Readonly<{ id: string; storeId: string }>,
): Promise<ApprovalRow | null> {
  checkId(request.id, 'readRequest');
  const result = await db.query(SELECT_ONE, [request.id, request.storeId]);
  if (result.rowCount === 0) {
    return null;
  }
  return approvalRowFromDb(singleRow(result.rows, 'readRequest'));
}

// ---- A click by someone who is not on the approver list (B10) ----

// Like the refusals of part A: request_id, store and order from the clicked request; amount, decision, reason,
// policy version and refund id stay null (they belong to the request, not to this event).
const INSERT_NOT_APPROVER = `insert into gateway.audit_log
  (request_id, event_type, tool, store_id, order_id, outcome, actor, detail)
  select id, 'refusal', $3, store_id, order_id, 'NOT_APPROVER', $4, '{}'::jsonb
  from gateway.action_requests where id = $1 and store_id = $2 and action = 'refund'`;

/** true = audited. false = no refund request with this id in this store (nothing written). */
export async function recordNotApprover(
  db: RequestsDb,
  refusal: Readonly<{ requestId: string; storeId: string; userId: string }>,
): Promise<boolean> {
  checkId(refusal.requestId, 'recordNotApprover');
  if (!MEMBER_ID.test(refusal.userId)) {
    throw new Error('recordNotApprover: the user must be a Slack member ID');
  }
  const result = await db.query(INSERT_NOT_APPROVER, [
    refusal.requestId,
    refusal.storeId,
    REFUND_TOOL,
    slackActor(refusal.userId),
  ]);
  return result.rowCount === 1;
}

// ---- Expiry (C1) ----

// The trigger itself refuses "expired" before expires_at, on the same clock.
const EXPIRE_DUE = `update gateway.action_requests
  set status = 'expired'
  where id in (
    select id from gateway.action_requests
    where store_id = $1 and action = 'refund' and status = 'pending_approval' and expires_at <= now()
    order by expires_at, id
    limit $2)
  and status = 'pending_approval'
  returning ${COLUMNS}`;

const INSERT_EXPIRED_AUDIT = `insert into gateway.audit_log
  (request_id, event_type, tool, store_id, order_id, amount_cents, decision, reason_code,
   policy_version, outcome, store_refund_id, actor, detail)
  select id, 'approval', $2, store_id, order_id, amount_cents, decision, reason_code,
   policy_version, 'expired', store_refund_id, $3, '{}'::jsonb
  from gateway.action_requests where id = any($1::uuid[])
  order by expires_at, id`;

/** Expires this store's waiting requests whose time is up + one audit entry each, in ONE transaction. */
export async function expireDue(
  db: RequestsDb,
  options: Readonly<{ storeId: string; limit: number }>,
): Promise<ApprovalRow[]> {
  checkLimit(options.limit, 100, 'expireDue');
  return inTransaction(db, async (client) => {
    const updated = await client.query(EXPIRE_DUE, [options.storeId, options.limit]);
    const rows = updated.rows.map((record) => approvalRowFromDb(record));
    if (rows.length === 0) {
      return rows;
    }
    const ids = rows.map((row) => row.id);
    const audited = await client.query(INSERT_EXPIRED_AUDIT, [ids, REFUND_TOOL, APPROVALS_ACTOR]);
    if (audited.rowCount !== rows.length) {
      throw new Error(`expireDue: expected ${rows.length} audit rows, inserted ${audited.rowCount}`);
    }
    return rows;
  });
}

// ---- Messages that still show buttons (C1, C2, B12) ----

/** Statuses whose message text never changes again (approved is not one: its refund is still running). */
export const FINAL_STATUSES = ['succeeded', 'rejected', 'failed', 'unknown', 'denied', 'expired', 'cancelled'] as const;

// A request decided, expired, cancelled or reconciled while the process was busy or stopped still shows its buttons.
// Every round updates the recent ones again (chat.update is idempotent); the process remembers which status it
// already showed. unknown is in the list although reconciliation changes it later: the new status is a new update.
const SELECT_FINAL_MESSAGES = `select ${COLUMNS} from gateway.action_requests
  where store_id = $1 and action = 'refund' and slack_message_ts is not null
    and status in (${FINAL_STATUSES.map((status) => `'${status}'`).join(', ')})
    and updated_at > now() - make_interval(hours => $2::int)
  order by updated_at, id
  limit $3 offset $4`;

/**
 * This store's requests with a message and a final status, changed within the last withinHours, oldest first.
 * offset: how many of them to skip (the caller reads page by page).
 */
export async function listFinalMessages(
  db: RequestsDb,
  options: Readonly<{ storeId: string; withinHours: number; limit: number; offset?: number }>,
): Promise<ApprovalRow[]> {
  const { storeId, withinHours, limit, offset = 0 } = options;
  checkLimit(withinHours, 168, 'listFinalMessages (withinHours)');
  checkLimit(limit, 100, 'listFinalMessages');
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('listFinalMessages: offset must be a non-negative whole number');
  }
  const result = await db.query(SELECT_FINAL_MESSAGES, [storeId, withinHours, limit, offset]);
  return result.rows.map((record) => approvalRowFromDb(record));
}

// ---- One approval process per store (B5) ----

/** Held for the process's lifetime. release() is safe to call more than once. */
export type StoreLock = Readonly<{ release: () => Promise<void> }>;

/**
 * A session-level advisory lock on its own connection: null if another process holds it.
 * Works through Supabase's SESSION pooler (port 5432; a transaction pooler would not keep the lock).
 * onLost: the lock's connection broke (network, database restart, terminated session). The lock is gone with it,
 * so a second process could start: the caller must stop. Called at most once, never after release().
 */
export async function tryLockStore(
  pool: Pick<Pool, 'connect'>,
  storeId: string,
  onLost: (error: Error) => void,
): Promise<StoreLock | null> {
  const client: PoolClient = await pool.connect();
  let locked: unknown;
  try {
    const result = await client.query('select pg_try_advisory_lock($1::int, hashtext($2)) as locked', [
      APPROVALS_LOCK_CLASS,
      storeId,
    ]);
    locked = (result.rows[0] as Record<string, unknown> | undefined)?.locked;
  } catch (error) {
    client.release(error instanceof Error ? error : new Error('advisory lock failed'));
    throw error;
  }
  if (locked !== true) {
    client.release();
    return null;
  }
  let finished = false;
  // A checked-out connection that breaks emits "error" (and "end"); without a listener Node would crash. The
  // listeners stay on a destroyed connection (it is never reused), so a late second "error" is swallowed too.
  const lost = (error?: unknown) => {
    if (finished) {
      return;
    }
    finished = true;
    const reason = error instanceof Error ? error : new Error('the lock connection closed');
    client.release(reason); // destroys it
    onLost(reason);
  };
  const onEnd = () => lost();
  const detach = () => {
    client.removeListener('error', lost);
    client.removeListener('end', onEnd);
  };
  client.on('error', lost);
  client.on('end', onEnd);
  return {
    release: async () => {
      if (finished) {
        return;
      }
      finished = true;
      try {
        await client.query('select pg_advisory_unlock($1::int, hashtext($2))', [APPROVALS_LOCK_CLASS, storeId]);
        // Back to the pool: without the lock's listeners.
        detach();
        client.release();
      } catch (error) {
        // Closing the connection ends the session, which frees the lock as well.
        client.release(error instanceof Error ? error : new Error('advisory unlock failed'));
      }
    },
  };
}