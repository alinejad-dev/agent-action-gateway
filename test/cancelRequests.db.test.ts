// Integration test for cancel requests against a real, LOCAL Postgres with migrations/001_init.sql applied,
// connected as the app role from .env. Skipped unless GATEWAY_DB_TEST=1 (CI has no database yet: P4-1).
// Never against Supabase: the app role cannot delete rows and the audit log is append-only,
// so test rows would stay forever. Every run uses its own random store_id, so runs never collide.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rowAfterCancelDecision, rowAfterCancelExecution } from '../src/actions/cancelAnswer.js';
import { cancelRequestHash } from '../src/actions/cancelInput.js';
import {
  planCancelReconcile,
  type CancelReconcileCandidate,
  type CancelStoreView,
} from '../src/actions/reconcileCancel.js';
import { rowAfterReadError } from '../src/actions/refundAnswer.js';
import { refundRequestHash } from '../src/actions/refundInput.js';
import {
  CANCEL_TOOL,
  claimCancel,
  listCancelReconcileCandidates,
  recordCancelReplay,
  recordCancelStep,
  type CancelClaim,
} from '../src/db/cancelRequests.js';
import { createPool, resolveDbSettings } from '../src/db/dbSettings.js';
import {
  claimRefund,
  listPendingRefunds,
  listReconcileCandidates,
  RECONCILE_ACTOR,
  recordStep,
  type RefundClaim,
  type StepAudit,
} from '../src/db/refundRequests.js';

const ENABLED = process.env.GATEWAY_DB_TEST === '1';
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
const VERSION = '2026-12-06.1+86a46229e277';
const AUTO = { decision: 'AUTO_APPROVE', reasonCode: 'UNPAID_ORDER', policyVersion: VERSION } as const;
const PAID = { decision: 'REJECT', reasonCode: 'PAID_ORDER', policyVersion: VERSION } as const;
const DETAIL = { order: { orderId: '2001', status: 'processing', paid: true, totalCents: 2200 } };
const DECISION_AUDIT: StepAudit = { eventType: 'decision', outcome: null, detail: DETAIL };

