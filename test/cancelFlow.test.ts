import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { CANCEL_KEY_REUSED_ANSWER, CANCEL_PENDING_ANSWER } from '../src/actions/cancelAnswer.js';
import { runCancel, type CancelFlowDeps } from '../src/actions/cancelFlow.js';
import { cancelRequestHash, type CancelInput } from '../src/actions/cancelInput.js';
import type { RequestsDb } from '../src/db/refundRequests.js';
import { loadPolicy } from '../src/policy/policyFile.js';
import type { CancelRequest, CancelResult, OrderSnapshot, StoreAdapter } from '../src/store/adapter.js';
import { StoreError, type StoreErrorKind } from '../src/store/errors.js';

// No database and no store here: a fake pool and a fake adapter write into one shared timeline,
// so the tests can prove the ORDER of the steps. The SQL itself is tested against a real Postgres
// in test/cancelRequests.db.test.ts and test/cancelFlow.db.test.ts (only with GATEWAY_DB_TEST=1).

type Answer = { rows?: Record<string, unknown>[]; rowCount?: number } | Error;
type Query = { via: 'pool' | 'client'; step: string; params: unknown[] };

const POLICY = loadPolicy().cancel;
const VERSION = POLICY.policyVersion;
const ID = '7d3e5a10-9c41-4f6b-8a2e-3b1c0d9e8f70';
const HASH = 'e8d0d42f0ec730b3caa5552135fbe75ff676e70bf7140a425fc1efe964752521'; // pinned: lumio-demo, #26

/** Names a statement by what it does, so the timeline reads like the flow. */
function stepOf(sql: string): string {
  if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return sql;
  if (sql.startsWith('insert into gateway.action_requests')) return 'claim';
  if (sql.startsWith('select request_hash')) return 'select';
  if (sql.startsWith('update gateway.action_requests')) return 'update';
  if (sql.startsWith('insert into gateway.audit_log')) return 'audit';
  throw new Error(`unexpected SQL: ${sql}`);
}

function fakeDb(answers: Answer[], timeline: string[]) {
  const queries: Query[] = [];
  const releases: unknown[] = [];
  const query = (via: Query['via']) => async (sql: string, params: unknown[] = []) => {
    const step = stepOf(sql);
    queries.push({ via, step, params });
    timeline.push(`${via}:${step}`);
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`fakeDb: no answer left for ${step}`);
    if (answer instanceof Error) throw answer;
    const rows = answer.rows ?? [];
    return { rows, rowCount: answer.rowCount ?? rows.length };
  };
  const db = {
    query: query('pool'),
    connect: async () => ({ query: query('client'), release: (destroy?: unknown) => releases.push(destroy) }),
  } as unknown as RequestsDb;
  return { db, queries, releases };
}

function fakeAdapter(order: OrderSnapshot | Error, cancel: CancelResult | Error, timeline: string[]) {
  const cancels: CancelRequest[] = [];
  const adapter: StoreAdapter = {
    platform: 'woocommerce',
    async getOrder(orderId) {
      timeline.push(`store:getOrder ${orderId}`);
      if (order instanceof Error) throw order;
      return order;
    },
    async createRefund() {
      throw new Error('createRefund must not be called');
    },
    async cancelOrder(request) {
      timeline.push('store:cancelOrder');
      cancels.push(request);
      if (cancel instanceof Error) throw cancel;
      return cancel;
    },
    async findRefund() {
      throw new Error('findRefund must not be called');
    },
  };
  return { adapter, cancels };
}

function order(extra: Partial<OrderSnapshot> = {}): OrderSnapshot {
  // An unpaid order waiting for payment: the only kind the gateway cancels by itself.
  return {
    orderId: '26',
    status: 'on_hold',
    paid: false,
    currency: 'USD',
    totalCents: 2200,
    refundedCents: 0,
    deliveredOn: null,
    ...extra,
  };
}

function dbRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID,
    action: 'cancel',
    status: 'in_progress',
    decision: null,
    reason_code: null,
    amount_cents: null,
    currency: null,
    store_refund_id: null,
    ...extra,
  };
}

const AUTO = { decision: 'AUTO_APPROVE', reason_code: 'UNPAID_ORDER' };

