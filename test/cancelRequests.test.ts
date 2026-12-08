import { describe, expect, it } from 'vitest';
import {
  CANCEL_TOOL,
  cancelRowFromDb,
  claimCancel,
  listCancelReconcileCandidates,
  recordCancelReplay,
  recordCancelStep,
  type CancelClaim,
  type CancelStep,
} from '../src/db/cancelRequests.js';
import { RECONCILE_ACTOR, type RequestsDb } from '../src/db/refundRequests.js';
import type { StoredCancelRequest } from '../src/actions/cancelAnswer.js';

// No database here: a fake pool records every query. The SQL itself is tested against a real
// Postgres in the integration test (test/cancelRequests.db.test.ts, only with GATEWAY_DB_TEST=1).

type Call = { via: 'pool' | 'client'; sql: string; params: unknown[] | undefined };
type Answer = { rows?: Record<string, unknown>[]; rowCount?: number } | Error | { thrown: unknown };

function fakeDb(answers: Answer[]) {
  const calls: Call[] = [];
  const releases: unknown[] = [];
  let connects = 0;
  const query = (via: Call['via']) => async (sql: string, params?: unknown[]) => {
    calls.push({ via, sql, params });
    const answer = answers.shift();
    if (answer === undefined) {
      throw new Error(`fakeDb: no answer left for: ${sql}`);
    }
    if (answer instanceof Error) {
      throw answer;
    }
    if ('thrown' in answer) {
      throw answer.thrown;
    }
    const rows = answer.rows ?? [];
    return { rows, rowCount: answer.rowCount ?? rows.length };
  };
  const db = {
    query: query('pool'),
    connect: async () => {
      connects += 1;
      return { query: query('client'), release: (destroy?: unknown) => releases.push(destroy) };
    },
  } as unknown as RequestsDb;
  return { db, calls, releases, connects: () => connects };
}

function pgError(code: string, constraint?: string) {
  return Object.assign(new Error('duplicate key value violates unique constraint'), {
    code,
    constraint,
    table: 'action_requests',
    schema: 'gateway',
  });
}

const ID = '7d3e5a10-9c41-4f6b-8a2e-3b1c0d9e8f70';
const HASH = 'e8d0d42f0ec730b3caa5552135fbe75ff676e70bf7140a425fc1efe964752521';
const OTHER_HASH = 'b'.repeat(64);
const VERSION = '2026-12-06.1+86a46229e277';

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

const STORED: StoredCancelRequest = { id: ID, status: 'in_progress', decision: null, reasonCode: null };

const CLAIM: CancelClaim = {
  storeId: 'lumio-demo',
  orderId: '26',
  idempotencyKey: 'cancel-key-0001',
  requestHash: HASH,
  actor: 'stdio',
};

describe('CANCEL_TOOL', () => {
  it('is the name of the MCP tool, written into the audit log', () => {
    expect(CANCEL_TOOL).toBe('cancel_order');
  });
});

describe('cancelRowFromDb', () => {
  it('maps a row to StoredCancelRequest (frozen, extra columns ignored)', () => {
    const row = cancelRowFromDb(dbRow({ request_hash: HASH, order_id: '26' }));
    expect(row).toEqual(STORED);
    expect(Object.isFrozen(row)).toBe(true);
  });

  it('maps a finished row', () => {
    const done = { status: 'succeeded', decision: 'AUTO_APPROVE', reason_code: 'UNPAID_ORDER' };
    const row = cancelRowFromDb(dbRow(done));
    expect(row).toEqual({ id: ID, status: 'succeeded', decision: 'AUTO_APPROVE', reasonCode: 'UNPAID_ORDER' });
  });

  it.each(['in_progress', 'rejected', 'pending_approval', 'succeeded', 'failed', 'unknown', 'cancelled'])(
    'accepts status %s',
    (status) => {
      expect(cancelRowFromDb(dbRow({ status })).status).toBe(status);
    },
  );

  it.each(['AUTO_APPROVE', 'NEEDS_APPROVAL', 'REJECT'])('accepts decision %s', (decision) => {
    expect(cancelRowFromDb(dbRow({ decision })).decision).toBe(decision);
  });

  it.each([
    ['id', 42],
    ['id', undefined],
    ['action', 'refund'],
    ['action', undefined],
    ['status', 'done'],
    ['status', null],
    ['decision', 'MAYBE'],
    ['decision', undefined],
    ['reason_code', 5],
    ['reason_code', undefined],
    ['amount_cents', 1800],
    ['amount_cents', 0],
    ['amount_cents', undefined],
    ['currency', 'USD'],
    ['currency', undefined],
    ['store_refund_id', '37'],
    ['store_refund_id', undefined],
  ])('refuses column %s = %s, naming the column but not the value', (column, value) => {
    expect(() => cancelRowFromDb(dbRow({ [column]: value }))).toThrow(
      new Error(`cancelRowFromDb: unexpected value in column ${column}`),
    );
  });
});

