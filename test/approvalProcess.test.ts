import { describe, expect, it } from 'vitest';
import { NOT_APPROVER_TEXT } from '../src/approvals/click.js';
import {
  alreadyDecidedText,
  EXPIRED_TEXT,
  EXPIRE_LIMIT,
  FINAL_LIMIT,
  FINAL_WINDOW_HOURS,
  handleClick,
  housekeepingRound,
  NOT_READY_TEXT,
  NOT_SAVED_TEXT,
  OTHER_MESSAGE_TEXT,
  POST_LIMIT,
  postRound,
  startLoops,
  UNKNOWN_REQUEST_TEXT,
  type ApprovalsDb,
  type ProcessDeps,
  type SlackApi,
} from '../src/approvals/process.js';
import type { ApprovalRow, DecideRequest } from '../src/db/approvals.js';
import type { RefundStep } from '../src/db/refundRequests.js';
import type { ApprovalPolicy, RefundPolicy } from '../src/policy/policyFile.js';
import type { OrderSnapshot, RefundResult, StoreAdapter } from '../src/store/adapter.js';
import { StoreError } from '../src/store/errors.js';

// No database, no Slack, no store: fakes with the same rules (the real SQL runs in approvalProcess.db.test.ts).

const ID = 'f6393d45-808f-45f8-96b6-be02b28e3689';
const ID2 = '0b5a4c1e-2d3f-4a5b-8c6d-7e8f90a1b2c3';
const UNKNOWN_ID = '11111111-2222-4333-8444-555555555555';
const TEAM = 'T0B9T3UEM0F';
const CHANNEL = 'C0CSZHM2K1N';
const ALI = 'U0BB2S2Q456';
const STRANGER = 'U0STRANGER1';
const TS = '1797491738.000100';
const RESPONSE_URL = 'https://hooks.slack.com/actions/T0B9T3UEM0F/1/abc';
const VERSION = '2026-12-17.1+aaaaaaaaaaaa';
const NOW = new Date('2026-12-18T08:00:00Z');
const DB_NOW = new Date('2026-12-18T08:00:05Z');
const EXPIRES = new Date('2026-12-19T08:00:00Z');

const POLICY: RefundPolicy = {
  currency: 'USD',
  autoApproveMaxCents: 2500,
  returnWindowDays: 30,
  timeZone: 'UTC',
  refundableStatuses: ['completed'],
  allowPartialRefunds: true,
  policyVersion: '2026-12-18.1+cccccccccccc',
};
const APPROVAL: ApprovalPolicy = { expiresAfterMinutes: 1440, deniedCooldownDays: 7, policyVersion: VERSION };

const FINAL = new Set(['succeeded', 'rejected', 'failed', 'unknown', 'denied', 'expired', 'cancelled']);

function row(change: Partial<ApprovalRow> = {}): ApprovalRow {
  return {
    id: ID,
    storeId: 'lumio-demo',
    orderId: '22',
    amountCents: 8900,
    currency: 'USD',
    status: 'pending_approval',
    decision: 'NEEDS_APPROVAL',
    reasonCode: 'ABOVE_AUTO_LIMIT',
    policyVersion: VERSION,
    storeRefundId: null,
    approver: null,
    expiresAt: EXPIRES,
    slackChannel: null,
    slackMessageTs: null,
    ...change,
  };
}

function order(change: Partial<OrderSnapshot> = {}): OrderSnapshot {
  return {
    orderId: '22',
    status: 'completed',
    paid: true,
    currency: 'USD',
    totalCents: 8900,
    refundedCents: 0,
    deliveredOn: '2026-12-10',
    ...change,
  };
}

