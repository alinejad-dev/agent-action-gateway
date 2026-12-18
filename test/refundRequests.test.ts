import { describe, expect, it } from 'vitest';
import {
  CANCEL_PENDING_ACTOR,
  cancelPendingRefund,
  claimRefund,
  classifyUniqueViolation,
  findRecentDenial,
  recordRefusal,
  listPendingRefunds,
  listReconcileCandidates,
  readByKey,
  recordReplay,
  recordStep,
  RECONCILE_ACTOR,
  REFUND_TOOL,
  rowFromDb,
  type RefundClaim,
  type RefundStep,
  type RequestsDb,
} from '../src/db/refundRequests.js';
import type { StoredRefundRequest } from '../src/actions/refundAnswer.js';

// No database here: a fake pool records every query. The SQL itself is tested against a real
// Postgres in the integration test (test/refundRequests.db.test.ts, only with GATEWAY_DB_TEST=1).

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

function pgError(code: string, constraint?: string, table = 'action_requests', schema = 'gateway') {
  return Object.assign(new Error('duplicate key value violates unique constraint'), {
    code,
    constraint,
    table,
    schema,
  });
}

const ID = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const HASH = 'fd98f7054726b71c9b31fde2955bf322c25a627824bdf337c20d5a30362176af';
const OTHER_HASH = 'a'.repeat(64);

function dbRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID,
    action: 'refund',
    status: 'in_progress',
    decision: null,
    reason_code: null,
    amount_cents: 1800,
    currency: 'USD',
    store_refund_id: null,
    ...extra,
  };
}

const SUCCEEDED = {
  status: 'succeeded',
  decision: 'AUTO_APPROVE',
  reason_code: 'WITHIN_AUTO_LIMIT',
  store_refund_id: '37',
};

const STORED: StoredRefundRequest = {
  id: ID,
  status: 'in_progress',
  decision: null,
  reasonCode: null,
  amountCents: 1800,
  currency: 'USD',
  storeRefundId: null,
};

const CLAIM: RefundClaim = {
  storeId: 'lumio-demo',
  orderId: '20',
  amountCents: 1800,
  currency: 'USD',
  idempotencyKey: 'agent-key-0001',
  requestHash: HASH,
  actor: 'stdio',
};

describe('classifyUniqueViolation', () => {
  it('recognises the idempotency key constraint', () => {
    expect(classifyUniqueViolation(pgError('23505', 'action_requests_idempotency_key'))).toBe('key');
  });

  it('recognises the one-open-request-per-order index', () => {
    expect(classifyUniqueViolation(pgError('23505', 'action_requests_one_open_per_order'))).toBe('open_order');
  });

  it('returns null for another unique constraint, even with code 23505', () => {
    expect(classifyUniqueViolation(pgError('23505', 'action_requests_pkey'))).toBeNull();
    expect(classifyUniqueViolation(pgError('23505', undefined))).toBeNull();
  });

  it('returns null for another SQLSTATE with our constraint name', () => {
    expect(classifyUniqueViolation(pgError('23514', 'action_requests_idempotency_key'))).toBeNull();
    expect(classifyUniqueViolation(pgError('23505 ', 'action_requests_idempotency_key'))).toBeNull();
  });

  it('returns null when the table or schema is not ours', () => {
    expect(
      classifyUniqueViolation(pgError('23505', 'action_requests_idempotency_key', 'audit_log')),
    ).toBeNull();
    expect(
      classifyUniqueViolation(pgError('23505', 'action_requests_idempotency_key', 'action_requests', 'public')),
    ).toBeNull();
  });

  it('returns null for values that are not database errors', () => {
    expect(classifyUniqueViolation(null)).toBeNull();
    expect(classifyUniqueViolation(undefined)).toBeNull();
    expect(classifyUniqueViolation('23505')).toBeNull();
    expect(classifyUniqueViolation(new Error('action_requests_idempotency_key 23505'))).toBeNull();
  });
});