/** The 4 answers of one recordCancelStep transaction: BEGIN, UPDATE ... RETURNING, audit insert, COMMIT. */
function step(row: Record<string, unknown>): Answer[] {
  return [{}, { rows: [row] }, { rowCount: 1 }, {}];
}

function input(extra: Partial<CancelInput> = {}): CancelInput {
  return { order_id: 26, idempotency_key: 'cancel-key-0001', ...extra };
}

function setup(answers: Answer[], storeOrder: OrderSnapshot | Error, cancel: CancelResult | Error = CANCELLED) {
  const timeline: string[] = [];
  const db = fakeDb(answers, timeline);
  const store = fakeAdapter(storeOrder, cancel, timeline);
  const deps: CancelFlowDeps = { db: db.db, adapter: store.adapter, policy: POLICY, storeId: 'lumio-demo' };
  return { deps, timeline, ...db, ...store };
}

const CANCELLED: CancelResult = { outcome: 'cancelled' };

function duplicate(constraint: string) {
  return Object.assign(new Error('duplicate key value violates unique constraint'), {
    code: '23505',
    constraint,
    table: 'action_requests',
    schema: 'gateway',
  });
}

const DECISION_DETAIL = JSON.stringify({
  order: {
    orderId: '26',
    status: 'on_hold',
    paid: false,
    currency: 'USD',
    totalCents: 2200,
    refundedCents: 0,
    deliveredOn: null,
  },
});

let stderr: MockInstance;
beforeEach(() => {
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  stderr.mockRestore();
});

function logged(): string[] {
  return stderr.mock.calls.map((call) => call.map(String).join(' '));
}