/** An in-memory table with the rules of src/db/approvals.ts that the process relies on. */
function fakeDb(rows: ApprovalRow[], options: { failStep?: boolean; expired?: Set<string> } = {}) {
  const table = new Map(rows.map((r) => [r.id, { ...r }]));
  const calls: { name: string; args: unknown }[] = [];
  const steps: RefundStep[] = [];
  const refusals: string[] = [];
  const pastExpiry = (id: string) => options.expired?.has(id) ?? false;
  const db: ApprovalsDb = {
    listToPost: async (args) => {
      calls.push({ name: 'listToPost', args });
      const found = [...table.values()].filter(
        (r) => r.status === 'pending_approval' && r.slackMessageTs === null && !pastExpiry(r.id),
      );
      return { rows: found.slice(0, args.limit), dbNow: found.length === 0 ? null : DB_NOW };
    },
    saveMessage: async (args) => {
      calls.push({ name: 'saveMessage', args });
      const current = table.get(args.id);
      if (current === undefined || current.status !== 'pending_approval' || current.slackMessageTs !== null) {
        return false;
      }
      table.set(args.id, { ...current, slackChannel: args.channel, slackMessageTs: args.messageTs });
      return true;
    },
    decide: async (args: DecideRequest) => {
      calls.push({ name: 'decide', args });
      const current = table.get(args.id);
      if (current === undefined) return { outcome: 'not_found' };
      const savedMessage = current.slackChannel === args.channel && current.slackMessageTs === args.messageTs;
      if (current.status !== 'pending_approval' || pastExpiry(args.id) || !savedMessage) {
        return { outcome: 'not_open', row: current, pastExpiry: pastExpiry(args.id) };
      }
      const decided = {
        ...current,
        status: args.decision === 'approve' ? ('approved' as const) : ('denied' as const),
        approver: args.approver,
      };
      table.set(args.id, decided);
      return { outcome: 'decided', row: decided };
    },
    readRequest: async (args) => {
      calls.push({ name: 'readRequest', args });
      return table.get(args.id) ?? null;
    },
    recordNotApprover: async (args) => {
      calls.push({ name: 'recordNotApprover', args });
      refusals.push(args.userId);
      return table.has(args.requestId);
    },
    expireDue: async (args) => {
      calls.push({ name: 'expireDue', args });
      const due = [...table.values()].filter((r) => r.status === 'pending_approval' && pastExpiry(r.id));
      for (const r of due) table.set(r.id, { ...r, status: 'expired' });
      return due.map((r) => table.get(r.id) as ApprovalRow);
    },
    listFinalMessages: async (args) => {
      calls.push({ name: 'listFinalMessages', args });
      const found = [...table.values()].filter((r) => FINAL.has(r.status) && r.slackMessageTs !== null);
      const offset = args.offset ?? 0;
      return found.slice(offset, offset + args.limit);
    },
    recordStep: async (step) => {
      calls.push({ name: 'recordStep', args: step });
      steps.push(step);
      const current = table.get(step.id);
      if (options.failStep === true) throw new Error('connection lost');
      if (current === undefined || current.status !== step.expectedStatus) throw new Error('recordStep: not 1 row');
      const changed = { ...current, ...step.change };
      table.set(step.id, changed);
      return changed;
    },
  };
  const names = () => calls.map((call) => call.name);
  return { db, table, calls, steps, refusals, names };
}

type SlackCall = { name: string; channel?: string; ts?: string; text: string };

function fakeSlack(options: { post?: 'fail'; update?: 'fail'; respond?: 'fail' } = {}) {
  const calls: SlackCall[] = [];
  let posted = 0;
  const slack: SlackApi = {
    postMessage: async (channel, message) => {
      calls.push({ name: 'post', channel, text: message.text });
      if (options.post === 'fail') return { ok: false, error: 'ratelimited' };
      posted += 1;
      return { ok: true, ts: `1797491800.00000${posted}` };
    },
    updateMessage: async (channel, ts, message) => {
      calls.push({ name: 'update', channel, ts, text: message.text });
      return options.update === 'fail' ? { ok: false, error: 'message_not_found' } : { ok: true };
    },
    respond: async (url, text) => {
      calls.push({ name: 'respond', ts: url, text });
      return options.respond === 'fail' ? { ok: false, error: 'expired_url' } : { ok: true };
    },
  };
  return { slack, calls };
}

function fakeStore(read: OrderSnapshot | Error = order(), refund: RefundResult = created()) {
  const reads: string[] = [];
  const refunds: unknown[] = [];
  const adapter = {
    platform: 'woocommerce',
    getOrder: async (orderId: string) => {
      reads.push(orderId);
      if (read instanceof Error) throw read;
      return read;
    },
    createRefund: async (request: unknown) => {
      refunds.push(request);
      return refund;
    },
  } as unknown as StoreAdapter;
  return { adapter, reads, refunds };
}

function created(amountCents = 8900): RefundResult {
  return { outcome: 'created', storeRefundId: '77', amountCents };
}

function setup(
  rows: ApprovalRow[],
  options: {
    read?: OrderSnapshot | Error;
    refund?: RefundResult;
    slack?: Parameters<typeof fakeSlack>[0];
    db?: Parameters<typeof fakeDb>[1];
  } = {},
) {
  const db = fakeDb(rows, options.db);
  const slack = fakeSlack(options.slack);
  const store = fakeStore(options.read, options.refund);
  const logs: string[] = [];
  const deps: ProcessDeps = {
    db: db.db,
    slack: slack.slack,
    adapter: store.adapter,
    storeId: 'lumio-demo',
    platform: 'woocommerce',
    policy: POLICY,
    approval: APPROVAL,
    click: { teamId: TEAM, channelId: CHANNEL, approverIds: [ALI] },
    now: () => NOW,
    log: (line) => logs.push(line),
    shown: new Set(),
  };
  return { deps, db, slack, store, logs };
}