describe('rowFromDb', () => {
  it('maps a row to StoredRefundRequest (frozen, extra columns ignored)', () => {
    const row = rowFromDb(dbRow({ request_hash: HASH }));
    expect(row).toEqual(STORED);
    expect(Object.isFrozen(row)).toBe(true);
  });

  it('maps a finished row', () => {
    const row = rowFromDb(dbRow(SUCCEEDED));
    expect(row).toEqual({
      ...STORED,
      status: 'succeeded',
      decision: 'AUTO_APPROVE',
      reasonCode: 'WITHIN_AUTO_LIMIT',
      storeRefundId: '37',
    });
  });

  it.each([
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
  ])(
    'accepts status %s',
    (status) => {
      expect(rowFromDb(dbRow({ status })).status).toBe(status);
    },
  );

  it.each(['AUTO_APPROVE', 'NEEDS_APPROVAL', 'REJECT'])('accepts decision %s', (decision) => {
    expect(rowFromDb(dbRow({ decision })).decision).toBe(decision);
  });

  it.each([
    ['id', 42],
    ['id', undefined],
    ['action', 'cancel'],
    ['action', undefined],
    ['status', 'done'],
    ['status', null],
    ['decision', 'MAYBE'],
    ['decision', undefined],
    ['reason_code', 5],
    ['reason_code', undefined],
    ['amount_cents', '1800'],
    ['amount_cents', 0],
    ['amount_cents', -1],
    ['amount_cents', 1.5],
    ['amount_cents', null],
    ['amount_cents', Number.MAX_SAFE_INTEGER + 1],
    ['currency', null],
    ['store_refund_id', 37],
    ['store_refund_id', undefined],
  ])('refuses column %s = %s, naming the column but not the value', (column, value) => {
    expect(() => rowFromDb(dbRow({ [column]: value }))).toThrow(
      new Error(`rowFromDb: unexpected value in column ${column}`),
    );
  });

  it('accepts the smallest amount (1 cent)', () => {
    expect(rowFromDb(dbRow({ amount_cents: 1 })).amountCents).toBe(1);
  });
});

describe('claimRefund', () => {
  it('claims with one INSERT and the values in a fixed order', async () => {
    const fake = fakeDb([{ rows: [dbRow()] }]);
    await expect(claimRefund(fake.db, CLAIM)).resolves.toEqual({ outcome: 'claimed', row: STORED });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.via).toBe('pool');
    expect(fake.calls[0]?.sql).toMatch(/^insert into gateway\.action_requests/);
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', '20', 'agent-key-0001', HASH, 1800, 'USD', 'stdio']);
    expect(fake.connects()).toBe(0); // autocommit: no transaction
  });

  it('throws if the INSERT returns no row', async () => {
    const fake = fakeDb([{ rows: [] }]);
    await expect(claimRefund(fake.db, CLAIM)).rejects.toThrow('claimRefund: expected exactly 1 row, got 0');
  });

  it('rethrows any other database error without a second query', async () => {
    const error = pgError('23514', 'refund_has_amount');
    const fake = fakeDb([error]);
    await expect(claimRefund(fake.db, CLAIM)).rejects.toBe(error);
    expect(fake.calls).toHaveLength(1);
  });

  it('same key, same hash -> replay of the stored row (read by store and key)', async () => {
    const stored = dbRow({ status: 'rejected', decision: 'REJECT', reason_code: 'NOT_PAID', request_hash: HASH });
    const fake = fakeDb([pgError('23505', 'action_requests_idempotency_key'), { rows: [stored] }]);
    await expect(claimRefund(fake.db, CLAIM)).resolves.toEqual({
      outcome: 'replay',
      row: { ...STORED, status: 'rejected', decision: 'REJECT', reasonCode: 'NOT_PAID' },
    });
    expect(fake.calls[1]?.sql).toMatch(/^select request_hash, .* where store_id = \$1 and idempotency_key = \$2$/s);
    expect(fake.calls[1]?.params).toEqual(['lumio-demo', 'agent-key-0001']);
  });

  it('same key, other hash -> key_reused', async () => {
    const fake = fakeDb([
      pgError('23505', 'action_requests_idempotency_key'),
      { rows: [dbRow({ request_hash: OTHER_HASH })] },
    ]);
    await expect(claimRefund(fake.db, CLAIM)).resolves.toEqual({ outcome: 'key_reused', blockingId: ID });
    expect(fake.calls).toHaveLength(2);
  });

  it('same key, other hash, but the row has no usable id -> throws (a bug), naming only the column', async () => {
    const fake = fakeDb([
      pgError('23505', 'action_requests_idempotency_key'),
      { rows: [dbRow({ request_hash: OTHER_HASH, id: 7 })] },
    ]);
    await expect(claimRefund(fake.db, CLAIM)).rejects.toThrow(new Error('claimRefund: unexpected value in column id'));
  });

  it('same key used by another action (no amount) -> key_reused, not a crash', async () => {
    const cancelRow = dbRow({ action: 'cancel', amount_cents: null, currency: null, request_hash: OTHER_HASH });
    const fake = fakeDb([pgError('23505', 'action_requests_idempotency_key'), { rows: [cancelRow] }]);
    await expect(claimRefund(fake.db, CLAIM)).resolves.toEqual({ outcome: 'key_reused', blockingId: ID });
  });

  it('the stored row decides, not the index: open_order + a row with this key -> replay', async () => {
    const fake = fakeDb([
      pgError('23505', 'action_requests_one_open_per_order'),
      { rows: [dbRow({ request_hash: HASH })] },
    ]);
    await expect(claimRefund(fake.db, CLAIM)).resolves.toEqual({ outcome: 'replay', row: STORED });
  });

  it('order locked and no row with this key -> pending, with the open request that locks the order', async () => {
    const fake = fakeDb([pgError('23505', 'action_requests_one_open_per_order'), { rows: [] }, { rows: [{ id: '9c3a1f00-0000-4000-8000-0000000b10c4' }] }]);
    await expect(claimRefund(fake.db, CLAIM)).resolves.toEqual({ outcome: 'pending', blockingId: '9c3a1f00-0000-4000-8000-0000000b10c4' });
    expect(fake.calls).toHaveLength(3);
    expect(fake.calls[2]?.via).toBe('pool');
    expect(fake.calls[2]?.sql).toBe(
      'select id from gateway.action_requests\n' +
        "  where store_id = $1 and order_id = $2 and status in ('in_progress', 'pending_approval', 'approved', 'unknown')",
    );
    expect(fake.calls[2]?.params).toEqual(['lumio-demo', '20']);
  });

  it('order locked, but the open request finished in the meantime -> pending without a blocking id', async () => {
    const fake = fakeDb([pgError('23505', 'action_requests_one_open_per_order'), { rows: [] }, { rows: [] }]);
    await expect(claimRefund(fake.db, CLAIM)).resolves.toEqual({ outcome: 'pending', blockingId: null });
  });

  it('the open request: an id that is not a string, or two rows, is a bug and throws', async () => {
    const badId = fakeDb([pgError('23505', 'action_requests_one_open_per_order'), { rows: [] }, { rows: [{ id: 1 }] }]);
    await expect(claimRefund(badId.db, CLAIM)).rejects.toThrow(
      new Error('openRequestFor: unexpected value in column id'),
    );
    const two = fakeDb([pgError('23505', 'action_requests_one_open_per_order'), { rows: [] },
      { rows: [{ id: 'a' }, { id: 'b' }] }]);
    await expect(claimRefund(two.db, CLAIM)).rejects.toThrow('openRequestFor: expected exactly 1 row, got 2');
  });

  it('key reported as used but no row has it -> throws (cannot happen)', async () => {
    const fake = fakeDb([pgError('23505', 'action_requests_idempotency_key'), { rows: [] }]);
    await expect(claimRefund(fake.db, CLAIM)).rejects.toThrow(
      'claimRefund: the idempotency key was reported as used, but no row has it',
    );
  });
});

