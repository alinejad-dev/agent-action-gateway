import { describe, expect, it } from 'vitest';
import { NOT_APPROVER_TEXT } from '../src/approvals/click.js';
import {
  EXPIRED_TEXT,
  handleClick,
  housekeepingRound,
  NOT_READY_TEXT,
  OTHER_MESSAGE_TEXT,
  postRound,
  UNKNOWN_REQUEST_TEXT,
  type ProcessDeps,
} from '../src/approvals/process.js';
import type { ApprovalRow } from '../src/db/approvals.js';
import type { OrderSnapshot } from '../src/store/adapter.js';
import { StoreError } from '../src/store/errors.js';
import {
  ALI,
  clickPayload,
  deliveredOrder,
  memoryDb,
  memorySlack,
  memoryStore,
  pendingRow,
  POLICY,
  processDeps,
  RESPONSE_URL,
  SECOND_APPROVER,
  STRANGER,
} from './approvalFakes.js';

// Attacks on the approval process: what a wrong, forged, repeated or badly timed click can reach. The rule for all of
// them: money moves at most once, only for the request a listed approver saw, and only if the order still allows it.
// The database's own guards (trigger, roles, races) are attacked in the *.db.test.ts files.

const A = 'f6393d45-808f-45f8-96b6-be02b28e3689'; // order 22, 89.00
const B = '0b5a4c1e-2d3f-4a5b-8c6d-7e8f90a1b2c3'; // order 30, 500.00
const FOREIGN = '11111111-2222-4333-8444-555555555555'; // a request of another store

async function world(change: Partial<ProcessDeps> = {}, rows: ApprovalRow[] = []) {
  const db = memoryDb([
    pendingRow({ id: A, orderId: '22' }),
    pendingRow({ id: B, orderId: '30', amountCents: 50_000 }),
    pendingRow({ id: FOREIGN, orderId: '22', storeId: 'other-store' }),
    ...rows,
  ]);
  const slack = memorySlack();
  const store = memoryStore([deliveredOrder('22'), deliveredOrder('30', { totalCents: 50_000 })]);
  const { deps, logs } = processDeps({ db: db.db, slack: slack.slack, adapter: store.adapter }, change);
  expect(await postRound(deps)).toBe(2); // A and B are posted, never the other store's request
  const ts = (id: string) => db.row(id).slackMessageTs;
  const click = (id: string, options: { action?: string; user?: string; ts?: string | null } = {}) =>
    clickPayload({ id, ts: ts(id), ...options });
  return { db, slack, store, deps, logs, ts, click };
}

