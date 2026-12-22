import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  APPROVALS_ACTOR,
  APPROVALS_LOCK_CLASS,
  approvalRowFromDb,
  decide,
  expireDue,
  FINAL_STATUSES,
  listFinalMessages,
  listToPost,
  readRequest,
  recordNotApprover,
  saveMessage,
  slackActor,
  tryLockStore,
  type DecideRequest,
} from '../src/db/approvals.js';
import type { RequestsDb } from '../src/db/refundRequests.js';

// No database here: a fake pool records every query. The SQL itself runs against a real Postgres as
// gateway_approver in test/approvals.db.test.ts (only with GATEWAY_DB_TEST=1).

type Call = { via: 'pool' | 'client'; sql: string; params: unknown[] | undefined };
type Answer = { rows?: Record<string, unknown>[]; rowCount?: number } | Error;

function fakeDb(answers: Answer[]) {
  const calls: Call[] = [];
  const releases: unknown[] = [];
  const clients: EventEmitter[] = [];
  const query = (via: Call['via']) => async (sql: string, params?: unknown[]) => {
    calls.push({ via, sql, params });
    const answer = answers.shift();
    if (answer === undefined) {
      throw new Error(`fakeDb: no answer left for: ${sql}`);
    }
    if (answer instanceof Error) {
      throw answer;
    }
    const rows = answer.rows ?? [];
    return { rows, rowCount: answer.rowCount ?? rows.length };
  };
  const db = {
    query: query('pool'),
    connect: async () => {
      // A real PoolClient is an EventEmitter ("error", "end"): tryLockStore listens on it.
      const client = Object.assign(new EventEmitter(), {
        query: query('client'),
        release: (destroy?: unknown) => releases.push(destroy),
      });
      clients.push(client);
      return client;
    },
  } as unknown as RequestsDb;
  const sqls = () => calls.map((call) => call.sql.replace(/\s+/g, ' ').trim());
  return { db, calls, releases, clients, sqls };
}

const ID = 'f6393d45-808f-45f8-96b6-be02b28e3689';
const EXPIRES = new Date('2026-12-18T09:05:00Z');

function record(change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID,
    action: 'refund',
    store_id: 'lumio-demo',
    order_id: '22',
    amount_cents: 8900,
    currency: 'USD',
    status: 'pending_approval',
    decision: 'NEEDS_APPROVAL',
    reason_code: 'ABOVE_AUTO_LIMIT',
    policy_version: '2026-12-17.1+aaaaaaaaaaaa',
    store_refund_id: null,
    approver: null,
    expires_at: EXPIRES,
    slack_channel: null,
    slack_message_ts: null,
    ...change,
  };
}

const ROW = {
  id: ID,
  storeId: 'lumio-demo',
  orderId: '22',
  amountCents: 8900,
  currency: 'USD',
  status: 'pending_approval',
  decision: 'NEEDS_APPROVAL',
  reasonCode: 'ABOVE_AUTO_LIMIT',
  policyVersion: '2026-12-17.1+aaaaaaaaaaaa',
  storeRefundId: null,
  approver: null,
  expiresAt: EXPIRES,
  slackChannel: null,
  slackMessageTs: null,
};

const CLICK: DecideRequest = {
  id: ID,
  storeId: 'lumio-demo',
  decision: 'approve',
  approver: 'U0BB2S2Q456',
  channel: 'C0CSZHM2K1N',
  messageTs: '1797491738.218199',
};