describe('runCancel: AUTO_APPROVE (unpaid order)', () => {
  it('claims, reads, decides, commits the decision, then cancels and records the result', async () => {
    const t = setup(
      [{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), ...step(dbRow({ ...AUTO, status: 'succeeded' }))],
      order(),
    );
    const answer = await runCancel(t.deps, input(), 'stdio');

    expect(t.timeline).toEqual([
      'pool:claim',
      'store:getOrder 26',
      'client:BEGIN',
      'client:update',
      'client:audit',
      'client:COMMIT',
      'store:cancelOrder',
      'client:BEGIN',
      'client:update',
      'client:audit',
      'client:COMMIT',
    ]);
    expect(answer).toEqual({
      ok: true,
      data: {
        request_id: ID,
        status: 'succeeded',
        decision: 'AUTO_APPROVE',
        reason_code: 'UNPAID_ORDER',
        replayed: false,
        next_step: 'The order is cancelled in the store. Nothing was refunded. Do not request it again.',
      },
    });
    expect(t.releases).toEqual([undefined, undefined]);
    expect(logged()).toEqual([]);
  });

  it('claims with the order id, the pinned hash and the caller transport', async () => {
    const t = setup([{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), ...step(dbRow())], order());
    await runCancel(t.deps, input(), 'http');
    expect(t.queries[0]).toEqual({
      via: 'pool',
      step: 'claim',
      params: ['lumio-demo', '26', 'cancel-key-0001', HASH, 'http'],
    });
  });

  it('claims and changes rows under the store id it was given (also in the hash)', async () => {
    const t = setup([{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), ...step(dbRow())], order());
    await runCancel({ ...t.deps, storeId: 'other-store' }, input(), 'stdio');
    const hash = cancelRequestHash('other-store', { orderId: '26' });
    expect(hash).not.toBe(HASH);
    expect(t.queries[0]?.params.slice(0, 4)).toEqual(['other-store', '26', 'cancel-key-0001', hash]);
    expect(t.queries[2]?.params.slice(0, 2)).toEqual([ID, 'other-store']);
    expect(t.queries[6]?.params.slice(0, 2)).toEqual([ID, 'other-store']);
  });

  it('writes the decision with the policy version and the order as the policy saw it (no date)', async () => {
    const t = setup([{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), ...step(dbRow())], order());
    await runCancel(t.deps, input(), 'stdio');
    expect(t.queries[2]?.params).toEqual([ID, 'lumio-demo', 'in_progress', 'in_progress', 'AUTO_APPROVE',
      'UNPAID_ORDER', VERSION]);
    expect(t.queries[3]?.params).toEqual([ID, 'decision', 'cancel_order', null, null, DECISION_DETAIL]);
  });

  it('sends the cancel with the row id as request id', async () => {
    const t = setup([{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), ...step(dbRow())], order());
    await runCancel(t.deps, input(), 'stdio');
    expect(t.cancels).toEqual([{ orderId: '26', requestId: ID }]);
  });

  it('records the execution as succeeded with outcome "cancelled"', async () => {
    const t = setup([{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), ...step(dbRow())], order());
    await runCancel(t.deps, input(), 'stdio');
    expect(t.queries[6]?.params).toEqual([ID, 'lumio-demo', 'in_progress', 'succeeded', 'AUTO_APPROVE',
      'UNPAID_ORDER', VERSION]);
    expect(t.queries[7]?.params).toEqual([ID, 'execution', 'cancel_order', 'cancelled', null, '{}']);
  });

  it('runs every step query on the transaction client, never on the pool', async () => {
    const t = setup([{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), ...step(dbRow())], order());
    await runCancel(t.deps, input(), 'stdio');
    expect(t.queries.slice(1).every((q) => q.via === 'client')).toBe(true);
  });

  it('a pending (unpaid) order is cancelled too', async () => {
    const pending = order({ status: 'pending' });
    const t = setup([{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), ...step(dbRow())], pending);
    await runCancel(t.deps, input(), 'stdio');
    expect(t.cancels).toHaveLength(1);
  });

  it('records a store refusal as failed with the store code and an execution outcome', async () => {
    const t = setup(
      [{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), ...step(dbRow({ status: 'failed', decision: 'AUTO_APPROVE',
        reason_code: 'ORDER_NOT_FOUND' }))],
      order(),
      { outcome: 'rejected', reason: 'ORDER_NOT_FOUND' },
    );
    const answer = await runCancel(t.deps, input(), 'stdio');
    expect(t.queries[6]?.params).toEqual([ID, 'lumio-demo', 'in_progress', 'failed', 'AUTO_APPROVE',
      'ORDER_NOT_FOUND', VERSION]);
    expect(t.queries[7]?.params).toEqual([ID, 'execution', 'cancel_order', 'rejected:ORDER_NOT_FOUND', null, '{}']);
    expect(answer).toMatchObject({ ok: true, data: { status: 'failed', reason_code: 'ORDER_NOT_FOUND' } });
    expect(logged()).toEqual([]);
  });

  it('records an unconfirmed cancel as unknown and tells the operator, without retrying', async () => {
    const t = setup(
      [{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), ...step(dbRow({ ...AUTO, status: 'unknown' }))],
      order(),
      { outcome: 'unknown' },
    );
    const answer = await runCancel(t.deps, input(), 'stdio');
    expect(t.cancels).toHaveLength(1);
    expect(t.queries[6]?.params.slice(3, 6)).toEqual(['unknown', 'AUTO_APPROVE', 'UNPAID_ORDER']);
    expect(t.queries[7]?.params).toEqual([ID, 'execution', 'cancel_order', 'unknown', null, '{}']);
    expect(answer).toMatchObject({ ok: true, data: { status: 'unknown' } });
    expect(logged()).toEqual([
      `[cancel_order] the store did not confirm the cancel for request ${ID} (order 26). ` +
        'It is never retried: reconciliation must check the store.',
    ]);
  });
});