function payload(change: { action?: string; value?: string; user?: string; channel?: string; url?: string } = {}) {
  return {
    type: 'block_actions',
    token: 'verification-token-not-kept',
    team: { id: TEAM },
    channel: { id: change.channel ?? CHANNEL },
    user: { id: change.user ?? ALI, name: 'ali' },
    container: { message_ts: TS },
    actions: [{ action_id: change.action ?? 'approve_refund', value: change.value ?? ID }],
    ...(change.url === 'none' ? {} : { response_url: change.url ?? RESPONSE_URL }),
  };
}

const withMessage = { slackChannel: CHANNEL, slackMessageTs: TS };

describe('handleClick: ignored, refused, unknown', () => {
  it('a payload that is not one button click: one log line, nothing else', async () => {
    const t = setup([row()]);
    await handleClick(t.deps, { type: 'view_submission' });
    expect(t.logs).toEqual(['click ignored: not one button click on a message']);
    expect(t.db.calls).toEqual([]);
    expect(t.slack.calls).toEqual([]);
  });

  it('another channel: the reason is logged, nothing else', async () => {
    const t = setup([row()]);
    await handleClick(t.deps, payload({ channel: 'C0OTHER0001' }));
    expect(t.logs).toEqual(['click ignored: OTHER_CHANNEL']);
    expect(t.db.calls).toEqual([]);
    expect(t.slack.calls).toEqual([]);
  });

  it('not an approver: refusal audited, private answer, nothing decided', async () => {
    const t = setup([row(withMessage)]);
    await handleClick(t.deps, payload({ user: STRANGER }));
    expect(t.db.names()).toEqual(['recordNotApprover']);
    expect(t.db.calls[0]?.args).toEqual({ requestId: ID, storeId: 'lumio-demo', userId: STRANGER });
    expect(t.slack.calls).toEqual([{ name: 'respond', ts: RESPONSE_URL, text: NOT_APPROVER_TEXT }]);
    expect(t.db.table.get(ID)?.status).toBe('pending_approval');
    expect(t.logs).toEqual([`click refused: NOT_APPROVER, user ${STRANGER}, request ${ID}`]);
  });

  it('not an approver on an unknown request: logged, still answered privately', async () => {
    const t = setup([]);
    await handleClick(t.deps, payload({ user: STRANGER, value: UNKNOWN_ID }));
    expect(t.logs.at(-1)).toBe(`request ${UNKNOWN_ID}: unknown in this store, refusal not audited`);
    expect(t.slack.calls.map((c) => c.text)).toEqual([NOT_APPROVER_TEXT]);
  });

  it('no response_url: no private answer (and nothing breaks)', async () => {
    const t = setup([row(withMessage)]);
    await handleClick(t.deps, payload({ user: STRANGER, url: 'none' }));
    expect(t.slack.calls).toEqual([]);
    expect(t.db.names()).toEqual(['recordNotApprover']);
  });

  it('an unknown request id: "Unknown request", nothing updated', async () => {
    const t = setup([]);
    await handleClick(t.deps, payload({ value: UNKNOWN_ID }));
    expect(t.slack.calls).toEqual([{ name: 'respond', ts: RESPONSE_URL, text: UNKNOWN_REQUEST_TEXT }]);
    expect(t.logs.at(-1)).toBe(`request ${UNKNOWN_ID}: not found in store lumio-demo`);
  });
});

describe('handleClick: Deny', () => {
  it('denied: decision with the click\'s channel and ts, final message, private result, no store call', async () => {
    const t = setup([row(withMessage)]);
    await handleClick(t.deps, payload({ action: 'deny_refund' }));
    expect(t.db.calls[0]).toEqual({
      name: 'decide',
      args: { id: ID, storeId: 'lumio-demo', decision: 'deny', approver: ALI, channel: CHANNEL, messageTs: TS },
    });
    expect(t.slack.calls).toEqual([
      { name: 'update', channel: CHANNEL, ts: TS, text: `Refund for order 22: Denied by <@${ALI}>. Nothing was refunded.` },
      { name: 'respond', ts: RESPONSE_URL, text: `Denied by <@${ALI}>. Nothing was refunded.` },
    ]);
    expect(t.store.reads).toEqual([]);
    expect(t.store.refunds).toEqual([]);
    expect([...t.deps.shown]).toEqual([`${ID}:denied`]);
  });

  it('a failed update is logged, not remembered (the next round tries again)', async () => {
    const t = setup([row(withMessage)], { slack: { update: 'fail' } });
    await handleClick(t.deps, payload({ action: 'deny_refund' }));
    expect(t.logs).toContain(`request ${ID}: message update failed (message_not_found); the next round or click tries again`);
    expect(t.deps.shown.size).toBe(0);
  });

  it('a failed private answer is logged', async () => {
    const t = setup([row(withMessage)], { slack: { respond: 'fail' } });
    await handleClick(t.deps, payload({ action: 'deny_refund' }));
    expect(t.logs.at(-1)).toBe('private answer to the clicker failed (expired_url)');
  });
});