describe('claimCancel', () => {
  it("claims with one INSERT: action 'cancel', no amount, no currency, the values in a fixed order", async () => {
    const fake = fakeDb([{ rows: [dbRow()] }]);
    await expect(claimCancel(fake.db, CLAIM)).resolves.toEqual({ outcome: 'claimed', row: STORED });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.via).toBe('pool');
    expect(fake.calls[0]?.sql).toBe(
      'insert into gateway.action_requests\n' +
        '  (store_id, action, order_id, idempotency_key, request_hash, amount_cents, currency, actor)\n' +
        "  values ($1, 'cancel', $2, $3, $4, null, null, $5)\n" +
        '  returning id, action, status, decision, reason_code, amount_cents, currency, store_refund_id',
    );
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', '26', 'cancel-key-0001', HASH, 'stdio']);
    expect(fake.connects()).toBe(0); // autocommit: no transaction
  });

  it('stores the transport it is given as actor (http)', async () => {
    const fake = fakeDb([{ rows: [dbRow()] }]);
    await claimCancel(fake.db, { ...CLAIM, actor: 'http' });
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', '26', 'cancel-key-0001', HASH, 'http']);
  });

  it('throws if the INSERT returns no row', async () => {
    const fake = fakeDb([{ rows: [] }]);
    await expect(claimCancel(fake.db, CLAIM)).rejects.toThrow('claimCancel: expected exactly 1 row, got 0');
  });

  it('rethrows any other database error without a second query', async () => {
    const error = pgError('23514', 'refund_has_amount');
    const fake = fakeDb([error]);
    await expect(claimCancel(fake.db, CLAIM)).rejects.toBe(error);
    expect(fake.calls).toHaveLength(1);
  });

  it('same key, same hash -> replay of the stored row (read by store and key)', async () => {
    const stored = dbRow({ status: 'rejected', decision: 'REJECT', reason_code: 'PAID_ORDER', request_hash: HASH });
    const fake = fakeDb([pgError('23505', 'action_requests_idempotency_key'), { rows: [stored] }]);
    await expect(claimCancel(fake.db, CLAIM)).resolves.toEqual({
      outcome: 'replay',
      row: { id: ID, status: 'rejected', decision: 'REJECT', reasonCode: 'PAID_ORDER' },
    });
    expect(fake.calls[1]?.via).toBe('pool');
    expect(fake.calls[1]?.sql).toBe(
      'select request_hash, id, action, status, decision, reason_code, amount_cents, currency, store_refund_id' +
        ' from gateway.action_requests\n  where store_id = $1 and idempotency_key = $2',
    );
    expect(fake.calls[1]?.params).toEqual(['lumio-demo', 'cancel-key-0001']);
    expect(fake.connects()).toBe(0);
  });

  it('same key, other hash (another order) -> key_reused', async () => {
    const fake = fakeDb([
      pgError('23505', 'action_requests_idempotency_key'),
      { rows: [dbRow({ request_hash: OTHER_HASH })] },
    ]);
    await expect(claimCancel(fake.db, CLAIM)).resolves.toEqual({ outcome: 'key_reused' });
  });

  it('same key used by a refund (with an amount) -> key_reused, not a crash', async () => {
    const refundRow = dbRow({ action: 'refund', amount_cents: 2200, currency: 'USD', request_hash: OTHER_HASH });
    const fake = fakeDb([pgError('23505', 'action_requests_idempotency_key'), { rows: [refundRow] }]);
    await expect(claimCancel(fake.db, CLAIM)).resolves.toEqual({ outcome: 'key_reused' });
  });

  it('the stored row decides, not the index: open_order + a row with this key -> replay', async () => {
    const fake = fakeDb([
      pgError('23505', 'action_requests_one_open_per_order'),
      { rows: [dbRow({ request_hash: HASH })] },
    ]);
    await expect(claimCancel(fake.db, CLAIM)).resolves.toEqual({ outcome: 'replay', row: STORED });
  });

  it('order locked (by a refund or a cancel) and no row with this key -> pending', async () => {
    const fake = fakeDb([pgError('23505', 'action_requests_one_open_per_order'), { rows: [] }]);
    await expect(claimCancel(fake.db, CLAIM)).resolves.toEqual({ outcome: 'pending' });
    expect(fake.calls).toHaveLength(2);
  });

  it('key reported as used but no row has it -> throws (cannot happen)', async () => {
    const fake = fakeDb([pgError('23505', 'action_requests_idempotency_key'), { rows: [] }]);
    await expect(claimCancel(fake.db, CLAIM)).rejects.toThrow(
      'claimCancel: the idempotency key was reported as used, but no row has it',
    );
  });

  it('more than one row under this key -> throws (cannot happen: the key is unique per store)', async () => {
    const row = dbRow({ request_hash: HASH });
    const fake = fakeDb([pgError('23505', 'action_requests_idempotency_key'), { rows: [row, row] }]);
    await expect(claimCancel(fake.db, CLAIM)).rejects.toThrow('claimCancel: expected exactly 1 row, got 2');
  });

  it('a replayed row that is not a valid cancel row throws (the hash matched, so it is our bug)', async () => {
    const fake = fakeDb([
      pgError('23505', 'action_requests_idempotency_key'),
      { rows: [dbRow({ request_hash: HASH, amount_cents: 1800 })] },
    ]);
    await expect(claimCancel(fake.db, CLAIM)).rejects.toThrow(
      'cancelRowFromDb: unexpected value in column amount_cents',
    );
  });
});