describe('runCancel: rejections (nothing is sent to the store)', () => {
  it.each([
    ['PAID_ORDER', order({ status: 'processing', paid: true })],
    ['STATUS_NOT_ALLOWED', order({ status: 'completed', paid: true })],
    ['STATUS_NOT_ALLOWED', order({ status: 'refunded', paid: false })],
    ['ALREADY_CANCELLED', order({ status: 'cancelled' })],
  ] as const)('REJECT %s: saves rejected with the policy reason and never cancels', async (reason, storeOrder) => {
    const t = setup(
      [{ rows: [dbRow()] }, ...step(dbRow({ status: 'rejected', decision: 'REJECT', reason_code: reason }))],
      storeOrder,
    );
    const answer = await runCancel(t.deps, input(), 'stdio');
    expect(t.queries[2]?.params).toEqual([ID, 'lumio-demo', 'in_progress', 'rejected', 'REJECT', reason, VERSION]);
    expect(t.cancels).toEqual([]);
    expect(t.timeline.at(-1)).toBe('client:COMMIT');
    expect(answer).toMatchObject({ ok: true, data: { status: 'rejected', reason_code: reason, replayed: false } });
  });

  it('the decision audit copies every snapshot field as the policy saw it', async () => {
    const seen = order({ status: 'completed', paid: true, currency: 'EUR', totalCents: 8900, refundedCents: 500,
      deliveredOn: '2026-12-01' });
    const t = setup(
      [{ rows: [dbRow()] }, ...step(dbRow({ status: 'rejected', decision: 'REJECT',
        reason_code: 'STATUS_NOT_ALLOWED' }))],
      seen,
    );
    await runCancel(t.deps, input(), 'stdio');
    expect(JSON.parse(String(t.queries[3]?.params[5]))).toEqual({
      order: {
        orderId: '26',
        status: 'completed',
        paid: true,
        currency: 'EUR',
        totalCents: 8900,
        refundedCents: 500,
        deliveredOn: '2026-12-01',
      },
    });
  });

  it('PAID_ORDER answers with its own next_step: a person handles it, no money is returned by a cancel', async () => {
    const t = setup(
      [{ rows: [dbRow()] }, ...step(dbRow({ status: 'rejected', decision: 'REJECT', reason_code: 'PAID_ORDER' }))],
      order({ status: 'processing', paid: true }),
    );
    const answer = await runCancel(t.deps, input(), 'stdio');
    expect(answer).toMatchObject({
      ok: true,
      data: {
        next_step:
          'The order is paid: cancelling it would not return the money. A person must handle it in the store. ' +
          'Do not retry.',
      },
    });
  });
});

describe('runCancel: the order cannot be read', () => {
  it('NOT_FOUND: saves rejected / ORDER_NOT_FOUND with a read detail, without a log line', async () => {
    const t = setup(
      [{ rows: [dbRow()] }, ...step(dbRow({ status: 'rejected', decision: 'REJECT',
        reason_code: 'ORDER_NOT_FOUND' }))],
      new StoreError('NOT_FOUND', 'Resource not found', 404),
    );
    const answer = await runCancel(t.deps, input(), 'stdio');
    expect(t.queries[2]?.params).toEqual([ID, 'lumio-demo', 'in_progress', 'rejected', 'REJECT', 'ORDER_NOT_FOUND',
      null]);
    expect(t.queries[3]?.params).toEqual([ID, 'decision', 'cancel_order', null, null,
      '{"step":"read","error":"NOT_FOUND"}']);
    expect(t.cancels).toEqual([]);
    expect(answer).toMatchObject({
      ok: true,
      data: { status: 'rejected', reason_code: 'ORDER_NOT_FOUND', replayed: false },
    });
    expect(logged()).toEqual([]);
  });

  it.each<StoreErrorKind>(['UNAVAILABLE', 'AUTH', 'BAD_RESPONSE'])(
    '%s: saves failed / STORE_UNAVAILABLE, logs the kind and answers STORE_UNAVAILABLE',
    async (kind) => {
      const t = setup(
        [{ rows: [dbRow()] }, ...step(dbRow({ status: 'failed', reason_code: 'STORE_UNAVAILABLE' }))],
        new StoreError(kind, 'store said no'),
      );
      const answer = await runCancel(t.deps, input(), 'stdio');
      expect(t.queries[2]?.params).toEqual([ID, 'lumio-demo', 'in_progress', 'failed', null, 'STORE_UNAVAILABLE',
        null]);
      expect(t.queries[3]?.params[5]).toBe(`{"step":"read","error":"${kind}"}`);
      expect(t.cancels).toEqual([]);
      expect(answer).toMatchObject({ ok: false, code: 'STORE_UNAVAILABLE' });
      expect(logged()).toEqual([`[woo] ${kind}: store said no`]);
    },
  );

  it('an error that is not a StoreError is thrown and nothing else is written', async () => {
    const bug = new Error('bug in the adapter');
    const t = setup([{ rows: [dbRow()] }], bug);
    await expect(runCancel(t.deps, input(), 'stdio')).rejects.toBe(bug);
    expect(t.timeline).toEqual(['pool:claim', 'store:getOrder 26']);
  });
});