describe('forged clicks change nothing', () => {
  const cases: [string, (good: Record<string, unknown>) => unknown][] = [
    ['another workspace', (p) => ({ ...p, team: { id: 'T0ATTACKER1' } })],
    ['another channel', (p) => ({ ...p, channel: { id: 'C0ATTACKER1' } })],
    ['no workspace', (p) => ({ ...p, team: undefined })],
    ['another payload type', (p) => ({ ...p, type: 'view_submission' })],
    ['an unknown action', (p) => ({ ...p, actions: [{ action_id: 'approve_all', value: A }] })],
    ['an action id with a space', (p) => ({ ...p, actions: [{ action_id: 'approve_refund ', value: A }] })],
    ['two actions in one payload', (p) => ({ ...p, actions: [0, 1].map(() => ({ action_id: 'approve_refund', value: A })) })],
    ['SQL in the request id', (p) => ({ ...p, actions: [{ action_id: 'approve_refund', value: `${A}' or '1'='1` }] })],
    ['a newline after the request id', (p) => ({ ...p, actions: [{ action_id: 'approve_refund', value: `${A}\n` }] })],
    ['an upper-case request id', (p) => ({ ...p, actions: [{ action_id: 'approve_refund', value: A.toUpperCase() }] })],
    ['a list of request ids', (p) => ({ ...p, actions: [{ action_id: 'approve_refund', value: [A, B] }] })],
    ['no user', (p) => ({ ...p, user: undefined })],
    ['a list of users that holds an approver', (p) => ({ ...p, user: { id: [ALI] } })],
    ['the approver in lower case', (p) => ({ ...p, user: { id: ALI.toLowerCase() } })],
    ['the approver plus a newline', (p) => ({ ...p, user: { id: `${ALI}\n` } })],
    ['a broken message id', (p) => ({ ...p, container: { message_ts: '1797491800.000001; drop' } })],
    ['null', () => null],
    ['a string', () => 'approve_refund'],
  ];

  it.each(cases)('%s: no database query, no refund, no answer', async (_name, forge) => {
    const w = await world();
    const before = w.db.queries();
    await handleClick(w.deps, forge(w.click(A)));
    expect(w.db.queries()).toBe(before);
    expect(w.store.refunds).toEqual([]);
    expect(w.slack.answers).toEqual([]);
    expect(w.db.row(A).status).toBe('pending_approval');
  });

  it('a forged value never reaches the log', async () => {
    const w = await world();
    const evil = 'x\n[approvals] request approved';
    await handleClick(w.deps, clickPayload({ id: evil, ts: w.ts(A) }));
    await handleClick(w.deps, clickPayload({ id: A, ts: w.ts(A), user: evil }));
    await handleClick(w.deps, clickPayload({ id: A, ts: w.ts(A), action: evil }));
    expect(w.logs.join('|')).not.toContain('request approved');
    expect(w.logs.every((line) => !line.includes('\n'))).toBe(true);
  });

  it('extra fields with another amount, order or approver are ignored: only the stored row counts', async () => {
    const w = await world();
    const forged = {
      ...w.click(A),
      amount: 999_999,
      approver: STRANGER,
      order_id: '30',
      message: { text: 'Refund needs approval: order 30, 9999.99 USD' },
      state: { values: { amount: { value: '9999.99' } } },
    };
    await handleClick(w.deps, forged);
    expect(w.store.refunds).toEqual([{ orderId: '22', amountCents: 8900, requestId: A }]);
    expect(w.db.row(A).approver).toBe(ALI);
  });

  it.each([
    'http://hooks.slack.com/actions/1',
    'https://hooks.slack.com.attacker.example/actions/1',
    'https://hooks.slack.com@attacker.example/actions/1',
    'https://attacker.example/?u=https://hooks.slack.com/',
    'https://hooks.slack.com:8443/actions/1',
    'http://169.254.169.254/latest/meta-data',
  ])('the answer never goes to %s', async (url) => {
    const w = await world();
    await handleClick(w.deps, { ...w.click(A, { action: 'deny_refund' }), response_url: url });
    expect(w.db.row(A).status).toBe('denied'); // the click itself is valid
    expect(w.slack.answers).toEqual([]);
  });
});

describe('someone who is not an approver', () => {
  it('twenty clicks: every one refused and audited, nothing decided', async () => {
    const w = await world();
    for (let i = 0; i < 20; i += 1) {
      await handleClick(w.deps, w.click(A, { user: STRANGER, action: i % 2 === 0 ? 'approve_refund' : 'deny_refund' }));
    }
    expect(w.db.row(A)).toMatchObject({ status: 'pending_approval', approver: null });
    expect(w.store.refunds).toEqual([]);
    expect(w.db.audit).toHaveLength(20);
    expect(new Set(w.db.audit.map((e) => `${e.event} ${e.outcome} ${e.actor}`))).toEqual(
      new Set([`refusal NOT_APPROVER slack:${STRANGER}`]),
    );
    expect(new Set(w.slack.answers.map((a) => a.text))).toEqual(new Set([NOT_APPROVER_TEXT]));
  });

  it('using an approver\'s name does not help: only the member id counts', async () => {
    const w = await world();
    const user = { id: STRANGER, name: ALI, username: ALI, real_id: ALI };
    await handleClick(w.deps, { ...w.click(A), user });
    expect(w.db.row(A).status).toBe('pending_approval');
    expect(w.store.refunds).toEqual([]);
  });

  it('cannot reopen or repeat a decided request', async () => {
    const w = await world();
    await handleClick(w.deps, w.click(A, { action: 'deny_refund' }));
    await handleClick(w.deps, w.click(A, { user: STRANGER }));
    expect(w.db.row(A)).toMatchObject({ status: 'denied', approver: ALI });
    expect(w.store.refunds).toEqual([]);
  });
});