describe('handleClick: Approve (B9)', () => {
  it('refund created: "being sent" first, then the refund with the request id, saved by the process', async () => {
    const t = setup([row(withMessage)]);
    await handleClick(t.deps, payload());
    expect(t.store.reads).toEqual(['22']);
    expect(t.store.refunds).toEqual([{ orderId: '22', amountCents: 8900, requestId: ID }]);
    expect(t.db.steps).toHaveLength(1);
    const step = t.db.steps[0] as RefundStep;
    expect(step.expectedStatus).toBe('approved');
    expect(step.change).toEqual({
      status: 'succeeded',
      decision: 'NEEDS_APPROVAL',
      reasonCode: 'ABOVE_AUTO_LIMIT',
      policyVersion: VERSION,
      storeRefundId: '77',
    });
    expect(step.audit).toEqual({
      eventType: 'execution',
      outcome: 'created',
      actor: 'approvals',
      detail: {
        step: 'approved-recheck',
        today: '2026-12-18',
        recheck: { decision: 'NEEDS_APPROVAL', reasonCode: 'ABOVE_AUTO_LIMIT', policyVersion: POLICY.policyVersion },
        order: {
          orderId: '22',
          status: 'completed',
          paid: true,
          currency: 'USD',
          totalCents: 8900,
          refundedCents: 0,
          deliveredOn: '2026-12-10',
        },
        storeAmountCents: 8900,
      },
    });
    const approvedText = `Approved by <@${ALI}>: being sent to the store.`;
    const doneText = `Approved by <@${ALI}>: refund recorded in the store (refund 77).`;
    expect(t.slack.calls).toEqual([
      { name: 'update', channel: CHANNEL, ts: TS, text: `Refund for order 22: ${approvedText}` },
      { name: 'update', channel: CHANNEL, ts: TS, text: `Refund for order 22: ${doneText}` },
      { name: 'respond', ts: RESPONSE_URL, text: doneText },
    ]);
    expect([...t.deps.shown]).toEqual([`${ID}:succeeded`]);
    expect(t.logs.join('\n')).not.toContain('WARNING');
  });

  it('the fresh check rejects (refunded meanwhile): rejected with the current policy, nothing sent', async () => {
    const t = setup([row(withMessage)], { read: order({ status: 'refunded', refundedCents: 8900 }) });
    await handleClick(t.deps, payload());
    expect(t.store.refunds).toEqual([]);
    const step = t.db.steps[0] as RefundStep;
    expect(step.change).toEqual({
      status: 'rejected',
      decision: 'REJECT',
      reasonCode: 'ALREADY_REFUNDED',
      policyVersion: POLICY.policyVersion,
      storeRefundId: null,
    });
    expect(step.audit.eventType).toBe('decision');
    expect(step.audit.outcome).toBeNull();
    expect(step.audit.actor).toBe('approvals');
    expect(step.audit.detail).toMatchObject({ step: 'approved-recheck', recheck: { reasonCode: 'ALREADY_REFUNDED' } });
    expect(t.slack.calls.at(-1)?.text).toBe(
      `Approved by <@${ALI}>, but the fresh check rejected it: ALREADY_REFUNDED. Nothing was refunded.`,
    );
    expect(t.logs).toContain(`request ${ID} (order 22): the fresh check rejected it (ALREADY_REFUNDED); nothing was sent to the store`);
  });

  it('the process clock decides "today" for the fresh check', async () => {
    const t = setup([row(withMessage)]);
    const late = { ...t.deps, now: () => new Date('2027-01-20T08:00:00Z') }; // 41 days after delivery
    await handleClick(late, payload());
    expect(t.db.steps[0]?.change.reasonCode).toBe('OUTSIDE_RETURN_WINDOW');
    expect(t.db.steps[0]?.audit.detail).toMatchObject({ today: '2027-01-20' });
  });

  it.each([
    ['NOT_FOUND', 'rejected', 'REJECT', 'ORDER_NOT_FOUND'],
    ['UNAVAILABLE', 'failed', 'NEEDS_APPROVAL', 'STORE_UNAVAILABLE'],
    ['AUTH', 'failed', 'NEEDS_APPROVAL', 'STORE_UNAVAILABLE'],
  ] as const)('the order cannot be read again (%s): %s %s, nothing sent', async (kind, status, decision, code) => {
    const t = setup([row(withMessage)], { read: new StoreError(kind, 'x') });
    await handleClick(t.deps, payload());
    expect(t.store.refunds).toEqual([]);
    const step = t.db.steps[0] as RefundStep;
    expect(step.change).toMatchObject({ status, decision, reasonCode: code, policyVersion: VERSION });
    expect(step.audit).toEqual({
      eventType: 'decision',
      outcome: null,
      detail: { step: 'approved-read', error: kind },
      actor: 'approvals',
    });
    expect(t.logs).toContain(`request ${ID} (order 22): the order could not be read again (${kind}); nothing was sent to the store`);
  });

  it('an unexpected read error: stays approved for reconciliation, nothing sent, nothing saved', async () => {
    const t = setup([row(withMessage)], { read: new TypeError('bug') });
    await handleClick(t.deps, payload());
    expect(t.store.refunds).toEqual([]);
    expect(t.db.steps).toEqual([]);
    expect(t.db.table.get(ID)?.status).toBe('approved');
    expect(t.slack.calls.map((c) => c.name)).toEqual(['update', 'respond']);
    expect(t.slack.calls.at(-1)?.text).toBe(NOT_SAVED_TEXT);
    expect(t.logs).toContain(`request ${ID} (order 22): reading the order failed (TypeError); it stays approved for reconciliation`);
  });

  it('the store refuses: failed with the store\'s code', async () => {
    const t = setup([row(withMessage)], { refund: { outcome: 'rejected', reason: 'STORE_REFUSED' } });
    await handleClick(t.deps, payload());
    expect(t.db.steps[0]?.change).toMatchObject({ status: 'failed', reasonCode: 'STORE_REFUSED', storeRefundId: null });
    expect(t.db.steps[0]?.audit).toMatchObject({ eventType: 'execution', outcome: 'rejected:STORE_REFUSED' });
    expect(t.db.steps[0]?.audit.detail).not.toHaveProperty('storeAmountCents');
    expect(t.slack.calls.at(-1)?.text).toBe(
      `Approved by <@${ALI}>, but no refund was recorded in the store: STORE_REFUSED. Nothing was refunded.`,
    );
  });

  it('the store does not confirm: unknown, logged, never retried', async () => {
    const t = setup([row(withMessage)], { refund: { outcome: 'unknown' } });
    await handleClick(t.deps, payload());
    expect(t.store.refunds).toHaveLength(1);
    expect(t.db.steps[0]?.change.status).toBe('unknown');
    expect(t.db.steps[0]?.audit.outcome).toBe('unknown');
    expect(t.logs).toContain(
      `request ${ID} (order 22): the store did not confirm the refund. It is never retried: reconciliation must check the store.`,
    );
  });

  it('the store recorded another amount: WARNING (same text as request_refund)', async () => {
    const t = setup([row(withMessage)], { refund: created(8800) });
    await handleClick(t.deps, payload());
    expect(t.logs).toContain(`WARNING: the store recorded 8800 cents for request ${ID}, 8900 cents were requested.`);
    expect(t.db.steps[0]?.audit.detail).toMatchObject({ storeAmountCents: 8800 });
  });

  it('the store answered but saving failed: CRITICAL, stays approved, the message keeps "being sent"', async () => {
    const t = setup([row(withMessage)], { db: { failStep: true } });
    await handleClick(t.deps, payload());
    expect(t.logs).toContain(
      `CRITICAL: the store answered "created", store refund 77 for request ${ID} (order 22), but saving it failed. ` +
        'It stays approved: reconciliation will check the store.',
    );
    expect(t.db.table.get(ID)?.status).toBe('approved');
    expect(t.slack.calls.map((c) => c.name)).toEqual(['update', 'respond']);
    expect(t.slack.calls.at(-1)?.text).toBe(NOT_SAVED_TEXT);
  });

  it('saving a rejection fails: logged, nothing sent, stays approved', async () => {
    const t = setup([row(withMessage)], { read: new StoreError('NOT_FOUND', 'x'), db: { failStep: true } });
    await handleClick(t.deps, payload());
    expect(t.store.refunds).toEqual([]);
    expect(t.logs).toContain(
      `request ${ID}: saving rejected failed (Error); it stays approved and nothing was sent: reconciliation will settle it`,
    );
    expect(t.slack.calls.at(-1)?.text).toBe(NOT_SAVED_TEXT);
  });
});