const STEP: CancelStep = {
  id: ID,
  storeId: 'lumio-demo',
  expectedStatus: 'in_progress',
  change: {
    status: 'rejected',
    decision: 'REJECT',
    reasonCode: 'PAID_ORDER',
    policyVersion: VERSION,
    storeRefundId: null,
  },
  audit: { eventType: 'decision', outcome: null, detail: { order: { orderId: '26', status: 'processing' } } },
};
const REJECTED_ROW = dbRow({ status: 'rejected', decision: 'REJECT', reason_code: 'PAID_ORDER' });

describe('recordCancelStep', () => {
  it('updates the row and writes the audit entry (tool cancel_order) in one transaction', async () => {
    const fake = fakeDb([{}, { rows: [REJECTED_ROW] }, { rowCount: 1 }, {}]);
    await expect(recordCancelStep(fake.db, STEP)).resolves.toEqual({
      id: ID,
      status: 'rejected',
      decision: 'REJECT',
      reasonCode: 'PAID_ORDER',
    });
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'insert', 'COMMIT']);
    expect(fake.calls.every((c) => c.via === 'client')).toBe(true); // all on the transaction's client
    expect(fake.calls[1]?.sql).toBe(
      'update gateway.action_requests\n' +
        '  set status = $4, decision = $5, reason_code = $6, policy_version = $7\n' +
        "  where id = $1 and action = 'cancel' and status = $3 and store_id = $2\n" +
        '  returning id, action, status, decision, reason_code, amount_cents, currency, store_refund_id',
    );
    expect(fake.calls[1]?.params).toEqual([
      ID,
      'lumio-demo',
      'in_progress',
      'rejected',
      'REJECT',
      'PAID_ORDER',
      VERSION,
    ]);
    expect(fake.calls[2]?.sql).toMatch(/^insert into gateway\.audit_log/);
    expect(fake.calls[2]?.params).toEqual([
      ID,
      'decision',
      'cancel_order',
      null,
      null, // actor: copied from the request row
      '{"order":{"orderId":"26","status":"processing"}}',
    ]);
    expect(fake.connects()).toBe(1);
    expect(fake.releases).toEqual([undefined]);
  });

  it('passes the execution outcome and a script actor', async () => {
    const step: CancelStep = {
      ...STEP,
      change: {
        status: 'succeeded',
        decision: 'AUTO_APPROVE',
        reasonCode: 'UNPAID_ORDER',
        policyVersion: VERSION,
        storeRefundId: null,
      },
      audit: { eventType: 'execution', outcome: 'cancelled', detail: {}, actor: 'script:reconcile' },
    };
    const done = dbRow({ status: 'succeeded', decision: 'AUTO_APPROVE', reason_code: 'UNPAID_ORDER' });
    const fake = fakeDb([{}, { rows: [done] }, { rowCount: 1 }, {}]);
    await recordCancelStep(fake.db, step);
    expect(fake.calls[1]?.params).toEqual([
      ID,
      'lumio-demo',
      'in_progress',
      'succeeded',
      'AUTO_APPROVE',
      'UNPAID_ORDER',
      VERSION,
    ]);
    expect(fake.calls[2]?.params).toEqual([ID, 'execution', 'cancel_order', 'cancelled', 'script:reconcile', '{}']);
  });

  it('a change with a store refund id is our bug: throws before any query', async () => {
    const fake = fakeDb([]);
    const step: CancelStep = { ...STEP, change: { ...STEP.change, storeRefundId: '37' } };
    await expect(recordCancelStep(fake.db, step)).rejects.toThrow(
      'recordCancelStep: a cancel request never has a store refund id',
    );
    expect(fake.calls).toHaveLength(0);
    expect(fake.connects()).toBe(0);
  });

  it('no row updated (finished, changed, a refund row, other store, hidden by RLS) -> rollback, throws', async () => {
    const fake = fakeDb([{}, { rows: [], rowCount: 0 }, {}]);
    await expect(recordCancelStep(fake.db, STEP)).rejects.toThrow(
      'recordCancelStep: expected to update 1 row in status in_progress, updated 0',
    );
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'ROLLBACK']);
    expect(fake.releases).toEqual([undefined]);
  });

  it('a returned row that is not a valid cancel row -> rollback, no audit, throws', async () => {
    const fake = fakeDb([{}, { rows: [dbRow({ store_refund_id: '37' })], rowCount: 1 }, {}]);
    await expect(recordCancelStep(fake.db, STEP)).rejects.toThrow(
      'cancelRowFromDb: unexpected value in column store_refund_id',
    );
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'ROLLBACK']);
  });

  it('audit entry not written -> rollback, throws', async () => {
    const fake = fakeDb([{}, { rows: [REJECTED_ROW] }, { rowCount: 0 }, {}]);
    await expect(recordCancelStep(fake.db, STEP)).rejects.toThrow(
      'insertAudit: expected to insert 1 row, inserted 0',
    );
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'insert', 'ROLLBACK']);
    expect(fake.releases).toEqual([undefined]);
  });

  it('a database error inside the transaction is rethrown after a rollback', async () => {
    const error = pgError('23514', undefined);
    const fake = fakeDb([{}, error, {}]);
    await expect(recordCancelStep(fake.db, STEP)).rejects.toBe(error);
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'ROLLBACK']);
    expect(fake.releases).toEqual([undefined]);
  });

  it('COMMIT and ROLLBACK both fail -> the client is destroyed, the COMMIT error is thrown', async () => {
    const commitError = new Error('connection lost during COMMIT');
    const rollbackError = new Error('connection lost during ROLLBACK');
    const fake = fakeDb([{}, { rows: [REJECTED_ROW] }, { rowCount: 1 }, commitError, rollbackError]);
    await expect(recordCancelStep(fake.db, STEP)).rejects.toBe(commitError);
    expect(fake.releases).toEqual([rollbackError]);
  });
});

