// Integration test of the whole request_refund flow: the real database layer against a real, LOCAL
// Postgres (as the app role from .env) and a fake store in memory. Skipped unless GATEWAY_DB_TEST=1.
// Never against Supabase: test rows can never be deleted. Each run uses its own random store_id.
// The race tests prove that the Postgres guards, not the store, stop a double refund.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { planReconcile } from '../src/actions/reconcileRefund.js';
import { runRefund, type RefundFlowDeps } from '../src/actions/refundFlow.js';
import type { RefundAnswer } from '../src/actions/refundAnswer.js';
import type { RefundInput } from '../src/actions/refundInput.js';
import { createPool, resolveDbSettings } from '../src/db/dbSettings.js';
import {
  findRecentDenial,
  listReconcileCandidates,
  RECONCILE_ACTOR,
  recordStep,
  type RequestsDb,
} from '../src/db/refundRequests.js';
import { loadPolicy } from '../src/policy/policyFile.js';
import type { FindRefundResult, OrderSnapshot, RefundResult, StoreAdapter } from '../src/store/adapter.js';
import { StoreError, type StoreErrorKind } from '../src/store/errors.js';
import { formatCents } from '../src/woo/money.js';

const ENABLED = process.env.GATEWAY_DB_TEST === '1';
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
const LOADED = loadPolicy();
const POLICY = LOADED.refund;
const NOW = new Date('2026-11-24T12:00:00Z');

/** A store in memory that behaves like WooCommerce for the flow: refunds change the order. */
class FakeStore implements StoreAdapter {
  readonly platform = 'woocommerce';
  readonly orders = new Map<string, OrderSnapshot>();
  readonly readErrors = new Map<string, StoreErrorKind>();
  readonly answers = new Map<string, RefundResult>(); // a fixed store answer for an order
  readonly lostAnswers = new Set<string>(); // the refund is recorded, but the answer never arrives
  readonly refunds: { orderId: string; requestId: string | undefined; storeRefundId: string; cents: number }[] = [];
  findEnabled = false; // only reconciliation may look refunds up; the flow never does
  refundCalls = 0;
  private nextRefundId = 100;

  constructor(private readonly delayMs = 0) {}

  private async pause(): Promise<void> {
    if (this.delayMs > 0) await new Promise((done) => setTimeout(done, this.delayMs));
  }

  async getOrder(orderId: string): Promise<OrderSnapshot> {
    await this.pause();
    const kind = this.readErrors.get(orderId);
    if (kind !== undefined) throw new StoreError(kind, 'fake store');
    const order = this.orders.get(orderId);
    if (order === undefined) throw new StoreError('NOT_FOUND', 'Resource not found');
    return { ...order };
  }

  async createRefund(request: { orderId: string; amountCents: number; requestId?: string }): Promise<RefundResult> {
    const { orderId, amountCents, requestId } = request;
    this.refundCalls += 1;
    await this.pause();
    const fixed = this.answers.get(orderId);
    if (fixed !== undefined) return fixed;
    // Like WooCommerce: no lock, no policy. It records whatever it is asked to.
    const order = this.orders.get(orderId);
    if (order === undefined) return { outcome: 'rejected', reason: 'ORDER_NOT_FOUND' };
    const refundedCents = order.refundedCents + amountCents;
    const status = refundedCents >= order.totalCents ? 'refunded' : order.status;
    this.orders.set(orderId, { ...order, refundedCents, status });
    this.nextRefundId += 1;
    const storeRefundId = String(this.nextRefundId);
    this.refunds.push({ orderId, requestId, storeRefundId, cents: amountCents });
    if (this.lostAnswers.has(orderId)) return { outcome: 'unknown' };
    return { outcome: 'created', storeRefundId, amountCents };
  }

  async cancelOrder(): Promise<never> {
    throw new Error('cancelOrder must not be called');
  }

