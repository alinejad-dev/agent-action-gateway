// Integration test of the whole cancel_order flow: the real database layer against a real, LOCAL
// Postgres (as the app role from .env) and a fake store in memory. Skipped unless GATEWAY_DB_TEST=1.
// Never against Supabase: test rows can never be deleted. Each run uses its own random store_id.
// The race tests prove that the Postgres guards, not the store, stop a double cancel: WooCommerce has
// no lock on cancel either (measured on a test install: 10 parallel cancels restocked one order up to 3 times).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CancelAnswer } from '../src/actions/cancelAnswer.js';
import { runCancel, type CancelFlowDeps } from '../src/actions/cancelFlow.js';
import { planCancelReconcile, readCancelStoreView } from '../src/actions/reconcileCancel.js';
import type { RefundAnswer } from '../src/actions/refundAnswer.js';
import { runRefund } from '../src/actions/refundFlow.js';
import { createPool, resolveDbSettings } from '../src/db/dbSettings.js';
import { listCancelReconcileCandidates, recordCancelStep } from '../src/db/cancelRequests.js';
import { RECONCILE_ACTOR, type RequestsDb } from '../src/db/refundRequests.js';
import { loadPolicy } from '../src/policy/policyFile.js';
import type { CancelResult, OrderSnapshot, RefundResult, StoreAdapter } from '../src/store/adapter.js';
import { StoreError, type StoreErrorKind } from '../src/store/errors.js';

const ENABLED = process.env.GATEWAY_DB_TEST === '1';
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
const POLICIES = loadPolicy();
const NOW = new Date('2026-12-06T12:00:00Z');

/** A store in memory that behaves like WooCommerce for a cancel: any status, no lock, a restock every time. */
class FakeStore implements StoreAdapter {
  readonly platform = 'woocommerce';
  readonly orders = new Map<string, OrderSnapshot>();
  readonly readErrors = new Map<string, StoreErrorKind>();
  readonly answers = new Map<string, CancelResult>(); // a fixed store answer for an order
  readonly lostAnswers = new Set<string>(); // the order is cancelled, but the answer never arrives
  readonly requestIds = new Map<string, string>(); // gateway_request_id meta: the last writer wins
  readonly restocks = new Map<string, number>();
  cancelCalls = 0;
  refundCalls = 0;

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

  async cancelOrder({ orderId, requestId }: { orderId: string; requestId: string }): Promise<CancelResult> {
    this.cancelCalls += 1;
    await this.pause();
    const fixed = this.answers.get(orderId);
    if (fixed !== undefined) return fixed;
    const order = this.orders.get(orderId);
    if (order === undefined) return { outcome: 'rejected', reason: 'ORDER_NOT_FOUND' };
    // Like WooCommerce: no lock, no policy. It cancels from any status and puts the items back each time.
    this.restocks.set(orderId, (this.restocks.get(orderId) ?? 0) + 1);
    this.orders.set(orderId, { ...order, status: 'cancelled' });
    this.requestIds.set(orderId, requestId);
    if (this.lostAnswers.has(orderId)) return { outcome: 'unknown' };
    return { outcome: 'cancelled' };
  }

  async createRefund(): Promise<RefundResult> {
    this.refundCalls += 1;
    await this.pause();
    return { outcome: 'rejected', reason: 'STORE_REFUSED' };
  }

  async findRefund(): Promise<never> {
    throw new Error('findRefund must not be called');
  }
}

/** An order as the adapter reads it. Unpaid on-hold by default: the kind the gateway cancels by itself. */
function snapshot(orderId: string, extra: Partial<OrderSnapshot> = {}): OrderSnapshot {
  return {
    orderId,
    status: 'on_hold',
    paid: false,
    currency: 'USD',
    totalCents: 2200,
    refundedCents: 0,
    deliveredOn: null,
    ...extra,
  };
}

function summary(answer: CancelAnswer | RefundAnswer): string {
  return answer.ok ? `${answer.data.status}/${answer.data.reason_code}` : answer.code;
}