describe('handleClick: a request that is no longer open (B12)', () => {
  it('after its expiry: "expired" privately, the message is left to the next round', async () => {
    const t = setup([row(withMessage)], { db: { expired: new Set([ID]) } });
    await handleClick(t.deps, payload());
    expect(t.slack.calls).toEqual([{ name: 'respond', ts: RESPONSE_URL, text: EXPIRED_TEXT }]);
    expect(t.logs.at(-1)).toBe(`request ${ID}: clicked after its expiry`);
  });

  it('already denied: the clicked message shows the stored result again, the clicker hears why', async () => {
    const denied = row({ ...withMessage, status: 'denied', approver: ALI });
    const t = setup([denied]);
    await handleClick(t.deps, payload());
    const line = `Denied by <@${ALI}>. Nothing was refunded.`;
    expect(t.slack.calls).toEqual([
      { name: 'update', channel: CHANNEL, ts: TS, text: `Refund for order 22: ${line}` },
      { name: 'respond', ts: RESPONSE_URL, text: `Already decided. ${line}` },
    ]);
    expect(alreadyDecidedText(denied)).toBe(`Already decided. ${line}`);
    expect(t.store.refunds).toEqual([]);
    expect([...t.deps.shown]).toEqual([`${ID}:denied`]);
  });

  it('approved and still being sent: no message update from here, only the private answer', async () => {
    const t = setup([row({ ...withMessage, status: 'approved', approver: ALI })]);
    await handleClick(t.deps, payload({ action: 'deny_refund' }));
    expect(t.slack.calls).toEqual([
      { name: 'respond', ts: RESPONSE_URL, text: `Already decided. Approved by <@${ALI}>: being sent to the store.` },
    ]);
    expect(t.store.refunds).toEqual([]);
  });

  it('in_progress (never had buttons): treated as unknown', async () => {
    const t = setup([row({ status: 'in_progress', decision: null, reasonCode: null })]);
    await handleClick(t.deps, payload());
    expect(t.slack.calls.map((c) => c.text)).toEqual([UNKNOWN_REQUEST_TEXT]);
  });

  it.each(['pending_approval', 'approved', 'denied', 'cancelled'] as const)(
    'a click from a message that is not the saved one (%s): private answer only',
    async (status) => {
      const before = row({ ...withMessage, slackMessageTs: '1797491738.000900', status });
      const t = setup([before]);
      await handleClick(t.deps, payload());
      expect(t.slack.calls).toEqual([{ name: 'respond', ts: RESPONSE_URL, text: OTHER_MESSAGE_TEXT }]);
      expect(t.logs.at(-1)).toBe(`request ${ID}: clicked on a message that is not its saved one`);
      expect(t.db.table.get(ID)).toEqual(before);
      expect(t.store.reads).toEqual([]);
      expect(t.store.refunds).toEqual([]);
      expect(t.deps.shown.size).toBe(0);
    },
  );

  it('the message is saved between the refused update and the read: click again, nothing decided', async () => {
    const t = setup([row(withMessage)]);
    const db: ApprovalsDb = {
      ...t.deps.db,
      decide: async () => ({ outcome: 'not_open', row: row(withMessage), pastExpiry: false }),
    };
    await handleClick({ ...t.deps, db }, payload());
    expect(t.slack.calls).toEqual([{ name: 'respond', ts: RESPONSE_URL, text: NOT_READY_TEXT }]);
  });

  it('cancelled before its message was saved: the clicker hears the result, no message is touched', async () => {
    const t = setup([row({ status: 'cancelled' })]);
    await handleClick(t.deps, payload());
    expect(t.slack.calls).toEqual([
      { name: 'respond', ts: RESPONSE_URL, text: 'Already decided. Cancelled by an operator. Nothing was refunded.' },
    ]);
  });

  it('never throws: an error inside is logged by its name only', async () => {
    const t = setup([row(withMessage)]);
    const broken = { ...t.deps, db: { ...t.deps.db, decide: async () => Promise.reject(new RangeError('secret')) } };
    await expect(handleClick(broken, payload())).resolves.toBeUndefined();
    expect(t.logs.at(-1)).toBe('click failed: RangeError; the database row is unchanged or settled by reconciliation');
    expect(t.logs.join('\n')).not.toContain('secret');
  });
});