  // Like the WooCommerce adapter: matched by our request id only; a missing order is never 'absent'.
  async findRefund({ orderId, requestId }: { orderId: string; requestId: string }): Promise<FindRefundResult> {
    if (!this.findEnabled) throw new Error('findRefund must not be called');
    if (!this.orders.has(orderId)) return { outcome: 'unknown' };
    const matches = this.refunds.filter((r) => r.orderId === orderId && r.requestId === requestId);
    const [match] = matches;
    if (matches.length > 1) return { outcome: 'duplicate', storeRefundIds: matches.map((r) => r.storeRefundId) };
    if (match === undefined) return { outcome: 'absent' };
    return { outcome: 'found', storeRefundId: match.storeRefundId, amountCents: match.cents };
  }
}

function delivered(orderId: string, totalCents: number, deliveredOn: string | null, extra = {}): OrderSnapshot {
  return {
    orderId,
    status: deliveredOn === null ? 'processing' : 'completed',
    paid: true,
    currency: 'USD',
    totalCents,
    refundedCents: 0,
    deliveredOn,
    ...extra,
  };
}

function input(orderId: number, amount: string, key: string): RefundInput {
  return { order_id: orderId, amount, currency: 'USD', idempotency_key: key };
}

function summary(answer: RefundAnswer): string {
  return answer.ok ? `${answer.data.status}/${answer.data.reason_code}` : answer.code;
}