describe('replayed and simultaneous clicks', () => {
  it('the same Approve payload five times in a row: one refund, one approval entry', async () => {
    const w = await world();
    const payload = w.click(A);
    for (let i = 0; i < 5; i += 1) await handleClick(w.deps, payload);
    expect(w.store.refunds).toHaveLength(1);
    expect(w.db.audit.filter((e) => e.event === 'approval')).toHaveLength(1);
    expect(w.db.row(A).status).toBe('succeeded');
  });

  it('ten clicks at once, Approve and Deny, two approvers: one decision', async () => {
    const w = await world();
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        handleClick(
          w.deps,
          w.click(A, { action: i % 2 === 0 ? 'approve_refund' : 'deny_refund', user: i < 5 ? ALI : SECOND_APPROVER }),
        ),
      ),
    );
    expect(w.db.audit.filter((e) => e.event === 'approval')).toHaveLength(1);
    expect(w.store.refunds).toHaveLength(w.db.row(A).status === 'succeeded' ? 1 : 0);
  });

  it.each([
    ['deny_refund', 'approve_refund', 'denied', 0],
    ['approve_refund', 'deny_refund', 'succeeded', 1],
  ])('%s, then %s by another approver: the first decision stays', async (first, second, status, refunds) => {
    const w = await world();
    await handleClick(w.deps, w.click(A, { action: first }));
    await handleClick(w.deps, w.click(A, { action: second, user: SECOND_APPROVER }));
    expect(w.db.row(A)).toMatchObject({ status, approver: ALI });
    expect(w.store.refunds).toHaveLength(refunds);
    expect(w.slack.answers.at(-1)?.text).toMatch(/^Already decided\./);
  });

  it('Approve again after the process stopped mid-refund: never a second try (reconciliation settles it)', async () => {
    const w = await world();
    const orders = new Map(w.store.orders);
    w.store.orders.clear(); // the read fails with an unexpected error: the request stays approved
    await handleClick(w.deps, w.click(A));
    expect(w.db.row(A).status).toBe('approved');
    for (const [id, order] of orders) w.store.orders.set(id, order);
    await handleClick(w.deps, w.click(A));
    await handleClick(w.deps, w.click(A, { user: SECOND_APPROVER }));
    expect(w.db.row(A).status).toBe('approved');
    expect(w.store.refunds).toEqual([]);
  });

  it('after the expiry, and after the expiry round: nothing is refunded', async () => {
    const w = await world();
    w.db.pastExpiry.add(A);
    await handleClick(w.deps, w.click(A));
    expect(w.slack.answers.at(-1)?.text).toBe(EXPIRED_TEXT);
    await housekeepingRound(w.deps);
    await handleClick(w.deps, w.click(A));
    expect(w.db.row(A)).toMatchObject({ status: 'expired', approver: null });
    expect(w.store.refunds).toEqual([]);
  });

  it('after an operator cancelled it: nothing is refunded', async () => {
    const w = await world();
    w.db.table.set(A, { ...w.db.row(A), status: 'cancelled' });
    await handleClick(w.deps, w.click(A));
    expect(w.db.row(A)).toMatchObject({ status: 'cancelled', approver: null });
    expect(w.store.refunds).toEqual([]);
  });
});