describe('recordCancelReplay', () => {
  it('writes one replay audit entry (tool cancel_order) with the caller as actor, no transaction', async () => {
    const fake = fakeDb([{ rowCount: 1 }]);
    await recordCancelReplay(fake.db, { ...STORED, status: 'succeeded' }, 'http');
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.via).toBe('pool');
    expect(fake.calls[0]?.params).toEqual([ID, 'replay', 'cancel_order', 'succeeded', 'http', '{}']);
    expect(fake.connects()).toBe(0);
  });

  it('throws if no audit row was written', async () => {
    const fake = fakeDb([{ rowCount: 0 }]);
    await expect(recordCancelReplay(fake.db, STORED, 'stdio')).rejects.toThrow(
      'insertAudit: expected to insert 1 row, inserted 0',
    );
  });
});

const UPDATED_AT = new Date('2026-12-07T08:00:00.000Z');

function openDbRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID,
    order_id: '27',
    status: 'unknown',
    decision: 'AUTO_APPROVE',
    reason_code: 'UNPAID_ORDER',
    policy_version: VERSION,
    updated_at: UPDATED_AT,
    old: true,
    ...extra,
  };
}

describe('listCancelReconcileCandidates', () => {
  it('reads open unknown/in_progress cancels in one statement: old rows listed, recent ones counted', async () => {
    const other = '9a1f6c3d-2b7e-4d58-8c0a-6e3f1b2d4c75';
    const interrupted = openDbRow({
      id: other,
      order_id: '28',
      status: 'in_progress',
      decision: null,
      reason_code: null,
    });
    const fake = fakeDb([{ rows: [openDbRow(), interrupted, openDbRow({ old: false }), openDbRow({ old: false })] }]);
    const list = await listCancelReconcileCandidates(fake.db, { storeId: 'lumio-demo', minAgeSeconds: 900 });
    expect(list).toEqual({
      candidates: [
        {
          id: ID,
          orderId: '27',
          status: 'unknown',
          decision: 'AUTO_APPROVE',
          reasonCode: 'UNPAID_ORDER',
          policyVersion: VERSION,
          updatedAt: UPDATED_AT,
        },
        {
          id: other,
          orderId: '28',
          status: 'in_progress',
          decision: null,
          reasonCode: null,
          policyVersion: VERSION,
          updatedAt: UPDATED_AT,
        },
      ],
      recent: 2,
    });
    expect(Object.isFrozen(list)).toBe(true);
    expect(list.candidates.every((c) => Object.isFrozen(c))).toBe(true);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.via).toBe('pool');
    expect(fake.calls[0]?.sql).toBe(
      'select id, order_id, status, decision, reason_code, policy_version,\n' +
        "  updated_at, updated_at < now() - $2::int * interval '1 second' as old\n" +
        '  from gateway.action_requests\n' +
        "  where store_id = $1 and action = 'cancel' and status in ('unknown', 'in_progress')\n" +
        '  order by updated_at, id',
    );
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', 900]);
    expect(fake.connects()).toBe(0);
  });

  it('nothing open -> no candidates, recent 0', async () => {
    const fake = fakeDb([{ rows: [] }]);
    await expect(
      listCancelReconcileCandidates(fake.db, { storeId: 'lumio-demo', minAgeSeconds: 0 }),
    ).resolves.toEqual({ candidates: [], recent: 0 });
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', 0]);
  });

  it.each([-1, 1.5, Number.NaN, 2 ** 53])('refuses minAgeSeconds %s before any query', async (minAgeSeconds) => {
    const fake = fakeDb([]);
    await expect(listCancelReconcileCandidates(fake.db, { storeId: 'lumio-demo', minAgeSeconds })).rejects.toThrow(
      new Error('listCancelReconcileCandidates: minAgeSeconds must be a non-negative integer'),
    );
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    ['id', 42],
    ['order_id', 27],
    ['status', 'pending_approval'],
    ['decision', 'MAYBE'],
    ['reason_code', 7],
    ['policy_version', 7],
    ['updated_at', '2026-12-07T08:00:00.000Z'],
    ['updated_at', new Date('not a date')],
    ['old', 'true'],
  ])('refuses column %s = %s, naming the column but not the value', async (column, value) => {
    const fake = fakeDb([{ rows: [openDbRow({ [column]: value })] }]);
    await expect(
      listCancelReconcileCandidates(fake.db, { storeId: 'lumio-demo', minAgeSeconds: 900 }),
    ).rejects.toThrow(new Error(`listCancelReconcileCandidates: unexpected value in column ${column}`));
  });

  it('a recent row is only counted, so its other columns are not checked', async () => {
    const fake = fakeDb([{ rows: [openDbRow({ old: false, status: 'pending_approval' })] }]);
    await expect(
      listCancelReconcileCandidates(fake.db, { storeId: 'lumio-demo', minAgeSeconds: 900 }),
    ).resolves.toEqual({ candidates: [], recent: 1 });
  });
});