describe.skipIf(!ENABLED)('request_refund flow on a real Postgres (GATEWAY_DB_TEST=1)', () => {
  let pool: Pool;
  const storeId = `iflow-${randomBytes(4).toString('hex')}`;
  let keyCounter = 0;

  function newKey(): string {
    keyCounter += 1;
    return `iflow-key-${keyCounter}`;
  }

  function depsFor(store: FakeStore, db: RequestsDb = pool): RefundFlowDeps {
    return { db, adapter: store, policy: POLICY, approval: LOADED.approval, storeId, now: () => NOW };
  }

  async function rowsFor(orderId: string) {
    const result = await pool.query(
      `select id, status, decision, reason_code, policy_version, store_refund_id, actor
       from gateway.action_requests where store_id = $1 and order_id = $2 order by created_at, id`,
      [storeId, orderId],
    );
    return result.rows;
  }

  async function refusalsFor(requestId: string) {
    const result = await pool.query(
      `select event_type, tool, store_id, order_id, amount_cents, decision, reason_code, policy_version, outcome,
              store_refund_id, actor, detail
       from gateway.audit_log where request_id = $1 and event_type = 'refusal' order by id`,
      [requestId],
    );
    return result.rows;
  }

  async function auditFor(requestId: string) {
    const result = await pool.query(
      `select event_type, decision, reason_code, policy_version, outcome, store_refund_id, actor, detail
       from gateway.audit_log where request_id = $1 order by id`,
      [requestId],
    );
    return result.rows;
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

  // The 7 demo orders as they were on Nov 24 (section 5 of the handoff), each asked for a full refund.
  const REFUNDED = { status: 'refunded', paid: false, refundedCents: 7500 } as const;
  it.each([
    { order: delivered('20', 1800, '2026-11-13'), expected: 'succeeded/WITHIN_AUTO_LIMIT' },
    { order: delivered('21', 12900, null), expected: 'rejected/NOT_DELIVERED' },
    { order: delivered('22', 8900, '2026-11-15'), expected: 'pending_approval/ABOVE_AUTO_LIMIT' },
    { order: delivered('23', 6400, '2026-10-05'), expected: 'rejected/OUTSIDE_RETURN_WINDOW' },
    { order: delivered('24', 7500, '2026-11-10', REFUNDED), expected: 'rejected/ALREADY_REFUNDED' },
    { order: delivered('25', 3500, '2026-11-17'), expected: 'pending_approval/ABOVE_AUTO_LIMIT' },
    { order: delivered('26', 2200, null), expected: 'rejected/NOT_DELIVERED' },
  ])('demo order #$order.orderId -> $expected', async ({ order, expected }) => {
    const store = new FakeStore();
    store.orders.set(order.orderId, order);
    const amount = formatCents(order.totalCents);
    const answer = await runRefund(depsFor(store), input(Number(order.orderId), amount, newKey()), 'stdio');
    expect(summary(answer)).toBe(expected);
    expect(store.refundCalls).toBe(expected.startsWith('succeeded') ? 1 : 0);
    const rows = await rowsFor(order.orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: expected.split('/')[0], policy_version: POLICY.policyVersion });
    // Only a request that waits for a person has an expiry: 24 hours on the database clock.
    const expiry = await pool.query(
      'select extract(epoch from expires_at - now())::float8 as left from gateway.action_requests where id = $1',
      [rows[0].id],
    );
    const left: number | null = expiry.rows[0].left;
    if (expected.startsWith('pending_approval')) {
      expect(left).toBeGreaterThan(1440 * 60 - 60);
      expect(left).toBeLessThanOrEqual(1440 * 60);
    } else {
      expect(left).toBeNull();
    }
  });

  it('an automatic refund leaves a decision and an execution entry with what the store recorded', async () => {
    const store = new FakeStore();
    store.orders.set('120', delivered('120', 1800, '2026-11-13'));
    const answer = await runRefund(depsFor(store), input(120, '18.00', newKey()), 'stdio');
    expect(answer).toMatchObject({ ok: true, data: { status: 'succeeded', store_refund_id: '101' } });
    const [row] = await rowsFor('120');
    expect(row).toMatchObject({ status: 'succeeded', store_refund_id: '101', actor: 'stdio' });
    expect(await auditFor(row.id)).toEqual([
      {
        event_type: 'decision',
        decision: 'AUTO_APPROVE',
        reason_code: 'WITHIN_AUTO_LIMIT',
        policy_version: POLICY.policyVersion,
        outcome: null,
        store_refund_id: null,
        actor: 'stdio',
        detail: {
          today: '2026-11-24',
          order: {
            orderId: '120',
            status: 'completed',
            paid: true,
            currency: 'USD',
            totalCents: 1800,
            refundedCents: 0,
            deliveredOn: '2026-11-13',
          },
        },
      },
      {
        event_type: 'execution',
        decision: 'AUTO_APPROVE',
        reason_code: 'WITHIN_AUTO_LIMIT',
        policy_version: POLICY.policyVersion,
        outcome: 'created',
        store_refund_id: '101',
        actor: 'stdio',
        detail: { storeAmountCents: 1800 },
      },
    ]);
  });

  it('same key + same values: the stored answer again, a replay entry, no second refund', async () => {
    const store = new FakeStore();
    store.orders.set('121', delivered('121', 1800, '2026-11-13'));
    const key = newKey();
    const first = await runRefund(depsFor(store), input(121, '18.00', key), 'stdio');
    const again = await runRefund(depsFor(store), input(121, '18', key), 'http');
    expect(store.refundCalls).toBe(1);
    if (!first.ok || !again.ok) throw new Error('expected two ok answers');
    expect(again.data).toEqual({ ...first.data, replayed: true });
    const audit = await auditFor(first.data.request_id);
    expect(audit.map((entry) => `${entry.event_type}:${entry.outcome}:${entry.actor}`)).toEqual([
      'decision:null:stdio',
      'execution:created:stdio',
      'replay:succeeded:http',
    ]);
  });

  it('same key + other values: IDEMPOTENCY_KEY_REUSED and nothing new is saved', async () => {
    const store = new FakeStore();
    store.orders.set('122', delivered('122', 8900, '2026-11-15'));
    const key = newKey();
    await runRefund(depsFor(store), input(122, '89.00', key), 'stdio');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const reused = await runRefund(depsFor(store), input(125, '10.00', key), 'http');
      expect(summary(reused)).toBe('IDEMPOTENCY_KEY_REUSED');
    } finally {
      stderr.mockRestore();
    }
    const rows = await rowsFor('122');
    expect(rows).toHaveLength(1);
    expect(await rowsFor('125')).toEqual([]);
    // The refusal is written on the row that holds the key, as the app role (RLS + the 002 audit rules).
    expect(await refusalsFor(rows[0].id)).toEqual([
      {
        event_type: 'refusal',
        tool: 'request_refund',
        store_id: storeId,
        order_id: '122',
        amount_cents: null,
        decision: null,
        reason_code: null,
        policy_version: null,
        outcome: 'IDEMPOTENCY_KEY_REUSED',
        store_refund_id: null,
        actor: 'http',
        detail: { requestedOrderId: '125' },
      },
    ]);
  });

  it('a request waiting for approval locks the order: a new key gets REFUND_PENDING', async () => {
    const store = new FakeStore();
    store.orders.set('123', delivered('123', 8900, '2026-11-15'));
    const first = await runRefund(depsFor(store), input(123, '89.00', newKey()), 'stdio');
    const second = await runRefund(depsFor(store), input(123, '10.00', newKey()), 'stdio');
    expect([summary(first), summary(second)]).toEqual(['pending_approval/ABOVE_AUTO_LIMIT', 'REFUND_PENDING']);
    const rows = await rowsFor('123');
    expect(rows).toHaveLength(1);
    expect(await auditFor(rows[0].id)).toMatchObject([
      { event_type: 'decision', decision: 'NEEDS_APPROVAL' },
      {
        event_type: 'refusal',
        decision: null,
        reason_code: null,
        policy_version: null,
        outcome: 'REFUND_PENDING',
        actor: 'stdio',
        detail: { requestedOrderId: '123' },
      },
    ]);
    expect((await refusalsFor(rows[0].id))[0]).toMatchObject({ amount_cents: null, store_refund_id: null });
  });

  it('a missing order is rejected and leaves the order free', async () => {
    const store = new FakeStore();
    const answer = await runRefund(depsFor(store), input(124, '18.00', newKey()), 'stdio');
    expect(summary(answer)).toBe('rejected/ORDER_NOT_FOUND');
    const [row] = await rowsFor('124');
    expect(await auditFor(row.id)).toMatchObject([
      { event_type: 'decision', detail: { step: 'read', error: 'NOT_FOUND' } },
    ]);
    store.orders.set('124', delivered('124', 1800, '2026-11-13'));
    expect(summary(await runRefund(depsFor(store), input(124, '18.00', newKey()), 'stdio'))).toBe(
      'succeeded/WITHIN_AUTO_LIMIT',
    );
  });

  it('a store that does not answer the read: STORE_UNAVAILABLE, row failed, order free again', async () => {
    const store = new FakeStore();
    store.orders.set('125', delivered('125', 1800, '2026-11-13'));
    store.readErrors.set('125', 'UNAVAILABLE');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const answer = await runRefund(depsFor(store), input(125, '18.00', newKey()), 'stdio');
      expect(summary(answer)).toBe('STORE_UNAVAILABLE');
    } finally {
      stderr.mockRestore();
    }
    expect(await rowsFor('125')).toMatchObject([
      { status: 'failed', decision: null, reason_code: 'STORE_UNAVAILABLE' },
    ]);
    store.readErrors.delete('125');
    expect(summary(await runRefund(depsFor(store), input(125, '18.00', newKey()), 'stdio'))).toBe(
      'succeeded/WITHIN_AUTO_LIMIT',
    );
  });

  it('a store refusal: failed with the store code, the order is free again', async () => {
    const store = new FakeStore();
    store.orders.set('126', delivered('126', 1800, '2026-11-13'));
    store.answers.set('126', { outcome: 'rejected', reason: 'STORE_REFUSED' });
    const answer = await runRefund(depsFor(store), input(126, '18.00', newKey()), 'stdio');
    expect(summary(answer)).toBe('failed/STORE_REFUSED');
    const [row] = await rowsFor('126');
    expect((await auditFor(row.id)).map((entry) => entry.outcome)).toEqual([null, 'rejected:STORE_REFUSED']);
    store.answers.delete('126');
    expect(summary(await runRefund(depsFor(store), input(126, '18.00', newKey()), 'stdio'))).toBe(
      'succeeded/WITHIN_AUTO_LIMIT',
    );
  });

  it('an unconfirmed refund stays unknown and keeps the order locked', async () => {
    const store = new FakeStore();
    store.orders.set('127', delivered('127', 1800, '2026-11-13'));
    store.answers.set('127', { outcome: 'unknown' });
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const answer = await runRefund(depsFor(store), input(127, '18.00', newKey()), 'stdio');
      expect(summary(answer)).toBe('unknown/WITHIN_AUTO_LIMIT');
    } finally {
      stderr.mockRestore();
    }
    expect(summary(await runRefund(depsFor(store), input(127, '18.00', newKey()), 'stdio'))).toBe('REFUND_PENDING');
    expect(store.refundCalls).toBe(1);
  });

  it('the database fails after the store refunded: row stays in_progress, order stays locked', async () => {
    const store = new FakeStore();
    store.orders.set('128', delivered('128', 1800, '2026-11-13'));
    let connects = 0;
    const failingDb: RequestsDb = {
      query: pool.query.bind(pool) as RequestsDb['query'],
      connect: (async () => {
        connects += 1;
        if (connects === 2) throw new Error('database went away');
        return pool.connect();
      }) as RequestsDb['connect'],
    };
    const key = newKey();
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(runRefund(depsFor(store, failingDb), input(128, '18.00', key), 'stdio')).rejects.toThrow(
        'database went away',
      );
      expect(stderr.mock.calls.map(String).join('\n')).toContain('CRITICAL');
    } finally {
      stderr.mockRestore();
    }
    expect(store.refundCalls).toBe(1);
    expect(await rowsFor('128')).toMatchObject([{ status: 'in_progress', decision: 'AUTO_APPROVE' }]);
    // Same key: replay of the interrupted request. New key: locked. Never a second refund.
    expect(summary(await runRefund(depsFor(store), input(128, '18.00', key), 'stdio'))).toBe(
      'in_progress/WITHIN_AUTO_LIMIT',
    );
    expect(summary(await runRefund(depsFor(store), input(128, '18.00', newKey()), 'stdio'))).toBe('REFUND_PENDING');
    expect(store.refundCalls).toBe(1);
  });

  it('race: 10 requests with different keys for one order at once -> exactly one refund', async () => {
    const store = new FakeStore(30); // slow store: widens the window for a double refund
    store.orders.set('130', delivered('130', 1800, '2026-11-13'));
    const answers = await Promise.all(
      Array.from({ length: 10 }, () => runRefund(depsFor(store), input(130, '18.00', newKey()), 'stdio')),
    );
    const results = answers.map(summary);
    expect(store.refundCalls).toBe(1);
    expect(results.filter((result) => result === 'succeeded/WITHIN_AUTO_LIMIT')).toHaveLength(1);
    // Everything else was stopped by the open-request lock or, after it, by the policy.
    expect(results.every((result) => ['succeeded/WITHIN_AUTO_LIMIT', 'REFUND_PENDING',
      'rejected/ALREADY_REFUNDED'].includes(result))).toBe(true);
    const rows = await rowsFor('130');
    expect(rows.filter((row) => row.status === 'succeeded')).toHaveLength(1);
    expect(rows).toHaveLength(results.filter((result) => result !== 'REFUND_PENDING').length);
  });

  it('control: the same fake store without the gateway refunds 10 times (no lock, like WooCommerce)', async () => {
    const store = new FakeStore(30);
    store.orders.set('132', delivered('132', 1800, '2026-11-13'));
    await Promise.all(
      Array.from({ length: 10 }, async () => {
        const order = await store.getOrder('132');
        if (order.refundedCents === 0) await store.createRefund({ orderId: '132', amountCents: 1800 });
      }),
    );
    expect(store.refundCalls).toBe(10);
  });

  it('race: the same request 10 times at once -> one claim, one refund, nine replays', async () => {
    const store = new FakeStore(30);
    store.orders.set('131', delivered('131', 1800, '2026-11-13'));
    const key = newKey();
    const answers = await Promise.all(
      Array.from({ length: 10 }, () => runRefund(depsFor(store), input(131, '18.00', key), 'stdio')),
    );
    expect(store.refundCalls).toBe(1);
    const firstCalls = answers.filter((answer) => answer.ok && !answer.data.replayed);
    expect(firstCalls.map(summary)).toEqual(['succeeded/WITHIN_AUTO_LIMIT']);
    const ids = new Set(answers.map((answer) => (answer.ok ? answer.data.request_id : answer.code)));
    expect(ids.size).toBe(1);
    const [row] = await rowsFor('131');
    const audit = await auditFor(row.id);
    expect(audit.filter((entry) => entry.event_type === 'replay')).toHaveLength(9);
  });

  // ---- reconciliation after a lost answer (what npm run requests:reconcile does, with the age check off) ----

  async function reconcileOrders(store: FakeStore, orderIds: string[]) {
    store.findEnabled = true;
    try {
      const { candidates } = await listReconcileCandidates(pool, { storeId, minAgeSeconds: 0 });
      const results: string[] = [];
      for (const candidate of candidates.filter((c) => orderIds.includes(c.orderId))) {
        const found = await store.findRefund({ orderId: candidate.orderId, requestId: candidate.id });
        const plan = planReconcile(candidate, found);
        results.push(`${candidate.orderId}:${plan.kind}`);
        if (plan.kind === 'apply') {
          await recordStep(pool, {
            id: candidate.id,
            expectedStatus: candidate.status,
            change: plan.change,
            audit: { eventType: 'execution', outcome: plan.outcome, detail: plan.detail, actor: RECONCILE_ACTOR },
          });
        }
      }
      return results;
    } finally {
      store.findEnabled = false;
    }
  }

  async function quietly<T>(work: () => Promise<T>): Promise<T> {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      return await work();
    } finally {
      stderr.mockRestore();
    }
  }

  it('lost answer after the store refunded: unknown -> reconcile -> succeeded, exactly one refund', async () => {
    const store = new FakeStore();
    store.orders.set('140', delivered('140', 1800, '2026-11-13'));
    store.lostAnswers.add('140');
    const key = newKey();
    const first = await quietly(() => runRefund(depsFor(store), input(140, '18.00', key), 'stdio'));
    expect(summary(first)).toBe('unknown/WITHIN_AUTO_LIMIT');
    expect(store.refunds).toHaveLength(1); // the store did refund; only the answer was lost
    expect(summary(await runRefund(depsFor(store), input(140, '18.00', newKey()), 'stdio'))).toBe('REFUND_PENDING');

    expect(await reconcileOrders(store, ['140'])).toEqual(['140:apply']);
    const [row] = await rowsFor('140');
    expect(row).toMatchObject({ status: 'succeeded', decision: 'AUTO_APPROVE', store_refund_id: '101' });
    expect((await auditFor(row.id)).at(-1)).toMatchObject({
      event_type: 'execution',
      outcome: 'reconciled:found',
      store_refund_id: '101',
      actor: 'script:reconcile',
    });
    // Same key: the stored answer, now succeeded. New key: the order is free, the live re-fetch sees the refund.
    const replay = await runRefund(depsFor(store), input(140, '18.00', key), 'stdio');
    expect(replay).toMatchObject({ ok: true, data: { status: 'succeeded', store_refund_id: '101', replayed: true } });
    expect(summary(await runRefund(depsFor(store), input(140, '18.00', newKey()), 'stdio'))).toBe(
      'rejected/ALREADY_REFUNDED',
    );
    expect(store.refunds).toHaveLength(1);
    expect(store.refundCalls).toBe(1);
  });

  it('database failure after the store refunded: in_progress -> reconcile -> succeeded, one refund', async () => {
    const store = new FakeStore();
    store.orders.set('141', delivered('141', 1800, '2026-11-13'));
    let connects = 0;
    const failingDb: RequestsDb = {
      query: pool.query.bind(pool) as RequestsDb['query'],
      connect: (async () => {
        connects += 1;
        if (connects === 2) throw new Error('database went away');
        return pool.connect();
      }) as RequestsDb['connect'],
    };
    await quietly(() =>
      expect(runRefund(depsFor(store, failingDb), input(141, '18.00', newKey()), 'stdio')).rejects.toThrow(
        'database went away',
      ),
    );
    expect(await rowsFor('141')).toMatchObject([{ status: 'in_progress', decision: 'AUTO_APPROVE' }]);
    expect(await reconcileOrders(store, ['141'])).toEqual(['141:apply']);
    expect(await rowsFor('141')).toMatchObject([{ status: 'succeeded', store_refund_id: '101' }]);
    expect(store.refunds).toHaveLength(1);
  });

  it('lost answer before anything was recorded: absent -> failed; a new request refunds once', async () => {
    const store = new FakeStore();
    store.orders.set('142', delivered('142', 1800, '2026-11-13'));
    store.answers.set('142', { outcome: 'unknown' }); // nothing recorded in the store
    const first = await quietly(() => runRefund(depsFor(store), input(142, '18.00', newKey()), 'stdio'));
    expect(summary(first)).toBe('unknown/WITHIN_AUTO_LIMIT');
    expect(await reconcileOrders(store, ['142'])).toEqual(['142:apply']);
    expect(await rowsFor('142')).toMatchObject([{ status: 'failed', reason_code: 'NOT_IN_STORE' }]);
    store.answers.delete('142');
    expect(summary(await runRefund(depsFor(store), input(142, '18.00', newKey()), 'stdio'))).toBe(
      'succeeded/WITHIN_AUTO_LIMIT',
    );
    expect(store.refunds).toHaveLength(1);
  });

  it('two refunds carry one request id: reconcile changes nothing and the order stays locked', async () => {
    const store = new FakeStore();
    store.orders.set('143', delivered('143', 1800, '2026-11-13'));
    store.lostAnswers.add('143');
    await quietly(() => runRefund(depsFor(store), input(143, '18.00', newKey()), 'stdio'));
    const [recorded] = store.refunds;
    if (recorded === undefined) throw new Error('expected a refund');
    store.refunds.push({ ...recorded, storeRefundId: '999' }); // e.g. a plugin that copied the refund
    expect(await reconcileOrders(store, ['143'])).toEqual(['143:alert']);
    expect(await rowsFor('143')).toMatchObject([{ status: 'unknown' }]);
    expect(summary(await runRefund(depsFor(store), input(143, '18.00', newKey()), 'stdio'))).toBe('REFUND_PENDING');
  });

  it('leaves no connection checked out', async () => {
    expect(pool.totalCount).toBe(pool.idleCount);
    expect(pool.waitingCount).toBe(0);
  });
});