describe('readByKey', () => {
  it('returns null when no row has the key', async () => {
    const fake = fakeDb([{ rows: [] }]);
    await expect(readByKey(fake.db, 'lumio-demo', 'agent-key-0001')).resolves.toBeNull();
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', 'agent-key-0001']);
  });

  it('returns the mapped row', async () => {
    const fake = fakeDb([{ rows: [dbRow({ request_hash: HASH })] }]);
    await expect(readByKey(fake.db, 'lumio-demo', 'agent-key-0001')).resolves.toEqual(STORED);
  });

  it('throws on more than one row', async () => {
    const fake = fakeDb([{ rows: [dbRow(), dbRow()] }]);
    await expect(readByKey(fake.db, 'lumio-demo', 'agent-key-0001')).rejects.toThrow(
      'selectByKey: expected exactly 1 row, got 2',
    );
  });
});

const STEP: RefundStep = {
  id: ID,
  expectedStatus: 'in_progress',
  change: {
    status: 'rejected',
    decision: 'REJECT',
    reasonCode: 'NOT_PAID',
    policyVersion: '2026-11-24.2+2bbc3f6d69fc',
    storeRefundId: null,
  },
  audit: { eventType: 'decision', outcome: null, detail: { today: '2026-11-24', order: { status: 'pending' } } },
};
const REJECTED_ROW = dbRow({ status: 'rejected', decision: 'REJECT', reason_code: 'NOT_PAID' });