describe('approvalRowFromDb', () => {
  it('maps every column (frozen)', () => {
    const row = approvalRowFromDb(record());
    expect(row).toEqual(ROW);
    expect(Object.isFrozen(row)).toBe(true);
  });

  it('accepts a decided row with a message', () => {
    const row = approvalRowFromDb(
      record({ status: 'approved', approver: 'U0BB2S2Q456', slack_channel: 'C1', slack_message_ts: '1.2' }),
    );
    expect(row).toMatchObject({
      status: 'approved',
      approver: 'U0BB2S2Q456',
      slackChannel: 'C1',
      slackMessageTs: '1.2',
    });
  });

  it.each([
    ['id', { id: ID.toUpperCase() }],
    ['id', { id: 7 }],
    ['action', { action: 'cancel' }],
    ['store_id', { store_id: null }],
    ['order_id', { order_id: 22 }],
    ['amount_cents', { amount_cents: '8900' }],
    ['amount_cents', { amount_cents: 0 }],
    ['amount_cents', { amount_cents: 1.5 }],
    ['currency', { currency: null }],
    ['status', { status: 'waiting' }],
    ['decision', { decision: 'MAYBE' }],
    ['reason_code', { reason_code: 1 }],
    ['policy_version', { policy_version: 1 }],
    ['store_refund_id', { store_refund_id: 39 }],
    ['approver', { approver: 5 }],
    ['expires_at', { expires_at: '2026-12-18' }],
    ['expires_at', { expires_at: new Date(Number.NaN) }],
    ['slack_channel', { slack_channel: 5, slack_message_ts: '1.2' }],
    ['slack_message_ts', { slack_message_ts: 1.2, slack_channel: 'C1' }],
    ['slack_message_ts', { slack_channel: 'C1' }],
    ['slack_message_ts', { slack_message_ts: '1.2' }],
  ])('throws on an unexpected %s, naming the column but never the value', (column, change) => {
    const call = () => approvalRowFromDb(record(change));
    expect(call).toThrow(`approvalRowFromDb: unexpected value in column ${column}`);
  });

  it('accepts null decision, reason, policy version and expiry', () => {
    const nulls = { decision: null, reason_code: null, policy_version: null, expires_at: null };
    const row = approvalRowFromDb(record(nulls));
    expect(row).toMatchObject({ decision: null, reasonCode: null, policyVersion: null, expiresAt: null });
  });
});

describe('input checks happen before any query', () => {
  const LIMIT = 'limit must be a whole number from 1 to 100';
  const UUID_TEXT = 'the request id must be a lowercase UUID';
  const MESSAGE = { id: ID, storeId: 's', channel: 'C0CSZHM2K1N', messageTs: '1797491738.218199' };
  it.each([
    ['listToPost limit 0', (db: RequestsDb) => listToPost(db, { storeId: 's', limit: 0 }), `listToPost: ${LIMIT}`],
    [
      'listToPost limit 101',
      (db: RequestsDb) => listToPost(db, { storeId: 's', limit: 101 }),
      `listToPost: ${LIMIT}`,
    ],
    [
      'listToPost limit 1.5',
      (db: RequestsDb) => listToPost(db, { storeId: 's', limit: 1.5 }),
      `listToPost: ${LIMIT}`,
    ],
    ['expireDue limit 0', (db: RequestsDb) => expireDue(db, { storeId: 's', limit: 0 }), `expireDue: ${LIMIT}`],
    ['expireDue limit 101', (db: RequestsDb) => expireDue(db, { storeId: 's', limit: 101 }), `expireDue: ${LIMIT}`],
    ['saveMessage bad id', (db: RequestsDb) => saveMessage(db, { ...MESSAGE, id: 'x' }), `saveMessage: ${UUID_TEXT}`],
    [
      'saveMessage DM channel',
      (db: RequestsDb) => saveMessage(db, { ...MESSAGE, channel: 'D0CSZHM2K1N' }),
      'saveMessage: not a Slack channel ID',
    ],
    [
      'saveMessage ts without fraction',
      (db: RequestsDb) => saveMessage(db, { ...MESSAGE, messageTs: '1797491738' }),
      'saveMessage: not a Slack message timestamp',
    ],
    ['decide bad id', (db: RequestsDb) => decide(db, { ...CLICK, id: 'x' }), `decide: ${UUID_TEXT}`],
    [
      'decide bot as approver',
      (db: RequestsDb) => decide(db, { ...CLICK, approver: 'B0CSZPAE6GG' }),
      'decide: the approver must be a Slack member ID',
    ],
    [
      'decide bad channel',
      (db: RequestsDb) => decide(db, { ...CLICK, channel: 'x' }),
      'decide: not a Slack channel ID',
    ],
    [
      'decide bad ts',
      (db: RequestsDb) => decide(db, { ...CLICK, messageTs: 'x' }),
      'decide: not a Slack message timestamp',
    ],
    [
      'readRequest bad id',
      (db: RequestsDb) => readRequest(db, { id: 'x', storeId: 's' }),
      `readRequest: ${UUID_TEXT}`,
    ],
    [
      'recordNotApprover bad id',
      (db: RequestsDb) => recordNotApprover(db, { requestId: 'x', storeId: 's', userId: 'U0NOTALLOWED' }),
      `recordNotApprover: ${UUID_TEXT}`,
    ],
    [
      'recordNotApprover bad user',
      (db: RequestsDb) => recordNotApprover(db, { requestId: ID, storeId: 's', userId: 'U1' }),
      'recordNotApprover: the user must be a Slack member ID',
    ],
  ])('%s', async (_name, call, message) => {
    const fake = fakeDb([]);
    await expect(call(fake.db)).rejects.toThrow(message);
    expect(fake.calls).toEqual([]);
  });
});