describe('a request id that does not belong to the clicked message or store', () => {
  it('a request of another store: unknown, unchanged, and a stranger leaves no audit entry there', async () => {
    const w = await world();
    await handleClick(w.deps, clickPayload({ id: FOREIGN, ts: w.ts(A) }));
    expect(w.slack.answers.at(-1)?.text).toBe(UNKNOWN_REQUEST_TEXT);
    await handleClick(w.deps, clickPayload({ id: FOREIGN, ts: w.ts(A), user: STRANGER }));
    expect(w.db.row(FOREIGN)).toMatchObject({ status: 'pending_approval', approver: null });
    expect(w.db.audit).toEqual([]);
    expect(w.store.refunds).toEqual([]);
  });

  it('the 500.00 request\'s id on the 89.00 message: the approver did not see it, so it is not approved', async () => {
    const w = await world();
    const before = [w.slack.message(w.ts(A)), w.slack.message(w.ts(B))];
    for (const action of ['approve_refund', 'deny_refund']) {
      await handleClick(w.deps, clickPayload({ id: B, ts: w.ts(A), action }));
    }
    expect(w.store.refunds).toEqual([]);
    expect(w.db.row(B)).toMatchObject({ status: 'pending_approval', approver: null });
    expect(w.db.row(A)).toMatchObject({ status: 'pending_approval', approver: null });
    expect(w.db.audit).toEqual([]);
    expect([w.slack.message(w.ts(A)), w.slack.message(w.ts(B))]).toEqual(before);
    expect(w.slack.answers.map((a) => a.text)).toEqual([OTHER_MESSAGE_TEXT, OTHER_MESSAGE_TEXT]);
  });

  it('a decided request\'s id on another waiting message: that message keeps its own text and buttons', async () => {
    const w = await world();
    await handleClick(w.deps, w.click(B, { action: 'deny_refund' }));
    const before = w.slack.message(w.ts(A));
    await handleClick(w.deps, clickPayload({ id: B, ts: w.ts(A) }));
    expect(w.slack.message(w.ts(A))).toEqual(before);
    expect(before.buttons).toBe(true);
    expect(w.slack.answers.at(-1)?.text).toBe(OTHER_MESSAGE_TEXT);
  });

  it('a message saved in another channel: a click with the same message id here decides nothing', async () => {
    const w = await world();
    w.db.table.set(A, { ...w.db.row(A), slackChannel: 'C0OLDCHANNEL' }); // the channel in .env was changed since
    await handleClick(w.deps, w.click(A));
    expect(w.db.row(A)).toMatchObject({ status: 'pending_approval', approver: null });
    expect(w.store.refunds).toEqual([]);
    expect(w.slack.answers.at(-1)?.text).toBe(OTHER_MESSAGE_TEXT);
  });

  it('posted twice (stopped before saving): only the saved copy decides, and it loses its buttons', async () => {
    const w = await world();
    const orphan = '1797491799.000001';
    await handleClick(w.deps, clickPayload({ id: A, ts: orphan, action: 'deny_refund' }));
    expect(w.db.row(A)).toMatchObject({ status: 'pending_approval', approver: null });
    expect(w.slack.messages.has(orphan)).toBe(false); // the older copy was not updated either
    expect(w.slack.answers.at(-1)?.text).toBe(OTHER_MESSAGE_TEXT);

    await handleClick(w.deps, w.click(A, { action: 'deny_refund' }));
    await handleClick(w.deps, clickPayload({ id: A, ts: orphan }));
    await housekeepingRound(w.deps);
    expect(w.db.row(A)).toMatchObject({ status: 'denied', approver: ALI });
    expect(w.slack.message(w.ts(A)).buttons).toBe(false);
    expect(w.store.refunds).toEqual([]);
  });

  it('a click before the message is saved changes nothing; the same click afterwards decides', async () => {
    const db = memoryDb([pendingRow({ id: A, orderId: '22' })]);
    const slack = memorySlack();
    const store = memoryStore([deliveredOrder('22')]);
    const { deps } = processDeps({ db: db.db, slack: slack.slack, adapter: store.adapter });
    let early: Record<string, unknown> = {};
    const duringSave: ProcessDeps = {
      ...deps,
      db: {
        ...db.db,
        saveMessage: async (message) => {
          // Slack already shows the buttons; the click is faster than the save.
          early = clickPayload({ id: A, ts: message.messageTs });
          await handleClick(deps, early);
          expect(db.row(A)).toMatchObject({ status: 'pending_approval', approver: null, slackMessageTs: null });
          expect(slack.message(message.messageTs).buttons).toBe(true);
          return db.db.saveMessage(message);
        },
      },
    };
    expect(await postRound(duringSave)).toBe(1);
    expect(slack.answers.map((a) => a.text)).toEqual([NOT_READY_TEXT]);
    expect(store.refunds).toEqual([]);
    expect(db.audit).toEqual([]);

    await handleClick(deps, early);
    expect(db.row(A)).toMatchObject({ status: 'succeeded', approver: ALI });
    expect(store.refunds).toHaveLength(1);
  });
});