describe('recordStep', () => {
  it('updates the row and writes the audit entry in one transaction', async () => {
    const fake = fakeDb([{}, { rows: [REJECTED_ROW] }, { rowCount: 1 }, {}]);
    await expect(recordStep(fake.db, STEP)).resolves.toEqual({
      ...STORED,
      status: 'rejected',
      decision: 'REJECT',
      reasonCode: 'NOT_PAID',
    });
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'insert', 'COMMIT']);
    expect(fake.calls.every((c) => c.via === 'client')).toBe(true); // all on the transaction's client
    expect(fake.calls[1]?.sql).toMatch(/where id = \$1 and status = \$2/);
    expect(fake.calls[1]?.params).toEqual([
      ID,
      'in_progress',
      'rejected',
      'REJECT',
      'NOT_PAID',
      '2026-11-24.2+2bbc3f6d69fc',
      null,
    ]);
    expect(fake.calls[2]?.sql).toMatch(/^insert into gateway\.audit_log/);
    expect(fake.calls[2]?.params).toEqual([
      ID,
      'decision',
      'request_refund',
      null,
      null, // actor: copied from the request row
      '{"today":"2026-11-24","order":{"status":"pending"}}',
    ]);
    expect(fake.connects()).toBe(1);
    expect(fake.releases).toEqual([undefined]);
  });

  it('passes the execution outcome and store refund id', async () => {
    const step: RefundStep = {
      id: ID,
      expectedStatus: 'in_progress',
      change: {
        status: 'succeeded',
        decision: 'AUTO_APPROVE',
        reasonCode: 'WITHIN_AUTO_LIMIT',
        policyVersion: 'v1',
        storeRefundId: '37',
      },
      audit: { eventType: 'execution', outcome: 'created', detail: {} },
    };
    const fake = fakeDb([{}, { rows: [dbRow(SUCCEEDED)] }, { rowCount: 1 }, {}]);
    await recordStep(fake.db, step);
    expect(fake.calls[1]?.params).toEqual([
      ID,
      'in_progress',
      'succeeded',
      'AUTO_APPROVE',
      'WITHIN_AUTO_LIMIT',
      'v1',
      '37',
    ]);
    expect(fake.calls[2]?.params).toEqual([ID, 'execution', 'request_refund', 'created', null, '{}']);
  });

  it('no row updated (finished, changed or hidden by RLS) -> rollback, no audit, throws', async () => {
    const fake = fakeDb([{}, { rows: [], rowCount: 0 }, {}]);
    await expect(recordStep(fake.db, STEP)).rejects.toThrow(
      'recordStep: expected to update 1 row in status in_progress, updated 0',
    );
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'ROLLBACK']);
    expect(fake.releases).toEqual([undefined]);
  });

  it('audit entry not written -> rollback, throws', async () => {
    const fake = fakeDb([{}, { rows: [REJECTED_ROW] }, { rowCount: 0 }, {}]);
    await expect(recordStep(fake.db, STEP)).rejects.toThrow('insertAudit: expected to insert 1 row, inserted 0');
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'insert', 'ROLLBACK']);
    expect(fake.releases).toEqual([undefined]);
  });

  it('a database error inside the transaction is rethrown after a rollback', async () => {
    const error = pgError('23514', undefined);
    const fake = fakeDb([{}, error, {}]);
    await expect(recordStep(fake.db, STEP)).rejects.toBe(error);
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'ROLLBACK']);
    expect(fake.releases).toEqual([undefined]);
  });

  it('COMMIT and ROLLBACK both fail -> the client is destroyed, the COMMIT error is thrown', async () => {
    const commitError = new Error('connection lost during COMMIT');
    const rollbackError = new Error('connection lost during ROLLBACK');
    const fake = fakeDb([{}, { rows: [REJECTED_ROW] }, { rowCount: 1 }, commitError, rollbackError]);
    await expect(recordStep(fake.db, STEP)).rejects.toBe(commitError);
    expect(fake.releases).toEqual([rollbackError]);
  });

  it('a non-Error thrown by ROLLBACK still destroys the client', async () => {
    const fake = fakeDb([{}, { rows: [], rowCount: 0 }, { thrown: 'not an Error' }]);
    await expect(recordStep(fake.db, STEP)).rejects.toThrow('recordStep: expected to update 1 row');
    expect(fake.releases).toEqual([new Error('ROLLBACK failed')]);
  });
});