describe('recordCancelStep with the reconcile actor', () => {
  it('writes script:reconcile into the audit entry instead of the request row\'s actor', async () => {
    const succeeded = dbRow({ status: 'succeeded', decision: 'AUTO_APPROVE', reason_code: 'UNPAID_ORDER' });
    const fake = fakeDb([{}, { rows: [succeeded] }, { rowCount: 1 }, {}]);
    await recordCancelStep(fake.db, {
      id: ID,
      storeId: 'lumio-demo',
      expectedStatus: 'unknown',
      change: {
        status: 'succeeded',
        decision: 'AUTO_APPROVE',
        reasonCode: 'UNPAID_ORDER',
        policyVersion: VERSION,
        storeRefundId: null,
      },
      audit: {
        eventType: 'execution',
        outcome: 'reconciled:found',
        detail: { step: 'reconcile', from: 'unknown', storeStatus: 'cancelled' },
        actor: RECONCILE_ACTOR,
      },
    });
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'insert', 'COMMIT']);
    expect(fake.calls[1]?.params?.slice(0, 3)).toEqual([ID, 'lumio-demo', 'unknown']);
    expect(fake.calls[2]?.params).toEqual([
      ID,
      'execution',
      'cancel_order',
      'reconciled:found',
      'script:reconcile',
      '{"step":"reconcile","from":"unknown","storeStatus":"cancelled"}',
    ]);
  });
});