describe('listToPost and saveMessage', () => {
  it('passes store and limit, returns rows and the database clock', async () => {
    const dbNow = new Date('2026-12-17T09:00:00Z');
    const fake = fakeDb([{ rows: [{ ...record(), db_now: dbNow }] }]);
    expect(await listToPost(fake.db, { storeId: 'lumio-demo', limit: 10 })).toEqual({ rows: [ROW], dbNow });
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', 10]);
    expect(fake.sqls()[0]).toContain(
      "status = 'pending_approval' and slack_message_ts is null and expires_at > now()",
    );
    expect(fake.sqls()[0]).toContain('order by created_at, id limit $2');
  });

  it('an empty list has no clock reading; a broken clock value throws', async () => {
    const empty = fakeDb([{ rows: [] }]);
    expect(await listToPost(empty.db, { storeId: 's', limit: 1 })).toEqual({ rows: [], dbNow: null });
    const broken = fakeDb([{ rows: [{ ...record(), db_now: 'now' }] }]);
    await expect(listToPost(broken.db, { storeId: 's', limit: 1 })).rejects.toThrow('column db_now');
  });

  it('saveMessage: true only when exactly one row was updated', async () => {
    const message = { id: ID, storeId: 'lumio-demo', channel: 'C0CSZHM2K1N', messageTs: '1797491738.218199' };
    const saved = fakeDb([{ rowCount: 1 }]);
    expect(await saveMessage(saved.db, message)).toBe(true);
    expect(saved.calls[0]?.params).toEqual([ID, 'lumio-demo', 'C0CSZHM2K1N', '1797491738.218199']);
    expect(saved.sqls()[0]).toContain("status = 'pending_approval' and slack_message_ts is null");
    expect(await saveMessage(fakeDb([{ rowCount: 0 }]).db, message)).toBe(false);
  });
});

describe('decide', () => {
  it('decided: BEGIN, update, audit (approval, slack actor, click detail), COMMIT', async () => {
    const fake = fakeDb([
      {},
      { rows: [record({ status: 'approved', approver: 'U0BB2S2Q456' })], rowCount: 1 },
      { rowCount: 1 },
      {},
    ]);
    const result = await decide(fake.db, CLICK);
    expect(result).toEqual({ outcome: 'decided', row: { ...ROW, status: 'approved', approver: 'U0BB2S2Q456' } });
    expect(fake.sqls()[0]).toBe('BEGIN');
    expect(fake.calls[1]?.params).toEqual([
      ID,
      'lumio-demo',
      'approved',
      'U0BB2S2Q456',
      'C0CSZHM2K1N',
      '1797491738.218199',
    ]);
    // The clicked message is checked in the update itself, not before or after it.
    expect(fake.sqls()[1]).toContain(
      "status = 'pending_approval' and expires_at > now() and slack_channel = $5 and slack_message_ts = $6 returning",
    );
    expect(fake.calls[2]?.params).toEqual([
      ID,
      'approval',
      'request_refund',
      'approved',
      'slack:U0BB2S2Q456',
      JSON.stringify({ channel: 'C0CSZHM2K1N', messageTs: '1797491738.218199' }),
    ]);
    expect(fake.sqls()[3]).toBe('COMMIT');
    expect(fake.calls.every((call) => call.via === 'client')).toBe(true);
  });

  it('deny writes status denied', async () => {
    const fake = fakeDb([{}, { rows: [record({ status: 'denied', approver: 'U0BB2S2Q456' })] }, { rowCount: 1 }, {}]);
    await decide(fake.db, { ...CLICK, decision: 'deny' });
    expect(fake.calls[1]?.params?.[2]).toBe('denied');
    expect(fake.calls[2]?.params?.[3]).toBe('denied');
  });

  it('not_open: reads the current row (with pastExpiry), no audit', async () => {
    const fake = fakeDb([
      {},
      { rows: [], rowCount: 0 },
      { rows: [{ ...record({ status: 'denied', approver: 'U0BB2S2Q456' }), past_expiry: false }] },
      {},
    ]);
    expect(await decide(fake.db, CLICK)).toEqual({
      outcome: 'not_open',
      row: { ...ROW, status: 'denied', approver: 'U0BB2S2Q456' },
      pastExpiry: false,
    });
    expect(fake.sqls()[2]).toContain('expires_at <= now()) as past_expiry');
    expect(fake.sqls()).toHaveLength(4);
    expect(fake.sqls()[3]).toBe('COMMIT');
  });

  it('pastExpiry true is passed on; a missing pastExpiry is a bug', async () => {
    const past = fakeDb([{}, { rowCount: 0 }, { rows: [{ ...record(), past_expiry: true }] }, {}]);
    expect(await decide(past.db, CLICK)).toMatchObject({ outcome: 'not_open', pastExpiry: true });
    const broken = fakeDb([{}, { rowCount: 0 }, { rows: [record()] }, {}]);
    await expect(decide(broken.db, CLICK)).rejects.toThrow('column past_expiry');
  });

  it('not_found when the request is not there', async () => {
    const fake = fakeDb([{}, { rowCount: 0 }, { rows: [], rowCount: 0 }, {}]);
    expect(await decide(fake.db, CLICK)).toEqual({ outcome: 'not_found' });
  });

  it('a failed audit entry rolls the decision back', async () => {
    const approved = record({ status: 'approved', approver: 'U0BB2S2Q456' });
    const fake = fakeDb([{}, { rows: [approved] }, { rowCount: 0 }, {}]);
    await expect(decide(fake.db, CLICK)).rejects.toThrow('insertAudit');
    expect(fake.sqls().at(-1)).toBe('ROLLBACK');
  });
});