describe('recordStep: the expiry of a request that waits for a person', () => {
  const PENDING_STEP: RefundStep = {
    id: ID,
    expectedStatus: 'in_progress',
    change: {
      status: 'pending_approval',
      decision: 'NEEDS_APPROVAL',
      reasonCode: 'ABOVE_AUTO_LIMIT',
      policyVersion: 'v1',
      storeRefundId: null,
    },
    audit: { eventType: 'decision', outcome: null, detail: {} },
    expiresAfterMinutes: 1440,
  };
  const PENDING_ROW = dbRow({ status: 'pending_approval', decision: 'NEEDS_APPROVAL', reason_code: 'ABOVE_AUTO_LIMIT' });

  it('sets expires_at from the database clock with the minutes as the 8th value', async () => {
    const fake = fakeDb([{}, { rows: [PENDING_ROW] }, { rowCount: 1 }, {}]);
    const row = await recordStep(fake.db, PENDING_STEP);
    expect(row.status).toBe('pending_approval');
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'insert', 'COMMIT']);
    expect(fake.calls[1]?.sql).toMatch(/expires_at = now\(\) \+ make_interval\(mins => \$8::int\)/);
    expect(fake.calls[1]?.sql).toMatch(/where id = \$1 and status = \$2/);
    expect(fake.calls[1]?.params).toEqual([
      ID,
      'in_progress',
      'pending_approval',
      'NEEDS_APPROVAL',
      'ABOVE_AUTO_LIMIT',
      'v1',
      null,
      1440,
    ]);
  });

  it('every other step leaves expires_at alone (7 values, no expires_at in the SQL)', async () => {
    const fake = fakeDb([{}, { rows: [REJECTED_ROW] }, { rowCount: 1 }, {}]);
    await recordStep(fake.db, STEP);
    expect(fake.calls[1]?.sql).not.toMatch(/expires_at/);
    expect(fake.calls[1]?.params).toHaveLength(7);
  });

  it.each([
    ['missing', undefined],
    ['0', 0],
    ['negative', -5],
    ['a fraction', 1.5],
    ['not a number', '1440'],
    ['NaN', Number.NaN],
  ])('pending_approval with minutes %s -> throws before any query (a bug)', async (_name, minutes) => {
    const step = { ...PENDING_STEP, expiresAfterMinutes: minutes } as unknown as RefundStep;
    const fake = fakeDb([]);
    await expect(recordStep(fake.db, step)).rejects.toThrow(
      'recordStep: pending_approval needs expiresAfterMinutes (a positive integer)',
    );
    expect(fake.calls).toEqual([]);
    expect(fake.connects()).toBe(0);
  });

  it('minutes on a step that does not wait for a person -> throws before any query (a bug)', async () => {
    const fake = fakeDb([]);
    await expect(recordStep(fake.db, { ...STEP, expiresAfterMinutes: 1440 })).rejects.toThrow(
      'recordStep: expiresAfterMinutes is only for pending_approval (not rejected)',
    );
    expect(fake.calls).toEqual([]);
    expect(fake.connects()).toBe(0);
  });
});

describe('findRecentDenial', () => {
  const ASK = { storeId: 'lumio-demo', orderId: '20', withinSeconds: 7 * 86_400 };

  it('one SELECT (no transaction) for this store and order, only denied refunds, by the database clock', async () => {
    const fake = fakeDb([{ rows: [] }]);
    await expect(findRecentDenial(fake.db, ASK)).resolves.toBeNull();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.via).toBe('pool');
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', '20', 604_800]);
    const sql = fake.calls[0]?.sql ?? '';
    expect(sql).toMatch(/^select id from gateway\.action_requests/);
    expect(sql).toMatch(/where store_id = \$1 and order_id = \$2 and action = 'refund' and status = 'denied'/);
    expect(sql).toMatch(/approval_decided_at > now\(\) - \$3::int \* interval '1 second'/);
    expect(sql).toMatch(/order by approval_decided_at desc, id\s+limit 1$/);
  });

  it('returns the id of the denied request (frozen)', async () => {
    const fake = fakeDb([{ rows: [{ id: ID }] }]);
    const found = await findRecentDenial(fake.db, ASK);
    expect(found).toEqual({ id: ID });
    expect(Object.isFrozen(found)).toBe(true);
  });

  it('an id that is not a string is a bug: throws without the value', async () => {
    const fake = fakeDb([{ rows: [{ id: 42 }] }]);
    await expect(findRecentDenial(fake.db, ASK)).rejects.toThrow(
      new Error('findRecentDenial: unexpected value in column id'),
    );
  });

  it.each([
    ['0', 0],
    ['negative', -1],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['above int4', 2_147_483_648],
  ])('withinSeconds %s -> throws before any query', async (_name, withinSeconds) => {
    const fake = fakeDb([]);
    await expect(findRecentDenial(fake.db, { ...ASK, withinSeconds })).rejects.toThrow(
      'findRecentDenial: withinSeconds must be a positive integer (int4)',
    );
    expect(fake.calls).toEqual([]);
  });

  it('accepts the int4 maximum and 1 second', async () => {
    const fake = fakeDb([{ rows: [] }, { rows: [] }]);
    await findRecentDenial(fake.db, { ...ASK, withinSeconds: 2_147_483_647 });
    await findRecentDenial(fake.db, { ...ASK, withinSeconds: 1 });
    expect(fake.calls.map((c) => c.params?.[2])).toEqual([2_147_483_647, 1]);
  });
});