describe('postRound (B6, B7)', () => {
  it('posts waiting requests (oldest first, max 10), with the live order, and saves channel + ts', async () => {
    const t = setup([row(), row({ id: ID2, orderId: '23' })]);
    expect(await postRound(t.deps)).toBe(2);
    expect(t.db.calls[0]).toEqual({ name: 'listToPost', args: { storeId: 'lumio-demo', limit: POST_LIMIT } });
    expect(POST_LIMIT).toBe(10);
    expect(t.store.reads).toEqual(['22', '23']);
    expect(t.slack.calls.map((c) => [c.name, c.channel, c.text])).toEqual([
      ['post', CHANNEL, 'Refund needs approval: order 22, 89.00 USD'],
      ['post', CHANNEL, 'Refund needs approval: order 23, 89.00 USD'],
    ]);
    expect(t.db.table.get(ID)).toMatchObject({ slackChannel: CHANNEL, slackMessageTs: '1797491800.000001' });
    expect(t.db.table.get(ID2)).toMatchObject({ slackMessageTs: '1797491800.000002' });
    expect(t.logs).toEqual([`request ${ID}: message posted`, `request ${ID2}: message posted`]);
  });

  it('the message uses the database clock for "delivered N days ago"', async () => {
    const t = setup([row()]);
    const messages: string[] = [];
    const slack = {
      ...t.deps.slack,
      postMessage: async (_channel: string, message: { blocks: unknown[] }) => {
        messages.push(JSON.stringify(message.blocks));
        return { ok: true as const, ts: TS };
      },
    };
    await postRound({ ...t.deps, slack, now: () => new Date('2026-12-25T00:00:00Z') });
    // DB_NOW is 2026-12-18: 8 days after delivery (the process clock would say 15).
    expect(messages[0]).toContain('"text":"*Delivered*\\n8 days ago (2026-12-10)"');
  });

  it('the message states the current rules: the automatic limit and the denial cooldown', async () => {
    const t = setup([row()]);
    const messages: string[] = [];
    const slack = {
      ...t.deps.slack,
      postMessage: async (_channel: string, message: { blocks: unknown[] }) => {
        messages.push(JSON.stringify(message.blocks));
        return { ok: true as const, ts: TS };
      },
    };
    await postRound({ ...t.deps, slack, approval: { ...APPROVAL, deniedCooldownDays: 3 } });
    expect(messages[0]).toContain('Above the automatic limit of 25.00 USD');
    expect(messages[0]).toContain('New refund requests for order 22 are rejected for 3 days.');
  });

  it('the order cannot be read: the message says "unavailable" and is still posted', async () => {
    const t = setup([row()], { read: new StoreError('UNAVAILABLE', 'down') });
    expect(await postRound(t.deps)).toBe(1);
    expect(t.logs[0]).toBe(`request ${ID}: order not readable for the message (StoreError UNAVAILABLE)`);
  });

  it('posting fails: the round stops, the rest waits for the next round', async () => {
    const t = setup([row(), row({ id: ID2 })], { slack: { post: 'fail' } });
    expect(await postRound(t.deps)).toBe(0);
    expect(t.slack.calls).toHaveLength(1);
    expect(t.db.names()).toEqual(['listToPost']);
    expect(t.logs.at(-1)).toBe(`request ${ID}: posting failed (ratelimited); trying again next round`);
  });

  it('decided before the save: the new message shows the result at once', async () => {
    const t = setup([row()]);
    const db = {
      ...t.deps.db,
      saveMessage: async () => {
        t.db.table.set(ID, row({ status: 'cancelled' }));
        return false;
      },
    };
    expect(await postRound({ ...t.deps, db })).toBe(0);
    expect(t.slack.calls.map((c) => [c.name, c.ts ?? null, c.text])).toEqual([
      ['post', null, 'Refund needs approval: order 22, 89.00 USD'],
      ['update', '1797491800.000001', 'Refund for order 22: Cancelled by an operator. Nothing was refunded.'],
    ]);
    expect(t.logs).toEqual([`request ${ID}: cancelled before its message was saved`]);
    expect(t.deps.shown.size).toBe(0); // only the saved message counts as shown
  });

  it('still waiting but not saved: logged only', async () => {
    const t = setup([row()]);
    const db = { ...t.deps.db, saveMessage: async () => false };
    await postRound({ ...t.deps, db });
    expect(t.logs).toEqual([`request ${ID}: message posted but not saved`]);
    expect(t.slack.calls).toHaveLength(1);
  });

  it('nothing waiting: no store read, no post', async () => {
    const t = setup([]);
    expect(await postRound(t.deps)).toBe(0);
    expect(t.store.reads).toEqual([]);
    expect(t.slack.calls).toEqual([]);
  });
});