describe('readRequest and recordNotApprover', () => {
  it('readRequest: the row, or null', async () => {
    const fake = fakeDb([{ rows: [{ ...record(), past_expiry: false }] }, { rows: [], rowCount: 0 }]);
    expect(await readRequest(fake.db, { id: ID, storeId: 'lumio-demo' })).toEqual(ROW);
    expect(fake.calls[0]?.params).toEqual([ID, 'lumio-demo']);
    expect(fake.sqls()[0]).toContain("where id = $1 and store_id = $2 and action = 'refund'");
    expect(await readRequest(fake.db, { id: ID, storeId: 'lumio-demo' })).toBeNull();
  });

  it('recordNotApprover: refusal NOT_APPROVER with the slack actor; false when nothing was written', async () => {
    const fake = fakeDb([{ rowCount: 1 }, { rowCount: 0 }]);
    const refusal = { requestId: ID, storeId: 'lumio-demo', userId: 'U0NOTALLOWED' };
    expect(await recordNotApprover(fake.db, refusal)).toBe(true);
    expect(fake.calls[0]?.params).toEqual([ID, 'lumio-demo', 'request_refund', 'slack:U0NOTALLOWED']);
    expect(fake.sqls()[0]).toContain("'refusal', $3, store_id, order_id, 'NOT_APPROVER', $4, '{}'::jsonb");
    expect(fake.sqls()[0]).toContain("where id = $1 and store_id = $2 and action = 'refund'");
    expect(await recordNotApprover(fake.db, refusal)).toBe(false);
  });

  it('the lock class is our own (the migration runner locks 7340001)', () => {
    expect(APPROVALS_LOCK_CLASS).toBe(7_340_002);
  });

  it('actors', () => {
    expect(APPROVALS_ACTOR).toBe('approvals');
    expect(slackActor('U0BB2S2Q456')).toBe('slack:U0BB2S2Q456');
  });
});