describe.skipIf(!ENABLED)('cancel requests on a real Postgres (GATEWAY_DB_TEST=1)', () => {
  let pool: Pool;
  const storeId = `itest-${randomBytes(4).toString('hex')}`;
  let counter = 0;

  function claimFor(orderId: string, key?: string, store = storeId): CancelClaim {
    counter += 1;
    return {
      storeId: store,
      orderId,
      idempotencyKey: key ?? `itest-cancel-${counter}`,
      requestHash: cancelRequestHash(store, { orderId }),
      actor: 'stdio',
    };
  }

  function refundClaimFor(orderId: string, key?: string): RefundClaim {
    counter += 1;
    return {
      storeId,
      orderId,
      amountCents: 2200,
      currency: 'USD',
      idempotencyKey: key ?? `itest-refund-${counter}`,
      requestHash: refundRequestHash(storeId, { orderId, amountCents: 2200, currency: 'USD' }),
      actor: 'stdio',
    };
  }

  async function claimNew(orderId: string) {
    const result = await claimCancel(pool, claimFor(orderId));
    if (result.outcome !== 'claimed') {
      throw new Error(`expected claimed, got ${result.outcome}`);
    }
    return result.row;
  }

  async function decide(id: string, decision: typeof AUTO | typeof PAID) {
    return recordCancelStep(pool, {
      id,
      storeId,
      expectedStatus: 'in_progress',
      change: rowAfterCancelDecision(decision),
      audit: DECISION_AUDIT,
    });
  }

  async function auditRows(requestId: string) {
    const result = await pool.query(
      `select event_type, tool, store_id, order_id, amount_cents, decision, reason_code, policy_version,
              outcome, store_refund_id, actor, detail
       from gateway.audit_log where request_id = $1 order by id`,
      [requestId],
    );
    return result.rows;
  }

  async function statusOf(id: string) {
    const result = await pool.query('select status from gateway.action_requests where id = $1', [id]);
    return result.rows[0]?.status;
  }

  beforeAll(() => {
    const env = parseEnv(readFileSync(resolve(import.meta.dirname, '../.env'), 'utf8'));
    const resolved = resolveDbSettings(env);
    if (!resolved.ok || resolved.settings === null) {
      throw new Error('GATEWAY_DB_TEST=1 needs complete DB_* settings in .env');
    }
    if (!LOCAL_HOSTS.includes(resolved.settings.host)) {
      throw new Error('GATEWAY_DB_TEST refuses to run against a database that is not on this machine');
    }
    pool = createPool(resolved.settings);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('runs as the app role, not as an admin', async () => {
    const result = await pool.query('select current_user');
    expect(result.rows[0].current_user).toBe('gateway_app');
  });

  it("claims a new cancel: in_progress, action 'cancel', no amount, no currency, actor and hash stored", async () => {
    const claim = claimFor('2001');
    const result = await claimCancel(pool, claim);
    expect(result.outcome).toBe('claimed');
    if (result.outcome !== 'claimed') return;
    expect(result.row).toEqual({ id: result.row.id, status: 'in_progress', decision: null, reasonCode: null });
    const stored = await pool.query(
      `select store_id, action, order_id, idempotency_key, request_hash, amount_cents, currency, store_refund_id,
              actor
       from gateway.action_requests where id = $1`,
      [result.row.id],
    );
    expect(stored.rows).toEqual([
      {
        store_id: storeId,
        action: 'cancel',
        order_id: '2001',
        idempotency_key: claim.idempotencyKey,
        request_hash: claim.requestHash,
        amount_cents: null,
        currency: null,
        store_refund_id: null,
        actor: 'stdio',
      },
    ]);
  });

  it('same key + same order -> replay of the same row, nothing new saved', async () => {
    const claim = claimFor('2002');
    const first = await claimCancel(pool, claim);
    const second = await claimCancel(pool, claim);
    expect(first.outcome).toBe('claimed');
    expect(second.outcome).toBe('replay');
    if (first.outcome !== 'claimed' || second.outcome !== 'replay') return;
    expect(second.row).toEqual(first.row);
    const count = await pool.query(
      'select count(*)::int as n from gateway.action_requests where store_id = $1 and order_id = $2',
      [storeId, '2002'],
    );
    expect(count.rows[0].n).toBe(1);
  });

  it('same key + another order -> key_reused, nothing saved', async () => {
    const claim = claimFor('2003');
    await claimCancel(pool, claim);
    expect(await claimCancel(pool, claimFor('2004', claim.idempotencyKey))).toEqual({ outcome: 'key_reused' });
    const count = await pool.query(
      'select count(*)::int as n from gateway.action_requests where store_id = $1 and order_id = $2',
      [storeId, '2004'],
    );
    expect(count.rows[0].n).toBe(0);
  });

  it('a key used for a refund is key_reused for a cancel of the same order, and the reverse', async () => {
    const refund = refundClaimFor('2005');
    expect((await claimRefund(pool, refund)).outcome).toBe('claimed');
    expect(await claimCancel(pool, claimFor('2005', refund.idempotencyKey))).toEqual({ outcome: 'key_reused' });

    const cancel = claimFor('2006');
    expect((await claimCancel(pool, cancel)).outcome).toBe('claimed');
    const cancelRow = await claimCancel(pool, cancel); // replay: the row that holds the key
    if (cancelRow.outcome !== 'replay') throw new Error('expected replay');
    expect(await claimRefund(pool, refundClaimFor('2006', cancel.idempotencyKey))).toEqual({
      outcome: 'key_reused',
      blockingId: cancelRow.row.id,
    });
  });

  it('one open request per order across actions: an open refund blocks a cancel and the reverse', async () => {
    expect((await claimRefund(pool, refundClaimFor('2007'))).outcome).toBe('claimed');
    expect(await claimCancel(pool, claimFor('2007'))).toEqual({ outcome: 'pending' });

    const cancel = await claimNew('2008');
    expect(await claimRefund(pool, refundClaimFor('2008'))).toEqual({ outcome: 'pending', blockingId: cancel.id });
    await decide(cancel.id, PAID); // finished -> the order is free for a refund again
    expect((await claimRefund(pool, refundClaimFor('2008'))).outcome).toBe('claimed');
  });

  it('REJECT PAID_ORDER: row rejected + one decision audit entry (cancel_order, no amount); order free', async () => {
    const row = await claimNew('2009');
    const done = await decide(row.id, PAID);
    expect(done).toEqual({ id: row.id, status: 'rejected', decision: 'REJECT', reasonCode: 'PAID_ORDER' });
    expect(await auditRows(row.id)).toEqual([
      {
        event_type: 'decision',
        tool: 'cancel_order',
        store_id: storeId,
        order_id: '2009',
        amount_cents: null,
        decision: 'REJECT',
        reason_code: 'PAID_ORDER',
        policy_version: VERSION,
        outcome: null,
        store_refund_id: null,
        actor: 'stdio',
        detail: DETAIL,
      },
    ]);
    expect((await claimCancel(pool, claimFor('2009'))).outcome).toBe('claimed');
  });

  it('AUTO_APPROVE then cancelled: decision keeps in_progress (locked), execution -> succeeded', async () => {
    const row = await claimNew('2010');
    const decided = await decide(row.id, AUTO);
    expect(decided).toEqual({
      id: row.id,
      status: 'in_progress',
      decision: 'AUTO_APPROVE',
      reasonCode: 'UNPAID_ORDER',
    });
    expect(await claimCancel(pool, claimFor('2010'))).toEqual({ outcome: 'pending' }); // still locked
    const done = await recordCancelStep(pool, {
      id: row.id,
      storeId,
      expectedStatus: 'in_progress',
      change: rowAfterCancelExecution(AUTO, { outcome: 'cancelled' }),
      audit: { eventType: 'execution', outcome: 'cancelled', detail: {} },
    });
    expect(done).toEqual({ id: row.id, status: 'succeeded', decision: 'AUTO_APPROVE', reasonCode: 'UNPAID_ORDER' });
    const audit = await auditRows(row.id);
    expect(audit.map((a) => [a.event_type, a.tool, a.outcome, a.amount_cents, a.store_refund_id])).toEqual([
      ['decision', 'cancel_order', null, null, null],
      ['execution', 'cancel_order', 'cancelled', null, null],
    ]);
    expect((await claimCancel(pool, claimFor('2010'))).outcome).toBe('claimed'); // free again
  });

  it('AUTO_APPROVE then the store refused: failed with the store code', async () => {
    const row = await claimNew('2011');
    await decide(row.id, AUTO);
    const done = await recordCancelStep(pool, {
      id: row.id,
      storeId,
      expectedStatus: 'in_progress',
      change: rowAfterCancelExecution(AUTO, { outcome: 'rejected', reason: 'ORDER_NOT_FOUND' }),
      audit: { eventType: 'execution', outcome: 'rejected:ORDER_NOT_FOUND', detail: {} },
    });
    expect(done).toEqual({ id: row.id, status: 'failed', decision: 'AUTO_APPROVE', reasonCode: 'ORDER_NOT_FOUND' });
  });

  it('AUTO_APPROVE then no answer: unknown keeps the order locked for cancels and refunds', async () => {
    const row = await claimNew('2012');
    await decide(row.id, AUTO);
    const done = await recordCancelStep(pool, {
      id: row.id,
      storeId,
      expectedStatus: 'in_progress',
      change: rowAfterCancelExecution(AUTO, { outcome: 'unknown' }),
      audit: { eventType: 'execution', outcome: 'unknown', detail: {} },
    });
    expect(done.status).toBe('unknown');
    expect(await claimCancel(pool, claimFor('2012'))).toEqual({ outcome: 'pending' });
    expect(await claimRefund(pool, refundClaimFor('2012'))).toEqual({ outcome: 'pending', blockingId: row.id });
  });

  it('read error: ORDER_NOT_FOUND -> rejected; STORE_UNAVAILABLE -> failed with no decision', async () => {
    const missing = await claimNew('2013');
    const rejected = await recordCancelStep(pool, {
      id: missing.id,
      storeId,
      expectedStatus: 'in_progress',
      change: rowAfterReadError('NOT_FOUND'),
      audit: { eventType: 'decision', outcome: null, detail: { step: 'read', error: 'NOT_FOUND' } },
    });
    expect(rejected).toEqual({
      id: missing.id,
      status: 'rejected',
      decision: 'REJECT',
      reasonCode: 'ORDER_NOT_FOUND',
    });

    const down = await claimNew('2014');
    const failed = await recordCancelStep(pool, {
      id: down.id,
      storeId,
      expectedStatus: 'in_progress',
      change: rowAfterReadError('UNAVAILABLE'),
      audit: { eventType: 'decision', outcome: null, detail: { step: 'read', error: 'UNAVAILABLE' } },
    });
    expect(failed).toEqual({ id: down.id, status: 'failed', decision: null, reasonCode: 'STORE_UNAVAILABLE' });
    const audit = await auditRows(down.id);
    expect(audit.map((a) => [a.decision, a.reason_code, a.policy_version])).toEqual([
      [null, 'STORE_UNAVAILABLE', null],
    ]);
  });

  it('a finished row cannot be changed: throws, and no audit entry is left behind', async () => {
    const row = await claimNew('2015');
    await decide(row.id, PAID);
    // Even with the right expected status, RLS hides the finished row from UPDATE.
    await expect(
      recordCancelStep(pool, {
        id: row.id,
        storeId,
        expectedStatus: 'rejected',
        change: { ...rowAfterCancelDecision(PAID), reasonCode: 'ALREADY_CANCELLED' },
        audit: DECISION_AUDIT,
      }),
    ).rejects.toThrow('recordCancelStep: expected to update 1 row in status rejected, updated 0');
    expect(await auditRows(row.id)).toHaveLength(1);
  });

  it('a wrong expected status changes nothing', async () => {
    const row = await claimNew('2016');
    await expect(
      recordCancelStep(pool, {
        id: row.id,
        storeId,
        expectedStatus: 'unknown',
        change: rowAfterCancelDecision(PAID),
        audit: DECISION_AUDIT,
      }),
    ).rejects.toThrow('updated 0');
    expect(await statusOf(row.id)).toBe('in_progress');
    expect(await auditRows(row.id)).toEqual([]);
  });

  it("recordCancelStep never changes a refund row, nor another store's row", async () => {
    const refund = await claimRefund(pool, refundClaimFor('2017'));
    if (refund.outcome !== 'claimed') throw new Error('expected claimed');
    await expect(decide(refund.row.id, PAID)).rejects.toThrow('updated 0');
    expect(await statusOf(refund.row.id)).toBe('in_progress');
    expect(await auditRows(refund.row.id)).toEqual([]);

    const otherStore = `${storeId}-b`;
    const elsewhere = await claimCancel(pool, claimFor('2017', undefined, otherStore));
    if (elsewhere.outcome !== 'claimed') throw new Error('expected claimed');
    await expect(decide(elsewhere.row.id, PAID)).rejects.toThrow('updated 0'); // decide() uses this run's storeId
    expect(await statusOf(elsewhere.row.id)).toBe('in_progress');
  });

  it('the refund step (recordStep) on a cancel row throws and is rolled back with its audit entry', async () => {
    const row = await claimNew('2018');
    await expect(
      recordStep(pool, {
        id: row.id,
        expectedStatus: 'in_progress',
        change: rowAfterCancelDecision(PAID),
        audit: DECISION_AUDIT,
      }),
    ).rejects.toThrow('rowFromDb: unexpected value in column action');
    expect(await statusOf(row.id)).toBe('in_progress');
    expect(await auditRows(row.id)).toEqual([]);
  });

  it('row change and audit entry are one transaction: a failing audit insert undoes the row change', async () => {
    const row = await claimNew('2019');
    // outcome longer than 64 characters breaks an audit_log CHECK after the UPDATE has run.
    await expect(
      recordCancelStep(pool, {
        id: row.id,
        storeId,
        expectedStatus: 'in_progress',
        change: rowAfterCancelDecision(PAID),
        audit: { eventType: 'decision', outcome: 'x'.repeat(65), detail: {} },
      }),
    ).rejects.toMatchObject({ code: '23514' });
    expect(await statusOf(row.id)).toBe('in_progress');
    expect(await auditRows(row.id)).toEqual([]);
  });

  it('a forbidden transition is refused by the trigger (23514) and rolled back', async () => {
    const row = await claimNew('2020');
    await expect(
      recordCancelStep(pool, {
        id: row.id,
        storeId,
        expectedStatus: 'in_progress',
        change: { status: 'cancelled', decision: null, reasonCode: 'X', policyVersion: null, storeRefundId: null },
        audit: DECISION_AUDIT,
      }),
    ).rejects.toMatchObject({ code: '23514' });
    expect(await statusOf(row.id)).toBe('in_progress');
    expect(await auditRows(row.id)).toEqual([]);
  });

  it('a succeeded cancel without a decision is refused by the database (executed_means_approved)', async () => {
    const row = await claimNew('2021');
    await expect(
      recordCancelStep(pool, {
        id: row.id,
        storeId,
        expectedStatus: 'in_progress',
        change: { status: 'succeeded', decision: null, reasonCode: 'X', policyVersion: null, storeRefundId: null },
        audit: DECISION_AUDIT,
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'executed_means_approved' });
    expect(await statusOf(row.id)).toBe('in_progress');
  });

  it('replay audit entry: tool cancel_order, caller as actor, current status as outcome', async () => {
    const claim = claimFor('2022');
    await claimCancel(pool, claim);
    const replay = await claimCancel(pool, { ...claim, actor: 'http' });
    if (replay.outcome !== 'replay') throw new Error('expected replay');
    await recordCancelReplay(pool, replay.row, 'http');
    const audit = await auditRows(replay.row.id);
    expect(audit.map((a) => [a.event_type, a.tool, a.outcome, a.actor, a.amount_cents, a.detail])).toEqual([
      ['replay', CANCEL_TOOL, 'in_progress', 'http', null, {}],
    ]);
  });

  it('race: the same key twice at once -> one claimed, one replay of the same row', async () => {
    const claim = claimFor('2023');
    const results = await Promise.all([claimCancel(pool, claim), claimCancel(pool, claim)]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['claimed', 'replay']);
    const ids = results.map((r) => ('row' in r ? r.row.id : null));
    expect(ids[0]).toBe(ids[1]);
  });

  it('race: two keys for one order at once -> one claimed, one pending', async () => {
    const results = await Promise.all([claimCancel(pool, claimFor('2024')), claimCancel(pool, claimFor('2024'))]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['claimed', 'pending']);
  });

  it('race: a cancel and a refund for one order at once -> exactly one is claimed', async () => {
    const [cancel, refund] = await Promise.all([
      claimCancel(pool, claimFor('2025')),
      claimRefund(pool, refundClaimFor('2025')),
    ]);
    expect([cancel.outcome, refund.outcome].sort()).toEqual(['claimed', 'pending']);
  });

  it('the refund listings never see cancel rows, and the cancel listing never sees refund rows', async () => {
    const row = await claimNew('2026');
    await decide(row.id, AUTO);
    await recordCancelStep(pool, {
      id: row.id,
      storeId,
      expectedStatus: 'in_progress',
      change: rowAfterCancelExecution(AUTO, { outcome: 'unknown' }),
      audit: { eventType: 'execution', outcome: 'unknown', detail: {} },
    });
    const refund = await claimRefund(pool, refundClaimFor('2027'));
    if (refund.outcome !== 'claimed') throw new Error('expected claimed');
    const listed = await listReconcileCandidates(pool, { storeId, minAgeSeconds: 0 });
    expect(listed.candidates.map((c) => c.id)).not.toContain(row.id);
    expect(listed.candidates.map((c) => c.id)).toContain(refund.row.id);
    expect((await listPendingRefunds(pool, storeId)).map((p) => p.id)).not.toContain(row.id);
    const cancels = await listCancelReconcileCandidates(pool, { storeId, minAgeSeconds: 0 });
    expect(cancels.candidates.map((c) => c.id)).toContain(row.id);
    expect(cancels.candidates.map((c) => c.id)).not.toContain(refund.row.id);
  });

  async function claimInStore(store: string, orderId: string) {
    const claim = claimFor(orderId, undefined, store);
    const result = await claimCancel(pool, claim);
    if (result.outcome !== 'claimed') {
      throw new Error(`expected claimed, got ${result.outcome}`);
    }
    return { row: result.row, key: claim.idempotencyKey };
  }

  async function decideIn(store: string, id: string) {
    return recordCancelStep(pool, {
      id,
      storeId: store,
      expectedStatus: 'in_progress',
      change: rowAfterCancelDecision(AUTO),
      audit: DECISION_AUDIT,
    });
  }

  async function loseAnswerIn(store: string, id: string) {
    return recordCancelStep(pool, {
      id,
      storeId: store,
      expectedStatus: 'in_progress',
      change: rowAfterCancelExecution(AUTO, { outcome: 'unknown' }),
      audit: { eventType: 'execution', outcome: 'unknown', detail: {} },
    });
  }

  // What the reconcile script does for one cancel candidate once the person typed yes.
  async function applyCancelPlan(store: string, candidate: CancelReconcileCandidate, view: CancelStoreView) {
    const plan = planCancelReconcile(candidate, view, ['pending', 'on_hold', 'processing']);
    if (plan.kind !== 'apply') throw new Error(`expected apply, got ${plan.kind}`);
    return recordCancelStep(pool, {
      id: candidate.id,
      storeId: store,
      expectedStatus: candidate.status,
      change: plan.change,
      audit: { eventType: 'execution', outcome: plan.outcome, detail: plan.detail, actor: RECONCILE_ACTOR },
    });
  }

  it("reconcile: lists only this store's unknown and in_progress cancels; age decides listed or recent", async () => {
    const store = `${storeId}-rec`;
    const lost = await claimInStore(store, '3001');
    await decideIn(store, lost.row.id);
    await loseAnswerIn(store, lost.row.id);
    const decided = await claimInStore(store, '3002');
    await decideIn(store, decided.row.id); // in_progress with AUTO_APPROVE (stopped before the store answer)
    const claimed = await claimInStore(store, '3003'); // in_progress without a decision
    const rejected = await claimInStore(store, '3004');
    await recordCancelStep(pool, {
      id: rejected.row.id,
      storeId: store,
      expectedStatus: 'in_progress',
      change: rowAfterCancelDecision(PAID),
      audit: DECISION_AUDIT,
    });
    await claimInStore(`${store}-other`, '3005');

    expect(await listCancelReconcileCandidates(pool, { storeId: store, minAgeSeconds: 900 })).toEqual({
      candidates: [],
      recent: 3,
    });
    const { candidates, recent } = await listCancelReconcileCandidates(pool, { storeId: store, minAgeSeconds: 0 });
    expect(recent).toBe(0);
    expect(candidates.map((c) => [c.id, c.orderId, c.status, c.decision, c.reasonCode, c.policyVersion])).toEqual([
      [lost.row.id, '3001', 'unknown', 'AUTO_APPROVE', 'UNPAID_ORDER', VERSION],
      [decided.row.id, '3002', 'in_progress', 'AUTO_APPROVE', 'UNPAID_ORDER', VERSION],
      [claimed.row.id, '3003', 'in_progress', null, null, null],
    ]);
    expect(candidates.every((c) => c.updatedAt instanceof Date)).toBe(true);
  });

  it('reconcile: unknown + order cancelled -> succeeded + audit entry; order free; replay succeeded', async () => {
    const store = `${storeId}-found`;
    const lost = await claimInStore(store, '3101');
    await decideIn(store, lost.row.id);
    await loseAnswerIn(store, lost.row.id);
    const [candidate] = (await listCancelReconcileCandidates(pool, { storeId: store, minAgeSeconds: 0 })).candidates;
    if (candidate === undefined) throw new Error('expected a candidate');
    const done = await applyCancelPlan(store, candidate, { outcome: 'order', status: 'cancelled' });
    expect(done).toEqual({
      id: lost.row.id,
      status: 'succeeded',
      decision: 'AUTO_APPROVE',
      reasonCode: 'UNPAID_ORDER',
    });
    const audit = await auditRows(lost.row.id);
    expect(audit).toHaveLength(3);
    expect(audit[2]).toEqual({
      event_type: 'execution',
      tool: 'cancel_order',
      store_id: store,
      order_id: '3101',
      amount_cents: null,
      decision: 'AUTO_APPROVE',
      reason_code: 'UNPAID_ORDER',
      policy_version: VERSION,
      outcome: 'reconciled:found',
      store_refund_id: null,
      actor: 'script:reconcile',
      detail: { step: 'reconcile', from: 'unknown', storeStatus: 'cancelled' },
    });
    const stored = await pool.query('select policy_version, actor from gateway.action_requests where id = $1', [
      lost.row.id,
    ]);
    expect(stored.rows).toEqual([{ policy_version: VERSION, actor: 'stdio' }]); // the claim's actor stays
    const again = await claimCancel(pool, {
      storeId: store,
      orderId: '3101',
      idempotencyKey: lost.key,
      requestHash: cancelRequestHash(store, { orderId: '3101' }),
      actor: 'stdio',
    });
    expect(again).toEqual({ outcome: 'replay', row: done });
    expect((await claimInStore(store, '3101')).row.status).toBe('in_progress'); // the order is free again
    expect((await listCancelReconcileCandidates(pool, { storeId: store, minAgeSeconds: 0 })).candidates).toHaveLength(
      1,
    );
  });

  it('reconcile: not cancelled -> failed NOT_IN_STORE (decision kept) or INTERRUPTED (none); free', async () => {
    const store = `${storeId}-absent`;
    const decided = await claimInStore(store, '3201');
    await decideIn(store, decided.row.id);
    const claimed = await claimInStore(store, '3202');
    const { candidates } = await listCancelReconcileCandidates(pool, { storeId: store, minAgeSeconds: 0 });
    expect(candidates).toHaveLength(2);
    const [first, second] = candidates;
    if (first === undefined || second === undefined) throw new Error('expected two candidates');
    expect(await applyCancelPlan(store, first, { outcome: 'order', status: 'on_hold' })).toEqual({
      id: decided.row.id,
      status: 'failed',
      decision: 'AUTO_APPROVE',
      reasonCode: 'NOT_IN_STORE',
    });
    expect(await applyCancelPlan(store, second, { outcome: 'order', status: 'processing' })).toEqual({
      id: claimed.row.id,
      status: 'failed',
      decision: null,
      reasonCode: 'INTERRUPTED',
    });
    expect((await auditRows(decided.row.id)).at(-1)).toMatchObject({
      event_type: 'execution',
      tool: 'cancel_order',
      outcome: 'reconciled:absent',
      actor: 'script:reconcile',
      reason_code: 'NOT_IN_STORE',
      detail: { step: 'reconcile', from: 'in_progress', storeStatus: 'on_hold' },
    });
    expect(await auditRows(claimed.row.id)).toEqual([
      expect.objectContaining({
        event_type: 'execution',
        tool: 'cancel_order',
        decision: null,
        reason_code: 'INTERRUPTED',
        policy_version: null,
        outcome: 'reconciled:interrupted',
        actor: 'script:reconcile',
        detail: { step: 'reconcile', from: 'in_progress', storeStatus: 'processing' },
      }),
    ]);
    expect(await listCancelReconcileCandidates(pool, { storeId: store, minAgeSeconds: 0 })).toEqual({
      candidates: [],
      recent: 0,
    });
    expect((await claimInStore(store, '3201')).row.status).toBe('in_progress');
    expect((await claimInStore(store, '3202')).row.status).toBe('in_progress');
  });

  it('reconcile: a cancel row that changed after it was listed is not touched again', async () => {
    const store = `${storeId}-changed`;
    const decided = await claimInStore(store, '3301');
    await decideIn(store, decided.row.id);
    const [candidate] = (await listCancelReconcileCandidates(pool, { storeId: store, minAgeSeconds: 0 })).candidates;
    if (candidate === undefined) throw new Error('expected a candidate');
    await applyCancelPlan(store, candidate, { outcome: 'order', status: 'cancelled' });
    await expect(applyCancelPlan(store, candidate, { outcome: 'order', status: 'pending' })).rejects.toThrow(
      'recordCancelStep: expected to update 1 row in status in_progress, updated 0',
    );
    expect(await statusOf(decided.row.id)).toBe('succeeded');
    expect(await auditRows(decided.row.id)).toHaveLength(2);
  });

  it('leaves no connection checked out', () => {
    expect(pool.waitingCount).toBe(0);
    expect(pool.idleCount).toBe(pool.totalCount);
  });
});