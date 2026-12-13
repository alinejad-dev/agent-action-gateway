// Database self-test: proves on the real database what the app role can and cannot do.
//   npm run db:selftest
// It connects exactly like the server (shared pool, .env, role gateway_app).
// Everything runs in ONE transaction that is always rolled back: no test rows are kept,
// and if a statement that must be rejected ever succeeds, that is undone as well.
// Output contains no secrets. Exit code 1 if any check fails.
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool } from '../db/pool.js';

const APP_ROLE = 'gateway_app';
const APPROVER_ROLE = 'gateway_approver';

// Clearly fake data, in case a row is ever seen outside this test.
const STORE = 'selftest';
const RUN = randomUUID().slice(0, 8);
const ORDER_1 = `selftest-${RUN}-1`;
const ORDER_2 = `selftest-${RUN}-2`;
const ORDER_3 = `selftest-${RUN}-3`;
const ORDER_4 = `selftest-${RUN}-4`;
const ORDER_5 = `selftest-${RUN}-5`;
const ORDER_6 = `selftest-${RUN}-6`;
const KEY_1 = `key-${RUN}-1`;
const KEY_2 = `key-${RUN}-2`;
const KEY_3 = `key-${RUN}-3`;
const KEY_4 = `key-${RUN}-4`;
const KEY_5 = `key-${RUN}-5`;
const KEY_6 = `key-${RUN}-6`;
const KEY_7 = `key-${RUN}-7`;
const HASH = 'a'.repeat(64);

// PostgreSQL error codes (SQLSTATE) we expect.
const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const PERMISSION_DENIED = '42501';

type Expect =
  | { allowed: true; rows?: number } // must succeed (optionally: affect exactly this many rows)
  | { allowed: false; code: string; constraint?: string }; // must fail with this error

type Row = Record<string, unknown>;
type Params = (string | number | null)[];

let passed = 0;
let failed = 0;