describe('recordRefusal', () => {
  const REFUSAL = { blockingId: ID, code: 'REFUND_PENDING', actor: 'stdio', requestedOrderId: '20' } as const;

  it('one audit row (no transaction): event refusal, copied store and order, nothing of the other row', async () => {
    const fake = fakeDb([{ rowCount: 1 }]);
    await recordRefusal(fake.db, REFUSAL);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.via).toBe('pool');
    expect(fake.calls[0]?.sql).toBe(
      'insert into gateway.audit_log\n' +
        '  (request_id, event_type, tool, store_id, order_id, outcome, actor, detail)\n' +
        "  select id, 'refusal', $2, store_id, order_id, $3, $4, $5::jsonb\n" +
        '  from gateway.action_requests where id = $1',
    );
    expect(fake.calls[0]?.params).toEqual([ID, 'request_refund', 'REFUND_PENDING', 'stdio', '{"requestedOrderId":"20"}']);
  });

  it('nothing inserted (no such row, or hidden by RLS) -> throws', async () => {
    const fake = fakeDb([{ rowCount: 0 }]);
    await expect(recordRefusal(fake.db, REFUSAL)).rejects.toThrow('recordRefusal: expected to insert 1 row, inserted 0');
  });

  it('a database error is rethrown', async () => {
    const error = pgError('42501', undefined);
    const fake = fakeDb([error]);
    await expect(recordRefusal(fake.db, { ...REFUSAL, code: 'IDEMPOTENCY_KEY_REUSED' })).rejects.toBe(error);
  });
});

describe('recordReplay', () => {
  it('writes one replay audit entry with the caller as actor (no transaction)', async () => {
    const fake = fakeDb([{ rowCount: 1 }]);
    await recordReplay(fake.db, { ...STORED, status: 'succeeded' }, 'http');
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.params).toEqual([ID, 'replay', 'request_refund', 'succeeded', 'http', '{}']);
    expect(fake.connects()).toBe(0);
  });

  it('throws if no audit row was written', async () => {
    const fake = fakeDb([{ rowCount: 0 }]);
    await expect(recordReplay(fake.db, STORED, 'stdio')).rejects.toThrow(
      'insertAudit: expected to insert 1 row, inserted 0',
    );
  });
});

const CREATED_AT = new Date('2026-11-25T08:00:00.000Z');

function pendingDbRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: ID, order_id: '22', amount_cents: 8900, currency: 'USD', created_at: CREATED_AT, ...extra };
}

describe('listPendingRefunds', () => {
  it("reads this store's pending refund requests, oldest first, without a transaction", async () => {
    const other = '2c5f39cb-3fb2-42e3-994e-1127e4ddb538';
    const second = pendingDbRow({ id: other, order_id: '25', amount_cents: 3500 });
    const fake = fakeDb([{ rows: [pendingDbRow(), second] }]);
    const pending = await listPendingRefunds(fake.db, 'lumio-demo');
    expect(pending).toEqual([
      { id: ID, orderId: '22', amountCents: 8900, currency: 'USD', createdAt: CREATED_AT },
      { id: other, orderId: '25', amountCents: 3500, currency: 'USD', createdAt: CREATED_AT },
    ]);
    expect(pending.every((p) => Object.isFrozen(p))).toBe(true);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.via).toBe('pool');
    expect(fake.calls[0]?.sql).toBe(
      'select id, order_id, amount_cents, currency, created_at from gateway.action_requests\n' +
        "  where store_id = $1 and action = 'refund' and status = 'pending_approval'\n" +
        '  order by created_at, id',
    );
    expect(fake.calls[0]?.params).toEqual(['lumio-demo']);
    expect(fake.connects()).toBe(0);
  });

  it('returns an empty list when nothing is pending', async () => {
    const fake = fakeDb([{ rows: [] }]);
    await expect(listPendingRefunds(fake.db, 'lumio-demo')).resolves.toEqual([]);
  });

  it.each([
    ['id', 42],
    ['order_id', 22],
    ['amount_cents', '8900'],
    ['amount_cents', 0],
    ['amount_cents', 1.5],
    ['currency', null],
    ['created_at', '2026-11-25T08:00:00.000Z'],
    ['created_at', new Date('not a date')],
  ])('refuses column %s = %s, naming the column but not the value', async (column, value) => {
    const fake = fakeDb([{ rows: [pendingDbRow({ [column]: value })] }]);
    await expect(listPendingRefunds(fake.db, 'lumio-demo')).rejects.toThrow(
      new Error(`listPendingRefunds: unexpected value in column ${column}`),
    );
  });
});

const CANCELLED_ROW = dbRow({
  status: 'cancelled',
  decision: 'NEEDS_APPROVAL',
  reason_code: 'ABOVE_AUTO_LIMIT',
  amount_cents: 8900,
});