describe.skipIf(!ENABLED)('cancel_order flow on a real Postgres (GATEWAY_DB_TEST=1)', () => {
  let pool: Pool;
  const storeId = `icflow-${randomBytes(4).toString('hex')}`;
  let keyCounter = 0;

  function newKey(): string {
    keyCounter += 1;
    return `icflow-key-${keyCounter}`;
  }

  function depsFor(store: FakeStore, db: RequestsDb = pool): CancelFlowDeps {
    return { db, adapter: store, policy: POLICIES.cancel, storeId };
  }

  function cancel(store: FakeStore, orderId: string, key = newKey(), db: RequestsDb = pool) {
    return runCancel(depsFor(store, db), { order_id: Number(orderId), idempotency_key: key }, 'stdio');
  }

  async function rowsFor(orderId: string) {
    const result = await pool.query(
      `select id, action, status, decision, reason_code, policy_version, amount_cents, store_refund_id, actor
       from gateway.action_requests where store_id = $1 and order_id = $2 order by created_at, id`,
      [storeId, orderId],
    );
    return result.rows;
  }

  async function auditFor(requestId: string) {
    const result = await pool.query(
      `select event_type, tool, decision, reason_code, policy_version, outcome, amount_cents, actor, detail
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

  // The 7 demo orders as they were after the Dec 6 reset: none of them may be cancelled by the gateway.
  it.each([
    { order: snapshot('20', { status: 'completed', paid: true }), expected: 'rejected/STATUS_NOT_ALLOWED' },
    { order: snapshot('21', { status: 'processing', paid: true }), expected: 'rejected/PAID_ORDER' },
    { order: snapshot('22', { status: 'completed', paid: true }), expected: 'rejected/STATUS_NOT_ALLOWED' },
    { order: snapshot('23', { status: 'completed', paid: true }), expected: 'rejected/STATUS_NOT_ALLOWED' },
    {
      order: snapshot('24', { status: 'refunded', paid: false, refundedCents: 7500, totalCents: 7500 }),
      expected: 'rejected/STATUS_NOT_ALLOWED',
    },
    { order: snapshot('25', { status: 'completed', paid: true }), expected: 'rejected/STATUS_NOT_ALLOWED' },
    { order: snapshot('26', { status: 'processing', paid: true }), expected: 'rejected/PAID_ORDER' },
  ])('demo order #$order.orderId -> $expected, nothing sent to the store', async ({ order, expected }) => {
    const store = new FakeStore();
    store.orders.set(order.orderId, order);
    expect(summary(await cancel(store, order.orderId))).toBe(expected);
    expect(store.cancelCalls).toBe(0);
    const rows = await rowsFor(order.orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'cancel', status: 'rejected', amount_cents: null });
  });

  it('an unpaid order is cancelled: decision + execution audit, our request id on the order', async () => {
    const store = new FakeStore();
    store.orders.set('300', snapshot('300'));
    const answer = await cancel(store, '300');
    expect(answer).toMatchObject({ ok: true, data: { status: 'succeeded', reason_code: 'UNPAID_ORDER' } });
    expect(store.orders.get('300')?.status).toBe('cancelled');
    const [row] = await rowsFor('300');
    expect(row).toMatchObject({
      action: 'cancel',
      status: 'succeeded',
      decision: 'AUTO_APPROVE',
      policy_version: POLICIES.cancel.policyVersion,
      amount_cents: null,
      store_refund_id: null,
      actor: 'stdio',
    });
    expect(store.requestIds.get('300')).toBe(row.id);
    expect(await auditFor(row.id)).toEqual([
      {
        event_type: 'decision',
        tool: 'cancel_order',
        decision: 'AUTO_APPROVE',
        reason_code: 'UNPAID_ORDER',
        policy_version: POLICIES.cancel.policyVersion,
        outcome: null,
        amount_cents: null,
        actor: 'stdio',
        detail: {
          order: {
            orderId: '300',
            status: 'on_hold',
            paid: false,
            currency: 'USD',
            totalCents: 2200,
            refundedCents: 0,
            deliveredOn: null,
          },
        },
      },
      {
        event_type: 'execution',
        tool: 'cancel_order',
        decision: 'AUTO_APPROVE',
        reason_code: 'UNPAID_ORDER',
        policy_version: POLICIES.cancel.policyVersion,
        outcome: 'cancelled',
        amount_cents: null,
        actor: 'stdio',
        detail: {},
      },
    ]);
  });

  it('a pending (unpaid) order is cancelled too', async () => {
    const store = new FakeStore();
    store.orders.set('301', snapshot('301', { status: 'pending' }));
    expect(summary(await cancel(store, '301'))).toBe('succeeded/UNPAID_ORDER');
  });

  it('same key again replays succeeded; a new key is rejected ALREADY_CANCELLED (live re-fetch)', async () => {
    const store = new FakeStore();
    store.orders.set('302', snapshot('302'));
    const key = newKey();
    const first = await cancel(store, '302', key);
    const again = await cancel(store, '302', key);
    expect(again).toEqual({ ok: true, data: { ...(first.ok ? first.data : {}), replayed: true } });
    expect(summary(await cancel(store, '302'))).toBe('rejected/ALREADY_CANCELLED');
    expect(store.cancelCalls).toBe(1);
    expect(store.restocks.get('302')).toBe(1);
  });

  it('read errors: a missing order is rejected; an unreachable store fails with STORE_UNAVAILABLE', async () => {
    const store = new FakeStore();
    expect(summary(await cancel(store, '303'))).toBe('rejected/ORDER_NOT_FOUND');
    store.readErrors.set('304', 'UNAVAILABLE');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(summary(await cancel(store, '304'))).toBe('STORE_UNAVAILABLE');
    } finally {
      stderr.mockRestore();
    }
    expect((await rowsFor('304'))[0]).toMatchObject({
      status: 'failed',
      decision: null,
      reason_code: 'STORE_UNAVAILABLE',
    });
    expect(store.cancelCalls).toBe(0);
  });

  it('a store refusal is failed with the store code; the order is free for a new request', async () => {
    const store = new FakeStore();
    store.orders.set('305', snapshot('305'));
    store.answers.set('305', { outcome: 'rejected', reason: 'AUTH' });
    expect(summary(await cancel(store, '305'))).toBe('failed/AUTH');
    store.answers.delete('305');
    expect(summary(await cancel(store, '305'))).toBe('succeeded/UNPAID_ORDER');
  });

  it('a lost store answer: unknown, never retried, the order stays locked for cancels and refunds', async () => {
    const store = new FakeStore();
    store.orders.set('306', snapshot('306'));
    store.lostAnswers.add('306');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(summary(await cancel(store, '306'))).toBe('unknown/UNPAID_ORDER');
    } finally {
      stderr.mockRestore();
    }
    expect(store.orders.get('306')?.status).toBe('cancelled'); // it did happen in the store
    expect(summary(await cancel(store, '306'))).toBe('CANCEL_PENDING');
    const refund = await runRefund(
      { db: pool, adapter: store, policy: POLICIES.refund, approval: POLICIES.approval, storeId, now: () => NOW },
      { order_id: 306, amount: '22.00', currency: 'USD', idempotency_key: newKey() },
      'stdio',
    );
    expect(summary(refund)).toBe('REFUND_PENDING');
    expect(store.cancelCalls).toBe(1);
    // The refund's refusal is written on the open cancel row that locks the order.
    const [row] = await rowsFor('306');
    expect((await auditFor(row.id)).at(-1)).toEqual({
      event_type: 'refusal',
      tool: 'request_refund',
      decision: null,
      reason_code: null,
      policy_version: null,
      outcome: 'REFUND_PENDING',
      amount_cents: null,
      actor: 'stdio',
      detail: { requestedOrderId: '306' },
    });
  });

  it('the database fails after the store cancelled: row stays in_progress, order stays locked', async () => {
    const store = new FakeStore();
    store.orders.set('307', snapshot('307'));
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
      await expect(cancel(store, '307', key, failingDb)).rejects.toThrow('database went away');
    } finally {
      stderr.mockRestore();
    }
    expect(store.orders.get('307')?.status).toBe('cancelled');
    expect((await rowsFor('307'))[0]).toMatchObject({ status: 'in_progress', decision: 'AUTO_APPROVE' });
    expect(summary(await cancel(store, '307', key))).toBe('in_progress/UNPAID_ORDER'); // replay
    expect(summary(await cancel(store, '307'))).toBe('CANCEL_PENDING');
    expect(store.cancelCalls).toBe(1);
  });

  it('race: 10 cancels with different keys for one order at once -> exactly one store cancel', async () => {
    const store = new FakeStore(30); // slow store: widens the window for a double cancel
    store.orders.set('310', snapshot('310'));
    const answers = await Promise.all(Array.from({ length: 10 }, () => cancel(store, '310')));
    const results = answers.map(summary);
    expect(store.cancelCalls).toBe(1);
    expect(store.restocks.get('310')).toBe(1);
    expect(results.filter((result) => result === 'succeeded/UNPAID_ORDER')).toHaveLength(1);
    // Everything else was stopped by the open-request lock or, after it, by the policy.
    expect(results.every((result) => ['succeeded/UNPAID_ORDER', 'CANCEL_PENDING',
      'rejected/ALREADY_CANCELLED'].includes(result))).toBe(true);
    const rows = await rowsFor('310');
    expect(rows.filter((row) => row.status === 'succeeded')).toHaveLength(1);
    expect(rows).toHaveLength(results.filter((result) => result !== 'CANCEL_PENDING').length);
  });

  it('control: the same fake store without the gateway cancels 10 times and restocks 10 times', async () => {
    const store = new FakeStore(30);
    store.orders.set('311', snapshot('311'));
    await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const order = await store.getOrder('311');
        if (order.status !== 'cancelled') {
          await store.cancelOrder({ orderId: '311', requestId: `00000000-0000-4000-8000-00000000000${i}` });
        }
      }),
    );
    expect(store.cancelCalls).toBe(10);
    expect(store.restocks.get('311')).toBe(10);
  });

  it('race: the same cancel 10 times at once -> one claim, one store cancel, nine replays', async () => {
    const store = new FakeStore(30);
    store.orders.set('312', snapshot('312'));
    const key = newKey();
    const answers = await Promise.all(Array.from({ length: 10 }, () => cancel(store, '312', key)));
    expect(store.cancelCalls).toBe(1);
    const firstCalls = answers.filter((answer) => answer.ok && !answer.data.replayed);
    expect(firstCalls.map(summary)).toEqual(['succeeded/UNPAID_ORDER']);
    const ids = new Set(answers.map((answer) => (answer.ok ? answer.data.request_id : answer.code)));
    expect(ids.size).toBe(1);
    const [row] = await rowsFor('312');
    const audit = await auditFor(row.id);
    expect(audit.filter((entry) => entry.event_type === 'replay')).toHaveLength(9);
  });

  it('race: a cancel and a refund for one order at once -> only one of them is claimed', async () => {
    const store = new FakeStore(30);
    store.orders.set('313', snapshot('313'));
    const [cancelled, refunded] = await Promise.all([
      cancel(store, '313'),
      runRefund(
        { db: pool, adapter: store, policy: POLICIES.refund, approval: POLICIES.approval, storeId, now: () => NOW },
        { order_id: 313, amount: '22.00', currency: 'USD', idempotency_key: newKey() },
        'stdio',
      ),
    ]);
    const results = [summary(cancelled), summary(refunded)];
    expect(results.filter((result) => result === 'CANCEL_PENDING' || result === 'REFUND_PENDING')).toHaveLength(1);
    expect(await rowsFor('313')).toHaveLength(1);
    expect(store.refundCalls).toBe(0);
  });

  // What npm run requests:reconcile does for this order's cancel rows once a person typed yes, with the
  // same parts (listing, getOrder with the store, pure plan, row change + audit). Safe delay 0 here: the
  // rows are only seconds old. Returns one short result per row.
  async function reconcileCancels(store: FakeStore, orderId: string): Promise<string[]> {
    const { candidates } = await listCancelReconcileCandidates(pool, { storeId, minAgeSeconds: 0 });
    const results: string[] = [];
    for (const candidate of candidates.filter((c) => c.orderId === orderId)) {
      const view = await readCancelStoreView(store, orderId);
      const plan = planCancelReconcile(candidate, view, POLICIES.cancel.cancellableStatuses);
      if (plan.kind !== 'apply') {
        results.push(plan.kind);
        continue;
      }
      await recordCancelStep(pool, {
        id: candidate.id,
        storeId,
        expectedStatus: candidate.status,
        change: plan.change,
        audit: { eventType: 'execution', outcome: plan.outcome, detail: plan.detail, actor: RECONCILE_ACTOR },
      });
      results.push(`${plan.change.status}/${plan.change.reasonCode}`);
    }
    return results;
  }

  async function quietly<T>(work: () => Promise<T>): Promise<T> {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      return await work();
    } finally {
      stderr.mockRestore();
    }
  }

  it('reconcile: a lost store answer ends with exactly one cancel, a free order, a replay of succeeded', async () => {
    const store = new FakeStore();
    store.orders.set('320', snapshot('320'));
    store.lostAnswers.add('320');
    const key = newKey();
    expect(summary(await quietly(() => cancel(store, '320', key)))).toBe('unknown/UNPAID_ORDER');
    expect(summary(await cancel(store, '320'))).toBe('CANCEL_PENDING');

    expect(await reconcileCancels(store, '320')).toEqual(['succeeded/UNPAID_ORDER']);
    expect(await reconcileCancels(store, '320')).toEqual([]); // nothing open any more
    const again = await cancel(store, '320', key);
    expect(again.ok && again.data).toMatchObject({ status: 'succeeded', replayed: true });
    expect(summary(await cancel(store, '320'))).toBe('rejected/ALREADY_CANCELLED'); // free, live re-fetch
    expect(store.cancelCalls).toBe(1);
    expect(store.restocks.get('320')).toBe(1);
    const [first] = await rowsFor('320');
    expect(first).toMatchObject({ status: 'succeeded', decision: 'AUTO_APPROVE', reason_code: 'UNPAID_ORDER' });
    expect((await auditFor(first.id)).map((a) => `${a.event_type}:${a.outcome}:${a.actor}`)).toEqual([
      'decision:null:stdio',
      'execution:unknown:stdio',
      'execution:reconciled:found:script:reconcile',
      'replay:succeeded:stdio',
    ]);
  });

  it('reconcile: the database failed after the store cancelled -> in_progress is finished as succeeded', async () => {
    const store = new FakeStore();
    store.orders.set('321', snapshot('321'));
    let connects = 0;
    const failingDb: RequestsDb = {
      query: pool.query.bind(pool) as RequestsDb['query'],
      connect: (async () => {
        connects += 1;
        if (connects === 2) throw new Error('database went away');
        return pool.connect();
      }) as RequestsDb['connect'],
    };
    await expect(quietly(() => cancel(store, '321', newKey(), failingDb))).rejects.toThrow('database went away');
    expect(await reconcileCancels(store, '321')).toEqual(['succeeded/UNPAID_ORDER']);
    expect((await rowsFor('321'))[0]).toMatchObject({ status: 'succeeded', decision: 'AUTO_APPROVE' });
    expect(store.cancelCalls).toBe(1);
  });

  it('reconcile: the store never cancelled -> failed NOT_IN_STORE; a new request then cancels once', async () => {
    const store = new FakeStore();
    store.orders.set('322', snapshot('322'));
    store.answers.set('322', { outcome: 'unknown' }); // no answer, and nothing happened in the store
    expect(summary(await quietly(() => cancel(store, '322')))).toBe('unknown/UNPAID_ORDER');
    expect(store.orders.get('322')?.status).toBe('on_hold');

    expect(await reconcileCancels(store, '322')).toEqual(['failed/NOT_IN_STORE']);
    store.answers.delete('322');
    expect(summary(await cancel(store, '322'))).toBe('succeeded/UNPAID_ORDER');
    expect(store.cancelCalls).toBe(2);
    expect(store.restocks.get('322')).toBe(1);
  });

  it('reconcile: an order that is gone, or a store that does not answer, changes nothing', async () => {
    const store = new FakeStore();
    store.orders.set('323', snapshot('323'));
    store.lostAnswers.add('323');
    expect(summary(await quietly(() => cancel(store, '323')))).toBe('unknown/UNPAID_ORDER');
    store.readErrors.set('323', 'UNAVAILABLE');
    expect(await reconcileCancels(store, '323')).toEqual(['later']);
    store.readErrors.delete('323');
    store.orders.delete('323');
    expect(await reconcileCancels(store, '323')).toEqual(['alert']);
    expect((await rowsFor('323'))[0]).toMatchObject({ status: 'unknown' });
    expect(summary(await cancel(store, '323'))).toBe('CANCEL_PENDING'); // still locked for a person
  });

  it('leaves no connection checked out', () => {
    expect(pool.waitingCount).toBe(0);
    expect(pool.idleCount).toBe(pool.totalCount);
  });
});