// A3: a person's denial blocks every new refund request for the order (any amount) for the cooldown.
// Only gateway_approver can deny (trigger), so this block also connects as that role: DB_APPROVER_USER and
// DB_APPROVER_PASSWORD in .env. Sandbox only, like every GATEWAY_DB_TEST run.
describe.skipIf(!ENABLED)('PREVIOUSLY_DENIED with a real gateway_approver (GATEWAY_DB_TEST=1)', () => {
  let app: Pool;
  let approver: Pool;
  const storeId = `ideny-${randomBytes(4).toString('hex')}`;
  let keyCounter = 0;
  const APPROVER = 'U0ITEST01';

  function newKey(): string {
    keyCounter += 1;
    return `ideny-key-${keyCounter}`;
  }

  function deps(store: FakeStore, onStore = storeId): RefundFlowDeps {
    return { db: app, adapter: store, policy: POLICY, approval: LOADED.approval, storeId: onStore, now: () => NOW };
  }

  /** What the approval process will do on Deny (part B), reduced to the row change. */
  async function denyAsPerson(requestId: string): Promise<void> {
    const result = await approver.query(
      `update gateway.action_requests set status = 'denied', approver = $2
       where id = $1 and status = 'pending_approval' and expires_at > now()`,
      [requestId, APPROVER],
    );
    if (result.rowCount !== 1) throw new Error(`denyAsPerson: updated ${result.rowCount} rows`);
  }

  /** A $89 request for the order (above the automatic limit) that a person then denies. */
  async function deniedRequest(store: FakeStore, orderId: string, onStore = storeId): Promise<string> {
    store.orders.set(orderId, delivered(orderId, 8900, '2026-11-15'));
    const answer = await runRefund(deps(store, onStore), input(Number(orderId), '89.00', newKey()), 'stdio');
    if (!answer.ok || answer.data.status !== 'pending_approval') throw new Error('expected pending_approval');
    await denyAsPerson(answer.data.request_id);
    return answer.data.request_id;
  }

  beforeAll(() => {
    const env = parseEnv(readFileSync(resolve(import.meta.dirname, '../.env'), 'utf8'));
    const forApp = resolveDbSettings(env);
    const forApprover = resolveDbSettings({
      ...env,
      DB_USER: env.DB_APPROVER_USER ?? '',
      DB_PASSWORD: env.DB_APPROVER_PASSWORD ?? '',
    });
    if (!forApp.ok || forApp.settings === null || !forApprover.ok || forApprover.settings === null) {
      throw new Error('GATEWAY_DB_TEST=1 needs DB_* and DB_APPROVER_USER / DB_APPROVER_PASSWORD in .env');
    }
    if (!LOCAL_HOSTS.includes(forApp.settings.host) || !LOCAL_HOSTS.includes(forApprover.settings.host)) {
      throw new Error('GATEWAY_DB_TEST refuses to run against a database that is not on this machine');
    }
    app = createPool(forApp.settings);
    approver = createPool(forApprover.settings);
  });

  afterAll(async () => {
    await app?.end();
    await approver?.end();
  });

  it('the two connections are the app role and the approval role', async () => {
    expect((await app.query('select current_user')).rows[0].current_user).toBe('gateway_app');
    expect((await approver.query('select current_user')).rows[0].current_user).toBe('gateway_approver');
  });

  it('after a denial, a new request for the order is rejected for ANY amount, before the store is read', async () => {
    const store = new FakeStore();
    const deniedId = await deniedRequest(store, '701');
    const reads = vi.spyOn(store, 'getOrder');
    const answer = await runRefund(deps(store), input(701, '1.00', newKey()), 'stdio');
    expect(answer).toMatchObject({
      ok: true,
      data: { status: 'rejected', decision: 'REJECT', reason_code: 'PREVIOUSLY_DENIED', amount: '1.00' },
    });
    expect(reads).not.toHaveBeenCalled();
    expect(store.refundCalls).toBe(0);
    if (!answer.ok) throw new Error('expected ok');
    const row = await app.query(
      'select status, policy_version, expires_at from gateway.action_requests where id = $1',
      [answer.data.request_id],
    );
    expect(row.rows).toEqual([{ status: 'rejected', policy_version: LOADED.approval.policyVersion, expires_at: null }]);
    const audit = await app.query(
      'select event_type, outcome, actor, detail from gateway.audit_log where request_id = $1 order by id',
      [answer.data.request_id],
    );
    expect(audit.rows).toEqual([
      { event_type: 'decision', outcome: null, actor: 'stdio', detail: { step: 'denied-check', deniedRequestId: deniedId } },
    ]);
  });

  it('the denied request itself replays as denied (status read back from the database)', async () => {
    const store = new FakeStore();
    store.orders.set('702', delivered('702', 8900, '2026-11-15'));
    const key = newKey();
    const first = await runRefund(deps(store), input(702, '89.00', key), 'stdio');
    if (!first.ok) throw new Error('expected ok');
    await denyAsPerson(first.data.request_id);
    const again = await runRefund(deps(store), input(702, '89.00', key), 'stdio');
    expect(again).toMatchObject({
      ok: true,
      data: {
        request_id: first.data.request_id,
        status: 'denied',
        decision: 'NEEDS_APPROVAL',
        replayed: true,
        next_step: 'A person denied this refund. Do not retry.',
      },
    });
  });

  it('only this order of this store: another order, and the same order id in another store, go on as usual', async () => {
    const store = new FakeStore();
    await deniedRequest(store, '703');
    store.orders.set('704', delivered('704', 1800, '2026-11-13'));
    const otherOrder = await runRefund(deps(store), input(704, '18.00', newKey()), 'stdio');
    expect(summary(otherOrder)).toBe('succeeded/WITHIN_AUTO_LIMIT');
    const otherStore = await runRefund(deps(store, `${storeId}-b`), input(703, '18.00', newKey()), 'stdio');
    expect(summary(otherStore)).toBe('succeeded/WITHIN_AUTO_LIMIT');
  });

  it('the cooldown ends: a denial older than the window no longer counts (database clock)', async () => {
    const store = new FakeStore();
    const deniedId = await deniedRequest(store, '705');
    const ask = { storeId, orderId: '705' };
    expect(await findRecentDenial(app, { ...ask, withinSeconds: 7 * 86_400 })).toEqual({ id: deniedId });
    await new Promise((done) => setTimeout(done, 1500));
    expect(await findRecentDenial(app, { ...ask, withinSeconds: 1 })).toBeNull();
    expect(await findRecentDenial(app, { ...ask, withinSeconds: 60 })).toEqual({ id: deniedId });
  });

  it('leaves no connection checked out', async () => {
    expect(app.totalCount).toBe(app.idleCount);
    expect(approver.totalCount).toBe(approver.idleCount);
  });
});