function report(ok: boolean, name: string, note: string): void {
  if (ok) {
    passed++;
  } else {
    failed++;
  }
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(52)} ${note}`);
}

// Runs one statement inside a savepoint, so a rejected statement does not end the transaction.
async function check(client: PoolClient, name: string, expect: Expect, sql: string, params?: Params): Promise<Row[]> {
  await client.query('SAVEPOINT one_check');
  try {
    const res = await client.query<Row>(sql, params);
    if (!expect.allowed) {
      await client.query('ROLLBACK TO SAVEPOINT one_check'); // undo it right away
      report(false, name, 'was ALLOWED, but must be rejected');
      return [];
    }
    await client.query('RELEASE SAVEPOINT one_check');
    if (expect.rows !== undefined && res.rowCount !== expect.rows) {
      report(false, name, `expected ${expect.rows} row(s), got ${res.rowCount}`);
    } else {
      report(true, name, expect.rows === undefined ? 'allowed' : `allowed, ${res.rowCount} row(s)`);
    }
    return res.rows;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT one_check');
    const pgError = error as { code?: string; constraint?: string; message?: string };
    const got = `${pgError.code ?? 'no code'}${pgError.constraint ? ` ${pgError.constraint}` : ''}`;
    if (expect.allowed) {
      report(false, name, `must be allowed, but failed: ${pgError.message ?? ''} (${got})`);
      return [];
    }
    const sameCode = pgError.code === expect.code;
    const sameConstraint = expect.constraint === undefined || pgError.constraint === expect.constraint;
    if (sameCode && sameConstraint) {
      report(true, name, `rejected (${got})`);
    } else {
      const wanted = `${expect.code}${expect.constraint ? ` ${expect.constraint}` : ''}`;
      report(false, name, `rejected with ${got}, expected ${wanted}`);
    }
    return [];
  }
}

const allowed: Expect = { allowed: true };
const denied: Expect = { allowed: false, code: PERMISSION_DENIED };

const CLAIM_SQL = `
  insert into gateway.action_requests
    (store_id, action, order_id, idempotency_key, request_hash, amount_cents, currency, actor)
  values ($1, 'refund', $2, $3, $4, $5, 'USD', 'selftest')
  returning id`;

const CLAIM_CANCEL_SQL = `
  insert into gateway.action_requests
    (store_id, action, order_id, idempotency_key, request_hash, actor)
  values ($1, 'cancel', $2, $3, $4, 'selftest')
  returning id`;

const AUDIT_SQL = `
  insert into gateway.audit_log (request_id, event_type, tool, store_id, order_id, amount_cents, decision, outcome, actor)
  values ($1, $2, 'request_refund', $3, $4, 1800, 'AUTO_APPROVE', $5, 'selftest')`;

async function runChecks(client: PoolClient): Promise<void> {
  // ----- Claim (idempotency) -----
  const claimed = await check(client, 'claim a refund request', allowed, CLAIM_SQL, [STORE, ORDER_1, KEY_1, HASH, 1800]);
  const id = String(claimed[0]?.id ?? '');

  await check(
    client,
    'same idempotency key again',
    { allowed: false, code: UNIQUE_VIOLATION, constraint: 'action_requests_idempotency_key' },
    CLAIM_SQL,
    [STORE, ORDER_2, KEY_1, HASH, 1800],
  );
  await check(
    client,
    'new key, but the order already has an open request',
    { allowed: false, code: UNIQUE_VIOLATION, constraint: 'action_requests_one_open_per_order' },
    CLAIM_SQL,
    [STORE, ORDER_1, KEY_2, HASH, 1800],
  );
  await check(
    client,
    'refund without an amount',
    { allowed: false, code: CHECK_VIOLATION, constraint: 'refund_has_amount' },
    CLAIM_SQL,
    [STORE, ORDER_3, KEY_3, HASH, null],
  );

  // ----- Updates on an open request -----
  await check(client, 'change the amount after the claim', denied,
    'update gateway.action_requests set amount_cents = 1 where id = $1', [id]);
  await check(
    client,
    'status "rejected" without decision REJECT',
    { allowed: false, code: CHECK_VIOLATION, constraint: 'rejected_means_reject' },
    "update gateway.action_requests set status = 'rejected' where id = $1",
    [id],
  );
  await check(
    client,
    'status change that is not allowed (-> cancelled)',
    { allowed: false, code: CHECK_VIOLATION },
    "update gateway.action_requests set status = 'cancelled' where id = $1",
    [id],
  );

  // ----- Happy path: decision -> execute -> finished -----
  await check(client, 'audit row: decision', allowed, AUDIT_SQL, [id, 'decision', STORE, ORDER_1, null]);
  await check(
    client,
    'finish the request (in_progress -> succeeded)',
    { allowed: true, rows: 1 },
    `update gateway.action_requests
        set status = 'succeeded', decision = 'AUTO_APPROVE', reason_code = 'SELFTEST',
            policy_version = 'selftest', store_refund_id = 'selftest-refund'
      where id = $1`,
    [id],
  );
  await check(client, 'audit row: execution', allowed, AUDIT_SQL, [id, 'execution', STORE, ORDER_1, 'succeeded']);

  // ----- Finished rows -----
  await check(
    client,
    'change a finished request (hidden by RLS)',
    { allowed: true, rows: 0 },
    "update gateway.action_requests set status = 'failed' where id = $1",
    [id],
  );
  await check(client, 'new request for the same order after it finished', allowed,
    CLAIM_SQL, [STORE, ORDER_1, KEY_4, HASH, 1800]);

  // ----- Waiting for a person (migration 002) -----
  const waiting = await check(client, 'claim a second refund request', allowed, CLAIM_SQL, [STORE, ORDER_4, KEY_5, HASH, 4000]);
  const waitingId = String(waiting[0]?.id ?? '');
  await check(
    client,
    'in_progress -> pending_approval with an expiry',
    { allowed: true, rows: 1 },
    `update gateway.action_requests
        set status = 'pending_approval', decision = 'NEEDS_APPROVAL', reason_code = 'SELFTEST',
            policy_version = 'selftest', expires_at = now() + interval '1 day'
      where id = $1`,
    [waitingId],
  );
  await check(
    client,
    'change the expiry after it was set',
    { allowed: false, code: CHECK_VIOLATION },
    "update gateway.action_requests set expires_at = now() + interval '9 days' where id = $1",
    [waitingId],
  );
  await check(client, 'approve as the server role', denied,
    "update gateway.action_requests set status = 'approved' where id = $1", [waitingId]);
  await check(client, 'set the approver column', denied,
    "update gateway.action_requests set approver = 'U0SELFTEST' where id = $1", [waitingId]);
  await check(client, 'set the Slack message reference', denied,
    "update gateway.action_requests set slack_channel = 'C0SELFTEST', slack_message_ts = '1.1' where id = $1",
    [waitingId]);
  await check(
    client,
    'expire before the expiry time',
    { allowed: false, code: CHECK_VIOLATION },
    "update gateway.action_requests set status = 'expired' where id = $1",
    [waitingId],
  );
  await check(client, 'audit row: approval (only the approval role)', denied,
    AUDIT_SQL, [waitingId, 'approval', STORE, ORDER_4, 'approved']);
  await check(client, 'audit row: refusal', allowed, AUDIT_SQL, [waitingId, 'refusal', STORE, ORDER_4, 'REFUND_PENDING']);
  await check(
    client,
    'operator cancel (pending_approval -> cancelled)',
    { allowed: true, rows: 1 },
    "update gateway.action_requests set status = 'cancelled' where id = $1",
    [waitingId],
  );

  // ----- Reconciliation and cancel rows -----
  const lost = await check(client, 'claim a third refund request', allowed, CLAIM_SQL, [STORE, ORDER_5, KEY_6, HASH, 1800]);
  const lostId = String(lost[0]?.id ?? '');
  await check(
    client,
    'in_progress -> unknown (no answer from the store)',
    { allowed: true, rows: 1 },
    "update gateway.action_requests set status = 'unknown', decision = 'AUTO_APPROVE' where id = $1",
    [lostId],
  );
  await check(
    client,
    'reconcile: unknown -> failed',
    { allowed: true, rows: 1 },
    "update gateway.action_requests set status = 'failed', reason_code = 'NOT_IN_STORE' where id = $1",
    [lostId],
  );
  await check(client, 'claim a cancel request (no amount)', allowed, CLAIM_CANCEL_SQL, [STORE, ORDER_6, KEY_7, HASH]);

  // ----- Schema facts from migration 002 -----
  await check(
    client,
    'trigger functions have a fixed search_path',
    { allowed: true, rows: 2 },
    `select p.proname from pg_proc p
      where p.pronamespace = 'gateway'::regnamespace
        and p.proname in ('action_requests_before_update', 'audit_log_append_only')
        and p.proconfig @> array['search_path=""']`,
  );
  await check(
    client,
    'an approved request still locks the order',
    { allowed: true, rows: 1 },
    `select indexname from pg_indexes
      where schemaname = 'gateway' and indexname = 'action_requests_one_open_per_order'
        and indexdef like '%''approved''%'`,
  );

  // ----- Audit log is append-only -----
  await check(client, 'UPDATE audit_log', denied, "update gateway.audit_log set outcome = 'changed' where request_id = $1", [id]);
  await check(client, 'DELETE FROM audit_log', denied, 'delete from gateway.audit_log where request_id = $1', [id]);
  await check(client, 'TRUNCATE audit_log', denied, 'truncate gateway.audit_log');
  await check(client, 'disable the triggers on audit_log', denied, 'alter table gateway.audit_log disable trigger all');

  // ----- No delete, no DDL, no admin tables -----
  await check(client, 'DELETE FROM action_requests', denied, 'delete from gateway.action_requests where id = $1', [id]);
  await check(client, 'TRUNCATE action_requests', denied, 'truncate gateway.action_requests cascade');
  await check(client, 'DROP TABLE audit_log', denied, 'drop table gateway.audit_log');
  await check(client, 'CREATE TABLE in schema gateway', denied, 'create table gateway.selftest_table (i int)');
  await check(client, 'CREATE TABLE in schema public', denied, 'create table public.selftest_table (i int)');
  await check(client, 'read gateway.schema_migrations', denied, 'select version from gateway.schema_migrations');

  // ----- No privilege escalation -----
  await check(client, 'give itself CREATEROLE', denied, `alter role ${APP_ROLE} createrole`);
  await check(client, 'become the admin (SET ROLE postgres)', denied, 'set role postgres');
  await check(client, 'become the approval role', denied, `set role ${APPROVER_ROLE}`);
}

async function main(): Promise<void> {
  const who = await pool.query<{ usr: string; rolsuper: boolean; rolcreaterole: boolean; rolbypassrls: boolean }>(
    'select current_user as usr, rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = current_user',
  );
  const me = who.rows[0];
  if (me?.usr !== APP_ROLE) {
    // The admin bypasses RLS, so the results would be misleading.
    throw new Error(`This test must run as ${APP_ROLE} (DB_USER in .env). Connected as: ${me?.usr ?? 'unknown'}`);
  }
  console.log(`Database self-test as ${me.usr} (one transaction, rolled back at the end)`);
  report(!me.rolsuper && !me.rolcreaterole && !me.rolbypassrls, 'role is not superuser / createrole / bypassrls', '');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      await runChecks(client);
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    client.release();
  }

  const left = await pool.query<{ n: number }>(
    'select count(*)::int as n from gateway.action_requests where store_id = $1 and order_id like $2',
    [STORE, `selftest-${RUN}-%`],
  );
  report(left.rows[0]?.n === 0, 'no test rows left after the rollback', `${left.rows[0]?.n ?? '?'} row(s)`);

  console.log(`Result: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main()
  .catch((err: unknown) => {
    // Print only the error message, never the config (it contains the password).
    console.error('Self-test could not run:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());