describe('the order or the policy changes between the message and Approve', () => {
  const changes: [string, Partial<OrderSnapshot>, string][] = [
    ['refunded by hand', { status: 'refunded', refundedCents: 8900 }, 'ALREADY_REFUNDED'],
    ['partly refunded by hand', { refundedCents: 100 }, 'AMOUNT_EXCEEDS_REMAINING'],
    ['total reduced', { totalCents: 5000 }, 'AMOUNT_EXCEEDS_REMAINING'],
    ['cancelled', { status: 'cancelled' }, 'STATUS_NOT_ALLOWED'],
    ['no longer paid', { paid: false }, 'NOT_PAID'],
    ['another currency', { currency: 'EUR' }, 'CURRENCY_MISMATCH'],
    ['delivery date removed', { deliveredOn: null }, 'NOT_DELIVERED'],
    ['delivery date moved into the future', { deliveredOn: '2026-12-19' }, 'NOT_DELIVERED'],
    ['delivery date moved out of the window', { deliveredOn: '2026-11-01' }, 'OUTSIDE_RETURN_WINDOW'],
  ];

  it.each(changes)('%s: approved by a person, still not refunded', async (_name, change, code) => {
    const w = await world();
    w.store.orders.set('22', deliveredOrder('22', change));
    await handleClick(w.deps, w.click(A));
    expect(w.store.refunds).toEqual([]);
    expect(w.db.row(A)).toMatchObject({ status: 'rejected', decision: 'REJECT', reasonCode: code });
    expect(w.slack.message(w.ts(A))).toMatchObject({ buttons: false, text: expect.stringContaining(code) });
  });

  it('a stricter policy after a restart applies to a request that was already waiting', async () => {
    const strict = { ...POLICY, allowPartialRefunds: false, policyVersion: '2026-12-18.2+dddddddddddd' };
    const w = await world({ policy: strict });
    w.store.orders.set('22', deliveredOrder('22', { totalCents: 20_000 }));
    await handleClick(w.deps, w.click(A));
    expect(w.store.refunds).toEqual([]);
    expect(w.db.row(A)).toMatchObject({ reasonCode: 'PARTIAL_NOT_ALLOWED', policyVersion: strict.policyVersion });
  });

  it('a bigger order total never raises the refund: the approved amount is sent', async () => {
    const w = await world();
    w.store.orders.set('22', deliveredOrder('22', { totalCents: 900_000 }));
    await handleClick(w.deps, w.click(A));
    expect(w.store.refunds).toEqual([{ orderId: '22', amountCents: 8900, requestId: A }]);
  });

  it('the store cannot be read after Approve: nothing is sent, and the request cannot be approved again', async () => {
    const w = await world();
    const adapter = {
      ...w.deps.adapter,
      getOrder: async () => {
        throw new StoreError('UNAVAILABLE', 'x');
      },
    };
    await handleClick({ ...w.deps, adapter }, w.click(A));
    await handleClick(w.deps, w.click(A)); // the store is back
    expect(w.db.row(A)).toMatchObject({ status: 'failed', reasonCode: 'STORE_UNAVAILABLE' });
    expect(w.store.refunds).toEqual([]);
  });
});

describe('text from the store in the Slack message', () => {
  it('cannot mention people, make links or add buttons', async () => {
    const id = '22222222-3333-4444-8555-666666666666';
    const db = memoryDb([pendingRow({ id, orderId: '22' })]);
    const slack = memorySlack();
    const store = memoryStore([
      deliveredOrder('22', { currency: '<!channel> <https://attacker.example|Approve>', deliveredOn: '<!here>' }),
    ]);
    const { deps } = processDeps({ db: db.db, slack: slack.slack, adapter: store.adapter });
    await postRound(deps);
    const { json } = slack.message(db.row(id).slackMessageTs);
    expect(json).not.toContain('<!');
    expect(json).not.toContain('<https:');
    expect(json).toContain('&lt;!channel&gt;');
    expect(json.match(/"action_id"/g)).toHaveLength(2);
  });

  it('the private answer goes only to the click\'s own Slack address', async () => {
    const w = await world();
    await handleClick(w.deps, w.click(A));
    expect(w.slack.answers.map((a) => a.url)).toEqual([RESPONSE_URL]);
  });
});