describe('housekeepingRound (C1, C2, row 9)', () => {
  it('expires what is due, then updates every final message once (by status)', async () => {
    const t = setup(
      [
        row(withMessage),
        row({ id: ID2, ...withMessage, slackMessageTs: '1797491738.000300', status: 'cancelled' }),
        row({ id: UNKNOWN_ID, status: 'denied', approver: ALI }), // no message: nothing to update
      ],
      { db: { expired: new Set([ID]) } },
    );
    expect(await housekeepingRound(t.deps)).toBe(2);
    expect(t.db.calls.slice(0, 2)).toEqual([
      { name: 'expireDue', args: { storeId: 'lumio-demo', limit: EXPIRE_LIMIT } },
      {
        name: 'listFinalMessages',
        args: { storeId: 'lumio-demo', withinHours: FINAL_WINDOW_HOURS, limit: FINAL_LIMIT, offset: 0 },
      },
    ]);
    expect([EXPIRE_LIMIT, FINAL_LIMIT, FINAL_WINDOW_HOURS]).toEqual([50, 50, 48]);
    expect(t.slack.calls.map((c) => [c.ts, c.text])).toEqual([
      [TS, 'Refund for order 22: Expired: nobody decided in time. Nothing was refunded.'],
      ['1797491738.000300', 'Refund for order 22: Cancelled by an operator. Nothing was refunded.'],
    ]);
    expect(t.logs[0]).toBe(`request ${ID}: expired`);
    // Second round: nothing new.
    expect(await housekeepingRound(t.deps)).toBe(0);
    expect(t.slack.calls).toHaveLength(2);
  });

  it('a status that changes again (unknown -> succeeded by reconciliation) is shown again', async () => {
    const t = setup([row({ ...withMessage, status: 'unknown', approver: ALI })]);
    expect(await housekeepingRound(t.deps)).toBe(1);
    t.db.table.set(ID, row({ ...withMessage, status: 'succeeded', approver: ALI, storeRefundId: '77' }));
    expect(await housekeepingRound(t.deps)).toBe(1);
    expect(t.slack.calls.at(-1)?.text).toContain('refund recorded in the store (refund 77)');
  });

  it('a failed update is tried again next round', async () => {
    const t = setup([row({ ...withMessage, status: 'denied', approver: ALI })], { slack: { update: 'fail' } });
    expect(await housekeepingRound(t.deps)).toBe(0);
    expect(await housekeepingRound(t.deps)).toBe(0);
    expect(t.slack.calls).toHaveLength(2);
  });

  it('a result the click already showed is not sent again', async () => {
    const t = setup([row(withMessage)]);
    await handleClick(t.deps, payload({ action: 'deny_refund' }));
    const before = t.slack.calls.length;
    expect(await housekeepingRound(t.deps)).toBe(0);
    expect(t.slack.calls).toHaveLength(before);
  });

  /** count denied requests, each with its own message. */
  const deniedRows = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      row({
        ...withMessage,
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        slackMessageTs: `1797491738.${String(i).padStart(6, '0')}`,
        status: 'denied',
        approver: ALI,
      }),
    );

  it('a full page of results already shown: a newer result is still updated', async () => {
    const t = setup(deniedRows(FINAL_LIMIT));
    expect(await housekeepingRound(t.deps)).toBe(FINAL_LIMIT);
    // Changed last, so it comes after the full page.
    t.db.table.set(ID, row({ ...withMessage, slackMessageTs: '1797491999.000100', status: 'cancelled' }));
    expect(await housekeepingRound(t.deps)).toBe(1);
    expect(t.slack.calls.at(-1)?.ts).toBe('1797491999.000100');
    expect(t.slack.calls.at(-1)?.text).toContain('Cancelled by an operator');
    expect(await housekeepingRound(t.deps)).toBe(0);
  });

  it('tries at most FINAL_LIMIT updates per round; the next round goes on', async () => {
    const t = setup(deniedRows(FINAL_LIMIT + 10));
    expect(await housekeepingRound(t.deps)).toBe(FINAL_LIMIT);
    expect(t.slack.calls).toHaveLength(FINAL_LIMIT);
    expect(await housekeepingRound(t.deps)).toBe(10);
    expect(new Set(t.slack.calls.map((c) => c.ts)).size).toBe(FINAL_LIMIT + 10);
  });

  it('failed updates count towards the limit (no burst of calls while Slack refuses them)', async () => {
    const t = setup(deniedRows(FINAL_LIMIT + 10), { slack: { update: 'fail' } });
    expect(await housekeepingRound(t.deps)).toBe(0);
    expect(t.slack.calls).toHaveLength(FINAL_LIMIT);
  });

  it('a row without an expiry is never shown (logged)', async () => {
    const t = setup([row({ ...withMessage, status: 'cancelled', expiresAt: null })]);
    expect(await housekeepingRound(t.deps)).toBe(0);
    expect(t.logs).toEqual([`request ${ID}: no expiry stored, message not updated`]);
  });
});