describe('expireDue', () => {
  it('nothing due: one update, no audit, COMMIT', async () => {
    const fake = fakeDb([{}, { rows: [], rowCount: 0 }, {}]);
    expect(await expireDue(fake.db, { storeId: 'lumio-demo', limit: 50 })).toEqual([]);
    expect(fake.sqls()).toEqual(['BEGIN', expect.stringContaining("set status = 'expired'"), 'COMMIT']);
    expect(fake.calls[1]?.params).toEqual(['lumio-demo', 50]);
    expect(fake.sqls()[1]).toContain("status = 'pending_approval' and expires_at <= now()");
  });

  it('expired rows get one audit entry each (approval / expired / approvals)', async () => {
    const other = '0b1c2d3e-4f50-4612-8a7b-8c9d0e1f2a3b';
    const fake = fakeDb([
      {},
      { rows: [record({ status: 'expired' }), record({ id: other, status: 'expired' })] },
      { rowCount: 2 },
      {},
    ]);
    const rows = await expireDue(fake.db, { storeId: 'lumio-demo', limit: 50 });
    expect(rows.map((row) => row.id)).toEqual([ID, other]);
    expect(fake.calls[2]?.params).toEqual([[ID, other], 'request_refund', 'approvals']);
    expect(fake.sqls()[2]).toContain("'expired', store_refund_id, $3, '{}'::jsonb");
  });

  it('a missing audit entry rolls everything back', async () => {
    const fake = fakeDb([{}, { rows: [record({ status: 'expired' })] }, { rowCount: 0 }, {}]);
    await expect(expireDue(fake.db, { storeId: 'lumio-demo', limit: 50 })).rejects.toThrow(
      'expireDue: expected 1 audit rows, inserted 0',
    );
    expect(fake.sqls().at(-1)).toBe('ROLLBACK');
  });
});

describe('listFinalMessages', () => {
  it('reads this store\'s requests with a message and a final status, changed recently, oldest first', async () => {
    const fake = fakeDb([
      {
        rows: [
          record({
            status: 'denied',
            approver: 'U0BB2S2Q456',
            slack_channel: 'C0CSZHM2K1N',
            slack_message_ts: '1797491738.000100',
          }),
        ],
      },
    ]);
    const rows = await listFinalMessages(fake.db, { storeId: 'lumio-demo', withinHours: 48, limit: 20 });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('denied');
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', 48, 20, 0]); // no offset given: the first page
    expect(fake.calls[0]?.via).toBe('pool');
    const sql = fake.sqls()[0];
    expect(sql).toContain("where store_id = $1 and action = 'refund' and slack_message_ts is not null");
    expect(sql).toContain(
      "and status in ('succeeded', 'rejected', 'failed', 'unknown', 'denied', 'expired', 'cancelled')",
    );
    expect(sql).toContain('and updated_at > now() - make_interval(hours => $2::int)');
    expect(sql).toContain('order by updated_at, id limit $3 offset $4');
  });

  it('the final statuses: everything after a decision except approved (its refund is still running)', () => {
    expect([...FINAL_STATUSES]).toEqual([
      'succeeded',
      'rejected',
      'failed',
      'unknown',
      'denied',
      'expired',
      'cancelled',
    ]);
  });

  it.each([
    [{ withinHours: 0, limit: 20 }, 'listFinalMessages (withinHours): limit must be a whole number from 1 to 168'],
    [{ withinHours: 169, limit: 20 }, 'listFinalMessages (withinHours): limit must be a whole number from 1 to 168'],
    [{ withinHours: 1.5, limit: 20 }, 'listFinalMessages (withinHours): limit must be a whole number from 1 to 168'],
    [{ withinHours: 48, limit: 0 }, 'listFinalMessages: limit must be a whole number from 1 to 100'],
    [{ withinHours: 48, limit: 101 }, 'listFinalMessages: limit must be a whole number from 1 to 100'],
    [{ withinHours: 48, limit: 50, offset: -1 }, 'listFinalMessages: offset must be a non-negative whole number'],
    [{ withinHours: 48, limit: 50, offset: 0.5 }, 'listFinalMessages: offset must be a non-negative whole number'],
  ])('refuses %o before any query', async (options, message) => {
    const fake = fakeDb([]);
    await expect(listFinalMessages(fake.db, { storeId: 'lumio-demo', ...options })).rejects.toThrow(
      new Error(message),
    );
    expect(fake.calls).toEqual([]);
  });

  it('accepts the edges 1 and 168 hours, and passes the offset on', async () => {
    const fake = fakeDb([{ rows: [] }, { rows: [] }]);
    await listFinalMessages(fake.db, { storeId: 'lumio-demo', withinHours: 1, limit: 1 });
    await listFinalMessages(fake.db, { storeId: 'lumio-demo', withinHours: 168, limit: 100, offset: 300 });
    expect(fake.calls.map((call) => call.params)).toEqual([
      ['lumio-demo', 1, 1, 0],
      ['lumio-demo', 168, 100, 300],
    ]);
  });
});