describe('cancelPendingRefund', () => {
  it('changes only the status and writes a decision audit entry in one transaction', async () => {
    const fake = fakeDb([{}, { rows: [CANCELLED_ROW], rowCount: 1 }, { rowCount: 1 }, {}]);
    await expect(cancelPendingRefund(fake.db, { id: ID, storeId: 'lumio-demo' })).resolves.toEqual({
      outcome: 'cancelled',
      row: {
        ...STORED,
        status: 'cancelled',
        decision: 'NEEDS_APPROVAL',
        reasonCode: 'ABOVE_AUTO_LIMIT',
        amountCents: 8900,
      },
    });
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'insert', 'COMMIT']);
    expect(fake.calls.every((c) => c.via === 'client')).toBe(true);
    expect(fake.calls[1]?.sql).toBe(
      'update gateway.action_requests\n' +
        "  set status = 'cancelled'\n" +
        "  where id = $1 and store_id = $2 and action = 'refund' and status = 'pending_approval'\n" +
        '  returning id, action, status, decision, reason_code, amount_cents, currency, store_refund_id',
    );
    expect(fake.calls[1]?.params).toEqual([ID, 'lumio-demo']);
    expect(fake.calls[2]?.sql).toMatch(/^insert into gateway\.audit_log/);
    expect(fake.calls[2]?.params).toEqual([
      ID,
      'decision',
      'request_refund',
      'cancelled',
      'script:cancel-pending',
      '{"step":"cancel-pending"}',
    ]);
    expect(fake.connects()).toBe(1);
    expect(fake.releases).toEqual([undefined]);
  });

  it('no longer pending (or another store) -> not_pending, no audit entry', async () => {
    const fake = fakeDb([{}, { rows: [], rowCount: 0 }, {}]);
    await expect(cancelPendingRefund(fake.db, { id: ID, storeId: 'lumio-demo' })).resolves.toEqual({
      outcome: 'not_pending',
    });
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'COMMIT']);
    expect(fake.releases).toEqual([undefined]);
  });

  it('audit entry not written -> rollback, throws', async () => {
    const fake = fakeDb([{}, { rows: [CANCELLED_ROW], rowCount: 1 }, { rowCount: 0 }, {}]);
    await expect(cancelPendingRefund(fake.db, { id: ID, storeId: 'lumio-demo' })).rejects.toThrow(
      'insertAudit: expected to insert 1 row, inserted 0',
    );
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'insert', 'ROLLBACK']);
  });

  it('a database error is rethrown after a rollback', async () => {
    const error = pgError('23514', undefined);
    const fake = fakeDb([{}, error, {}]);
    await expect(cancelPendingRefund(fake.db, { id: ID, storeId: 'lumio-demo' })).rejects.toBe(error);
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'ROLLBACK']);
    expect(fake.releases).toEqual([undefined]);
  });

  it('the actor of a script cancel is fixed', () => {
    expect(CANCEL_PENDING_ACTOR).toBe('script:cancel-pending');
  });
});

const UPDATED_AT = new Date('2026-12-06T08:00:00.000Z');

function openDbRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID,
    order_id: '20',
    status: 'unknown',
    decision: 'AUTO_APPROVE',
    reason_code: 'WITHIN_AUTO_LIMIT',
    policy_version: '2026-11-24.2+2bbc3f6d69fc',
    amount_cents: 1800,
    currency: 'USD',
    updated_at: UPDATED_AT,
    old: true,
    ...extra,
  };
}