describe('runCancel: duplicates (decided from the stored row)', () => {
  it('same key, same order: audits the replay with the caller and answers from the stored row', async () => {
    const stored = dbRow({ request_hash: HASH, ...AUTO, status: 'succeeded' });
    const t = setup([duplicate('action_requests_idempotency_key'), { rows: [stored] }, { rowCount: 1 }], order());
    const answer = await runCancel(t.deps, input(), 'http');
    expect(t.timeline).toEqual(['pool:claim', 'pool:select', 'pool:audit']);
    expect(t.queries[2]?.params).toEqual([ID, 'replay', 'cancel_order', 'succeeded', 'http', '{}']);
    expect(answer).toMatchObject({ ok: true, data: { status: 'succeeded', replayed: true } });
  });

  it('a failing replay audit is thrown (never skipped silently)', async () => {
    const stored = dbRow({ request_hash: HASH, status: 'rejected', decision: 'REJECT', reason_code: 'PAID_ORDER' });
    const auditError = new Error('audit insert failed');
    const t = setup([duplicate('action_requests_idempotency_key'), { rows: [stored] }, auditError], order());
    await expect(runCancel(t.deps, input(), 'stdio')).rejects.toBe(auditError);
  });

  it('same key, another request: IDEMPOTENCY_KEY_REUSED with one log line without the key', async () => {
    const stored = dbRow({ request_hash: 'a'.repeat(64) });
    const t = setup([duplicate('action_requests_idempotency_key'), { rows: [stored] }], order());
    const answer = await runCancel(t.deps, input(), 'stdio');
    expect(answer).toBe(CANCEL_KEY_REUSED_ANSWER);
    expect(t.timeline).toEqual(['pool:claim', 'pool:select']);
    expect(logged()).toEqual(['[cancel_order] IDEMPOTENCY_KEY_REUSED order 26 (actor stdio)']);
  });

  it('another open request (refund or cancel) for the order: CANCEL_PENDING, nothing written, no log', async () => {
    const t = setup([duplicate('action_requests_one_open_per_order'), { rows: [] }], order());
    const answer = await runCancel(t.deps, input(), 'stdio');
    expect(answer).toBe(CANCEL_PENDING_ANSWER);
    expect(t.timeline).toEqual(['pool:claim', 'pool:select']);
    expect(logged()).toEqual([]);
  });
});

describe('runCancel: failures after the claim', () => {
  it('a failing decision step is thrown and the store cancel is never sent', async () => {
    const t = setup([{ rows: [dbRow()] }, {}, { rows: [], rowCount: 0 }, {}], order());
    await expect(runCancel(t.deps, input(), 'stdio')).rejects.toThrow('recordCancelStep');
    expect(t.cancels).toEqual([]);
    expect(t.timeline).not.toContain('store:cancelOrder');
  });

  it('a failing execution step after a confirmed cancel is thrown with a CRITICAL log line', async () => {
    const saveError = new Error('connection lost');
    const t = setup([{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), {}, saveError, {}], order());
    await expect(runCancel(t.deps, input(), 'stdio')).rejects.toBe(saveError);
    expect(t.cancels).toHaveLength(1);
    expect(logged()).toEqual([
      `[cancel_order] CRITICAL: the store answered "cancelled" for request ${ID} (order 26), ` +
        'but saving it failed. The order stays locked until a person checks it.',
    ]);
  });

  it('a failing execution step after a store refusal names the refusal', async () => {
    const saveError = new Error('connection lost');
    const t = setup([{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO })), {}, saveError, {}], order(),
      { outcome: 'rejected', reason: 'AUTH' });
    await expect(runCancel(t.deps, input(), 'stdio')).rejects.toBe(saveError);
    expect(logged()).toEqual([
      `[cancel_order] CRITICAL: the store answered "rejected:AUTH" for request ${ID} (order 26), ` +
        'but saving it failed. The order stays locked until a person checks it.',
    ]);
  });

  it('a bug thrown by cancelOrder is passed on after the decision was saved', async () => {
    const bug = new Error('bad request id');
    const t = setup([{ rows: [dbRow()] }, ...step(dbRow({ ...AUTO }))], order(), bug);
    await expect(runCancel(t.deps, input(), 'stdio')).rejects.toBe(bug);
    expect(t.timeline.at(-1)).toBe('store:cancelOrder');
  });
});