describe('tryLockStore', () => {
  const never = (error: Error) => {
    throw new Error(`onLost must not be called (${error.message})`);
  };

  it('locked: keeps the connection until release, then unlocks and returns it (once)', async () => {
    const fake = fakeDb([{ rows: [{ locked: true }] }, { rows: [{ pg_advisory_unlock: true }] }]);
    const lock = await tryLockStore(fake.db, 'lumio-demo', never);
    expect(lock).not.toBeNull();
    expect(fake.calls[0]?.params).toEqual([APPROVALS_LOCK_CLASS, 'lumio-demo']);
    expect(fake.sqls()[0]).toBe('select pg_try_advisory_lock($1::int, hashtext($2)) as locked');
    expect(fake.releases).toEqual([]);
    expect(fake.clients[0]?.listenerCount('error')).toBe(1);
    expect(fake.clients[0]?.listenerCount('end')).toBe(1);
    await lock?.release();
    await lock?.release();
    expect(fake.sqls()[1]).toBe('select pg_advisory_unlock($1::int, hashtext($2))');
    expect(fake.calls).toHaveLength(2);
    expect(fake.releases).toEqual([undefined]);
    // The connection goes back to the pool without the lock's listeners.
    expect(fake.clients[0]?.listenerCount('error')).toBe(0);
    expect(fake.clients[0]?.listenerCount('end')).toBe(0);
  });

  it('not locked: returns the connection at once and answers null', async () => {
    const fake = fakeDb([{ rows: [{ locked: false }] }]);
    expect(await tryLockStore(fake.db, 'lumio-demo', never)).toBeNull();
    expect(fake.releases).toEqual([undefined]);
    expect(fake.clients[0]?.listenerCount('error')).toBe(0);
  });

  it('a failing lock query destroys the connection and throws', async () => {
    const fake = fakeDb([new Error('connection lost')]);
    await expect(tryLockStore(fake.db, 'lumio-demo', never)).rejects.toThrow('connection lost');
    expect(fake.releases).toHaveLength(1);
    expect(fake.releases[0]).toBeInstanceOf(Error);
  });

  it('a failing unlock destroys the connection (that frees the lock too) and does not throw', async () => {
    const fake = fakeDb([{ rows: [{ locked: true }] }, new Error('connection lost')]);
    const lock = await tryLockStore(fake.db, 'lumio-demo', never);
    await expect(lock?.release()).resolves.toBeUndefined();
    expect(fake.releases[0]).toBeInstanceOf(Error);
    // Destroyed, never reused: the listener stays and swallows a late error.
    fake.clients[0]?.emit('error', new Error('late'));
  });

  it('an error on the connection during release is not a lost lock', async () => {
    const fake = fakeDb([{ rows: [{ locked: true }] }, { rows: [{ pg_advisory_unlock: true }] }]);
    const lost: Error[] = [];
    const lock = await tryLockStore(fake.db, 'lumio-demo', (error) => lost.push(error));
    const releasing = lock?.release();
    fake.clients[0]?.emit('error', new Error('closing'));
    await releasing;
    expect(lost).toEqual([]);
  });

  it('a broken lock connection: onLost once with the error, connection destroyed, release does nothing', async () => {
    const fake = fakeDb([{ rows: [{ locked: true }] }]);
    const lost: Error[] = [];
    const lock = await tryLockStore(fake.db, 'lumio-demo', (error) => lost.push(error));
    const broken = new Error('terminating connection due to administrator command');
    fake.clients[0]?.emit('error', broken);
    fake.clients[0]?.emit('end');
    fake.clients[0]?.emit('error', new Error('again'));
    expect(lost).toEqual([broken]);
    expect(fake.releases).toEqual([broken]);
    await lock?.release();
    expect(fake.calls).toHaveLength(1); // no unlock query on a dead connection
    expect(fake.releases).toHaveLength(1);
  });

  it('a connection that just ends is a lost lock too', async () => {
    const fake = fakeDb([{ rows: [{ locked: true }] }]);
    const lost: Error[] = [];
    await tryLockStore(fake.db, 'lumio-demo', (error) => lost.push(error));
    fake.clients[0]?.emit('end');
    expect(lost.map((error) => error.message)).toEqual(['the lock connection closed']);
    expect(fake.releases).toHaveLength(1);
    expect(fake.releases[0]).toBe(lost[0]);
  });
});