describe('startLoops', () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('runs both rounds at once and again after their delay; stop ends both', async () => {
    const t = setup([]);
    const loops = startLoops(t.deps, { postEveryMs: 20, housekeepingEveryMs: 50 });
    await wait(110);
    await loops.stop();
    const posts = t.db.names().filter((n) => n === 'listToPost').length;
    const houses = t.db.names().filter((n) => n === 'expireDue').length;
    expect(posts).toBeGreaterThanOrEqual(3);
    expect(houses).toBeGreaterThanOrEqual(2);
    expect(houses).toBeLessThan(posts);
    const after = t.db.calls.length;
    await wait(80);
    expect(t.db.calls.length).toBe(after);
  });

  it('a failing round is logged and the loop goes on', async () => {
    const t = setup([]);
    let failures = 0;
    const db = {
      ...t.deps.db,
      listToPost: async () => {
        failures += 1;
        throw new Error('connection lost');
      },
    };
    const loops = startLoops({ ...t.deps, db }, { postEveryMs: 10, housekeepingEveryMs: 1000 });
    await wait(60);
    await loops.stop();
    expect(failures).toBeGreaterThanOrEqual(2);
    expect(t.logs).toContain('post round failed: Error');
  });

  it('stop waits for a round that is running, and no round starts after it', async () => {
    const t = setup([]);
    let finish: () => void = () => undefined;
    let started = 0;
    let finished = 0;
    const db = {
      ...t.deps.db,
      listToPost: async () => {
        started += 1;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        finished += 1;
        return { rows: [], dbNow: null };
      },
    };
    const loops = startLoops({ ...t.deps, db }, { postEveryMs: 5, housekeepingEveryMs: 1000 });
    await wait(10);
    let stopped = false;
    const stopping = loops.stop().then(() => {
      stopped = true;
    });
    await wait(10);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect([started, finished]).toEqual([1, 1]);
    await wait(30);
    expect(started).toBe(1);
  });
});