describe('listReconcileCandidates', () => {
  it('reads open unknown/in_progress refunds in one statement: old rows listed, recent ones counted', async () => {
    const other = '2c5f39cb-3fb2-42e3-994e-1127e4ddb538';
    const interrupted = openDbRow({
      id: other,
      order_id: '22',
      status: 'in_progress',
      decision: null,
      reason_code: null,
      policy_version: null,
    });
    const fake = fakeDb([{ rows: [openDbRow(), interrupted, openDbRow({ old: false }), openDbRow({ old: false })] }]);
    const list = await listReconcileCandidates(fake.db, { storeId: 'lumio-demo', minAgeSeconds: 900 });
    expect(list).toEqual({
      candidates: [
        {
          id: ID,
          orderId: '20',
          status: 'unknown',
          decision: 'AUTO_APPROVE',
          reasonCode: 'WITHIN_AUTO_LIMIT',
          policyVersion: '2026-11-24.2+2bbc3f6d69fc',
          amountCents: 1800,
          currency: 'USD',
          updatedAt: UPDATED_AT,
        },
        {
          id: other,
          orderId: '22',
          status: 'in_progress',
          decision: null,
          reasonCode: null,
          policyVersion: null,
          amountCents: 1800,
          currency: 'USD',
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
      'select id, order_id, status, decision, reason_code, policy_version, amount_cents, currency,\n' +
        "  updated_at, updated_at < now() - $2::int * interval '1 second' as old\n" +
        '  from gateway.action_requests\n' +
        "  where store_id = $1 and action = 'refund' and status in ('unknown', 'in_progress', 'approved')\n" +
        '  order by updated_at, id',
    );
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', 900]);
    expect(fake.connects()).toBe(0);
  });

  it('an approved row a person approved but nobody finished (C3) is a candidate too', async () => {
    const approved = openDbRow({
      status: 'approved',
      decision: 'NEEDS_APPROVAL',
      reason_code: 'ABOVE_AUTO_LIMIT',
      amount_cents: 8900,
    });
    const fake = fakeDb([{ rows: [approved] }]);
    const list = await listReconcileCandidates(fake.db, { storeId: 'lumio-demo', minAgeSeconds: 900 });
    expect(list.candidates).toEqual([
      {
        id: ID,
        orderId: '20',
        status: 'approved',
        decision: 'NEEDS_APPROVAL',
        reasonCode: 'ABOVE_AUTO_LIMIT',
        policyVersion: '2026-11-24.2+2bbc3f6d69fc',
        amountCents: 8900,
        currency: 'USD',
        updatedAt: UPDATED_AT,
      },
    ]);
  });

  it('nothing open -> no candidates, recent 0', async () => {
    const fake = fakeDb([{ rows: [] }]);
    await expect(listReconcileCandidates(fake.db, { storeId: 'lumio-demo', minAgeSeconds: 0 })).resolves.toEqual({
      candidates: [],
      recent: 0,
    });
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', 0]);
  });

  it.each([-1, 1.5, Number.NaN, 2 ** 53])('refuses minAgeSeconds %s before any query', async (minAgeSeconds) => {
    const fake = fakeDb([]);
    await expect(listReconcileCandidates(fake.db, { storeId: 'lumio-demo', minAgeSeconds })).rejects.toThrow(
      new Error('listReconcileCandidates: minAgeSeconds must be a non-negative integer'),
    );
    expect(fake.calls).toHaveLength(0);
  });

  it.each([
    ['id', 42],
    ['order_id', 20],
    ['status', 'pending_approval'],
    ['decision', 'MAYBE'],
    ['reason_code', 7],
    ['policy_version', 7],
    ['amount_cents', '1800'],
    ['amount_cents', 0],
    ['amount_cents', 1.5],
    ['currency', null],
    ['updated_at', '2026-12-06T08:00:00.000Z'],
    ['updated_at', new Date('not a date')],
    ['old', 'true'],
  ])('refuses column %s = %s, naming the column but not the value', async (column, value) => {
    const fake = fakeDb([{ rows: [openDbRow({ [column]: value })] }]);
    await expect(listReconcileCandidates(fake.db, { storeId: 'lumio-demo', minAgeSeconds: 900 })).rejects.toThrow(
      new Error(`listReconcileCandidates: unexpected value in column ${column}`),
    );
  });

  it('a recent row is only counted, so its other columns are not checked', async () => {
    const fake = fakeDb([{ rows: [openDbRow({ old: false, status: 'pending_approval' })] }]);
    await expect(listReconcileCandidates(fake.db, { storeId: 'lumio-demo', minAgeSeconds: 900 })).resolves.toEqual({
      candidates: [],
      recent: 1,
    });
  });
});

describe('recordStep with an audit actor (reconcile script)', () => {
  it('writes the given actor instead of copying the request row\'s actor', async () => {
    const succeeded = dbRow({
      status: 'succeeded',
      decision: 'AUTO_APPROVE',
      reason_code: 'WITHIN_AUTO_LIMIT',
      store_refund_id: '41',
    });
    const fake = fakeDb([{}, { rows: [succeeded] }, { rowCount: 1 }, {}]);
    await recordStep(fake.db, {
      id: ID,
      expectedStatus: 'unknown',
      change: {
        status: 'succeeded',
        decision: 'AUTO_APPROVE',
        reasonCode: 'WITHIN_AUTO_LIMIT',
        policyVersion: '2026-11-24.2+2bbc3f6d69fc',
        storeRefundId: '41',
      },
      audit: {
        eventType: 'execution',
        outcome: 'reconciled:found',
        detail: { step: 'reconcile', from: 'unknown', storeAmountCents: 1800 },
        actor: RECONCILE_ACTOR,
      },
    });
    expect(fake.calls.map((c) => c.sql.split(/\s/)[0])).toEqual(['BEGIN', 'update', 'insert', 'COMMIT']);
    expect(fake.calls[1]?.params?.slice(0, 2)).toEqual([ID, 'unknown']);
    expect(fake.calls[2]?.params).toEqual([
      ID,
      'execution',
      'request_refund',
      'reconciled:found',
      'script:reconcile',
      '{"step":"reconcile","from":"unknown","storeAmountCents":1800}',
    ]);
  });

  it('the actor of a reconcile change is fixed', () => {
    expect(RECONCILE_ACTOR).toBe('script:reconcile');
  });
});

describe('REFUND_TOOL', () => {
  it('is the MCP tool name', () => {
    expect(REFUND_TOOL).toBe('request_refund');
  });
});