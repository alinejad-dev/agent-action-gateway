// The approval process's logic (src/approvals/process.ts) against a real, LOCAL Postgres with migrations
// 001 + 002, as the real gateway_approver. Slack and the store are fakes; every database rule is real.
// Skipped unless GATEWAY_DB_TEST=1. Connections from the sandbox's .env / .env.admin:
//   app       gateway_app: creates requests the way the MCP server does, and cancels like requests:cancel-pending
//   approver  gateway_approver: the process (approvalsDb), max 2 (the role's limit of 5 is shared with other files)
//   admin     postgres (table owner): ONLY to move an expiry into the past (trigger off and on in one transaction)
// Never against Supabase (rows could never be removed). Every test uses its own random store_id.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import pg, { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { refundRequestHash } from '../src/actions/refundInput.js';
import { NOT_APPROVER_TEXT } from '../src/approvals/click.js';
import {
  approvalsDb,
  EXPIRED_TEXT,
  FINAL_LIMIT,
  handleClick,
  housekeepingRound,
  NOT_READY_TEXT,
  OTHER_MESSAGE_TEXT,
  postRound,
  type ProcessDeps,
  type SlackApi,
} from '../src/approvals/process.js';
import { createPool, poolOptions, resolveDbSettings, type DbSettings } from '../src/db/dbSettings.js';
import { cancelPendingRefund, claimRefund, recordStep } from '../src/db/refundRequests.js';
import type { ApprovalPolicy, RefundPolicy } from '../src/policy/policyFile.js';
import type { OrderSnapshot, RefundResult, StoreAdapter } from '../src/store/adapter.js';

const ENABLED = process.env.GATEWAY_DB_TEST === '1';
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
const VERSION = '2026-12-17.1+aaaaaaaaaaaa';
const TEAM = 'T0ITEST0001';
const CHANNEL = 'C0ITEST0001';
const ALI = 'U0ITEST01';
const OTHER_APPROVER = 'U0ITEST02';
const STRANGER = 'U0ITEST99';
const RESPONSE_URL = 'https://hooks.slack.com/actions/T0ITEST0001/1/abc';
const POLICY: RefundPolicy = {
  currency: 'USD',
  autoApproveMaxCents: 2500,
  returnWindowDays: 30,
  timeZone: 'UTC',
  refundableStatuses: ['completed'],
  allowPartialRefunds: true,
  policyVersion: '2026-12-18.1+cccccccccccc',
};
const APPROVAL: ApprovalPolicy = { expiresAfterMinutes: 60, deniedCooldownDays: 7, policyVersion: VERSION };

describe.skipIf(!ENABLED)('approval process logic on the real gateway_approver (GATEWAY_DB_TEST=1)', () => {
  let app: Pool;
  let approver: Pool;
  let admin: Pool;
  let counter = 0;

  function newStore(): string {
    return `iproc-${randomBytes(4).toString('hex')}`;
  }

  async function pendingRequest(storeId: string, orderId: string): Promise<string> {
    counter += 1;
    const claim = await claimRefund(app, {
      storeId,
      orderId,
      amountCents: 8900,
      currency: 'USD',
      idempotencyKey: `iproc-key-${counter}`,
      requestHash: refundRequestHash(storeId, { orderId, amountCents: 8900, currency: 'USD' }),
      actor: 'stdio',
    });
    if (claim.outcome !== 'claimed') throw new Error(`expected claimed, got ${claim.outcome}`);
    await recordStep(app, {
      id: claim.row.id,
      expectedStatus: 'in_progress',
      change: {
        status: 'pending_approval',
        decision: 'NEEDS_APPROVAL',
        reasonCode: 'ABOVE_AUTO_LIMIT',
        policyVersion: VERSION,
        storeRefundId: null,
      },
      audit: { eventType: 'decision', outcome: null, detail: {} },
      expiresAfterMinutes: 60,
    });
    return claim.row.id;
  }

  async function expireNow(id: string): Promise<void> {
    const client = await admin.connect();
    try {
      await client.query('begin');
      await client.query('alter table gateway.action_requests disable trigger action_requests_before_update');
      await client.query(
        "update gateway.action_requests set expires_at = now() - interval '1 second' where id = $1",
        [id],
      );
      await client.query('alter table gateway.action_requests enable trigger action_requests_before_update');
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  async function rowOf(id: string) {
    const result = await approver.query(
      `select status, decision, reason_code, policy_version, store_refund_id, approver, slack_channel,
              slack_message_ts from gateway.action_requests where id = $1`,
      [id],
    );
    return result.rows[0];
  }

  async function audits(id: string) {
    const result = await approver.query(
      'select event_type, outcome, actor, detail from gateway.audit_log where request_id = $1 order by id',
      [id],
    );
    return result.rows as { event_type: string; outcome: string | null; actor: string; detail: Record<string, unknown> }[];
  }

  function world(storeId: string, options: { order?: OrderSnapshot; refund?: RefundResult } = {}) {
    const slackCalls: { name: string; ts?: string; text: string }[] = [];
    let posted = 0;
    const slack: SlackApi = {
      postMessage: async (_channel, message) => {
        posted += 1;
        slackCalls.push({ name: 'post', text: message.text });
        return { ok: true, ts: `1797491800.${String(posted).padStart(6, '0')}` };
      },
      updateMessage: async (_channel, ts, message) => {
        slackCalls.push({ name: 'update', ts, text: message.text });
        return { ok: true };
      },
      respond: async (_url, text) => {
        slackCalls.push({ name: 'respond', text });
        return { ok: true };
      },
    };
    const refunds: unknown[] = [];
    const adapter = {
      platform: 'woocommerce',
      getOrder: async (orderId: string) => ({
        orderId,
        status: 'completed',
        paid: true,
        currency: 'USD',
        totalCents: 8900,
        refundedCents: 0,
        deliveredOn: '2026-12-10',
        ...options.order,
      }),
      createRefund: async (request: unknown) => {
        refunds.push(request);
        return options.refund ?? { outcome: 'created', storeRefundId: `r${refunds.length}`, amountCents: 8900 };
      },
    } as unknown as StoreAdapter;
    const logs: string[] = [];
    const deps: ProcessDeps = {
      db: approvalsDb(approver),
      slack,
      adapter,
      storeId,
      platform: 'woocommerce',
      policy: POLICY,
      approval: APPROVAL,
      click: { teamId: TEAM, channelId: CHANNEL, approverIds: [ALI, OTHER_APPROVER] },
      now: () => new Date('2026-12-18T08:00:00Z'),
      log: (line) => logs.push(line),
      shown: new Set(),
    };
    return { deps, slackCalls, refunds, logs };
  }

  function payload(id: string, ts: string, action = 'approve_refund', user = ALI) {
    return {
      type: 'block_actions',
      token: 'not-kept',
      team: { id: TEAM },
      channel: { id: CHANNEL },
      user: { id: user },
      container: { message_ts: ts },
      actions: [{ action_id: action, value: id }],
      response_url: RESPONSE_URL,
    };
  }

  function settingsFor(env: Record<string, string | undefined>, user: string, password: string): DbSettings {
    const resolved = resolveDbSettings({ ...env, DB_USER: user, DB_PASSWORD: password });
    if (!resolved.ok || resolved.settings === null || !LOCAL_HOSTS.includes(resolved.settings.host)) {
      throw new Error('GATEWAY_DB_TEST refuses to run against a database that is not on this machine');
    }
    return resolved.settings;
  }

  beforeAll(() => {
    const env = parseEnv(readFileSync(resolve(import.meta.dirname, '../.env'), 'utf8'));
    const adminEnv = parseEnv(readFileSync(resolve(import.meta.dirname, '../.env.admin'), 'utf8'));
    if (!env.DB_APPROVER_USER || !env.DB_APPROVER_PASSWORD || !adminEnv.DB_ADMIN_USER) {
      throw new Error('GATEWAY_DB_TEST=1 needs DB_APPROVER_* in .env and DB_ADMIN_* in .env.admin');
    }
    app = createPool(settingsFor(env, env.DB_USER ?? '', env.DB_PASSWORD ?? ''));
    approver = new pg.Pool({
      ...poolOptions(settingsFor(env, env.DB_APPROVER_USER, env.DB_APPROVER_PASSWORD)),
      max: 2,
    });
    admin = new pg.Pool({
      ...poolOptions(settingsFor(env, adminEnv.DB_ADMIN_USER, adminEnv.DB_ADMIN_PASSWORD ?? '')),
      max: 1,
    });
  });

  afterAll(async () => {
    await app?.end();
    await approver?.end();
    await admin?.end();
  });

  it('post -> Approve -> refund: every step saved by the right role, with its audit entry', async () => {
    const store = newStore();
    const id = await pendingRequest(store, '10');
    const w = world(store);
    expect(await postRound(w.deps)).toBe(1);
    expect(await postRound(w.deps)).toBe(0); // saved: never posted twice
    const posted = await rowOf(id);
    expect(posted).toMatchObject({ status: 'pending_approval', slack_channel: CHANNEL });

    await handleClick(w.deps, payload(id, posted.slack_message_ts));
    expect(w.refunds).toEqual([{ orderId: '10', amountCents: 8900, requestId: id }]);
    expect(await rowOf(id)).toMatchObject({
      status: 'succeeded',
      decision: 'NEEDS_APPROVAL',
      reason_code: 'ABOVE_AUTO_LIMIT',
      policy_version: VERSION,
      store_refund_id: 'r1',
      approver: ALI,
    });
    const entries = await audits(id);
    expect(entries.map((e) => [e.event_type, e.outcome, e.actor])).toEqual([
      ['decision', null, 'stdio'],
      ['approval', 'approved', `slack:${ALI}`],
      ['execution', 'created', 'approvals'],
    ]);
    expect(entries[2]?.detail).toMatchObject({
      step: 'approved-recheck',
      today: '2026-12-18',
      recheck: { decision: 'NEEDS_APPROVAL', policyVersion: POLICY.policyVersion },
      storeAmountCents: 8900,
    });
    expect(w.slackCalls.at(-1)).toEqual({
      name: 'respond',
      text: `Approved by <@${ALI}>: refund recorded in the store (refund r1).`,
    });
    // The click already showed the final result: the next round sends nothing.
    expect(await housekeepingRound(w.deps)).toBe(0);
  });

  it('Deny: denied by the person, nothing sent to the store', async () => {
    const store = newStore();
    const id = await pendingRequest(store, '11');
    const w = world(store);
    await postRound(w.deps);
    await handleClick(w.deps, payload(id, (await rowOf(id)).slack_message_ts, 'deny_refund'));
    expect(await rowOf(id)).toMatchObject({ status: 'denied', approver: ALI });
    expect(w.refunds).toEqual([]);
    expect((await audits(id)).at(-1)).toMatchObject({ event_type: 'approval', outcome: 'denied', actor: `slack:${ALI}` });
  });

  it('the fresh check rejects: rejected with the CURRENT policy version, nothing sent', async () => {
    const store = newStore();
    const id = await pendingRequest(store, '12');
    const w = world(store, { order: { orderId: '12', status: 'refunded', refundedCents: 8900 } as OrderSnapshot });
    await postRound(w.deps);
    await handleClick(w.deps, payload(id, (await rowOf(id)).slack_message_ts));
    expect(w.refunds).toEqual([]);
    expect(await rowOf(id)).toMatchObject({
      status: 'rejected',
      decision: 'REJECT',
      reason_code: 'ALREADY_REFUNDED',
      policy_version: POLICY.policyVersion,
    });
    expect((await audits(id)).at(-1)).toMatchObject({ event_type: 'decision', outcome: null, actor: 'approvals' });
  });

  it('the store does not confirm: unknown, and the message says not to refund by hand', async () => {
    const store = newStore();
    const id = await pendingRequest(store, '13');
    const w = world(store, { refund: { outcome: 'unknown' } });
    await postRound(w.deps);
    await handleClick(w.deps, payload(id, (await rowOf(id)).slack_message_ts));
    expect(await rowOf(id)).toMatchObject({ status: 'unknown', store_refund_id: null });
    expect((await audits(id)).at(-1)).toMatchObject({ event_type: 'execution', outcome: 'unknown' });
    expect(w.slackCalls.at(-1)?.text).toContain('Do not refund by hand');
  });

  it('ten clicks at once (approve and deny, two people): one decision, at most one refund, one approval entry', async () => {
    const store = newStore();
    const id = await pendingRequest(store, '14');
    const w = world(store);
    await postRound(w.deps);
    const ts = (await rowOf(id)).slack_message_ts;
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        handleClick(w.deps, payload(id, ts, i % 2 === 0 ? 'approve_refund' : 'deny_refund', i < 5 ? ALI : OTHER_APPROVER)),
      ),
    );
    const final = await rowOf(id);
    const entries = (await audits(id)).filter((e) => e.event_type === 'approval');
    expect(entries).toHaveLength(1);
    expect(w.refunds).toHaveLength(final.status === 'succeeded' ? 1 : 0);
    expect(['succeeded', 'denied']).toContain(final.status);
    const answers = w.slackCalls.filter((c) => c.name === 'respond');
    expect(answers).toHaveLength(10);
    expect(answers.filter((a) => a.text.startsWith('Already decided.'))).toHaveLength(9);
  });

  it('not an approver: refusal audited by the clicker, request unchanged', async () => {
    const store = newStore();
    const id = await pendingRequest(store, '15');
    const w = world(store);
    await postRound(w.deps);
    await handleClick(w.deps, payload(id, (await rowOf(id)).slack_message_ts, 'approve_refund', STRANGER));
    expect((await rowOf(id)).status).toBe('pending_approval');
    expect((await audits(id)).at(-1)).toMatchObject({
      event_type: 'refusal',
      outcome: 'NOT_APPROVER',
      actor: `slack:${STRANGER}`,
    });
    expect(w.slackCalls.at(-1)).toEqual({ name: 'respond', text: NOT_APPROVER_TEXT });
  });

  it('expiry: a click after the time is refused; the round expires it and updates the message', async () => {
    const store = newStore();
    const id = await pendingRequest(store, '16');
    const w = world(store);
    await postRound(w.deps);
    const ts = (await rowOf(id)).slack_message_ts;
    await expireNow(id);
    await handleClick(w.deps, payload(id, ts));
    expect((await rowOf(id)).status).toBe('pending_approval');
    expect(w.slackCalls.at(-1)).toEqual({ name: 'respond', text: EXPIRED_TEXT });
    expect(await housekeepingRound(w.deps)).toBe(1);
    expect((await rowOf(id)).status).toBe('expired');
    expect(w.slackCalls.at(-1)).toEqual({
      name: 'update',
      ts,
      text: 'Refund for order 16: Expired: nobody decided in time. Nothing was refunded.',
    });
    expect((await audits(id)).at(-1)).toMatchObject({ event_type: 'approval', outcome: 'expired', actor: 'approvals' });
    expect(w.refunds).toEqual([]);
  });

  it('cancelled by an operator (requests:cancel-pending): the next round updates the message', async () => {
    const store = newStore();
    const id = await pendingRequest(store, '17');
    const w = world(store);
    await postRound(w.deps);
    const ts = (await rowOf(id)).slack_message_ts;
    expect((await cancelPendingRefund(app, { id, storeId: store })).outcome).toBe('cancelled');
    expect(await housekeepingRound(w.deps)).toBe(1);
    expect(w.slackCalls.at(-1)).toEqual({
      name: 'update',
      ts,
      text: 'Refund for order 17: Cancelled by an operator. Nothing was refunded.',
    });
    // A late click on the old message: the stored result again, nothing decided.
    await handleClick(w.deps, payload(id, ts));
    expect((await rowOf(id)).status).toBe('cancelled');
    expect(w.slackCalls.at(-1)?.text).toBe('Already decided. Cancelled by an operator. Nothing was refunded.');
  });

  it('a click from another message: nothing decided or updated, a clear answer; the saved one still works', async () => {
    const store = newStore();
    const small = await pendingRequest(store, '19');
    const other = await pendingRequest(store, '20');
    const w = world(store);
    expect(await postRound(w.deps)).toBe(2);
    const smallRow = await rowOf(small);
    const otherRow = await rowOf(other);
    await handleClick(w.deps, payload(other, smallRow.slack_message_ts)); // another request's message
    await handleClick(w.deps, payload(other, '1797491700.000001', 'deny_refund')); // an older copy
    expect(w.slackCalls.slice(2)).toEqual([
      { name: 'respond', text: OTHER_MESSAGE_TEXT },
      { name: 'respond', text: OTHER_MESSAGE_TEXT },
    ]);
    expect(await rowOf(small)).toEqual(smallRow);
    expect(await rowOf(other)).toEqual(otherRow);
    expect(w.refunds).toEqual([]);
    expect(await audits(other)).toHaveLength(1);

    await handleClick(w.deps, payload(other, otherRow.slack_message_ts));
    expect((await rowOf(other)).status).toBe('succeeded');
    expect(await rowOf(small)).toEqual(smallRow);
    // An older copy clicked after the decision: still only the private answer.
    await handleClick(w.deps, payload(other, '1797491700.000001'));
    expect(w.slackCalls.at(-1)).toEqual({ name: 'respond', text: OTHER_MESSAGE_TEXT });
    expect(w.refunds).toHaveLength(1);
    expect(await housekeepingRound(w.deps)).toBe(0);
  });

  it('a click before the message is saved: nothing decided, "click again"; the same click afterwards decides', async () => {
    const store = newStore();
    const id = await pendingRequest(store, '21');
    const w = world(store);
    let early: unknown = null;
    const db = {
      ...w.deps.db,
      saveMessage: async (message: Parameters<ProcessDeps['db']['saveMessage']>[0]) => {
        early = payload(id, message.messageTs);
        await handleClick(w.deps, early);
        return w.deps.db.saveMessage(message);
      },
    };
    expect(await postRound({ ...w.deps, db })).toBe(1);
    expect(w.slackCalls.at(-1)).toEqual({ name: 'respond', text: NOT_READY_TEXT });
    expect(await rowOf(id)).toMatchObject({ status: 'pending_approval', approver: null });
    expect(w.refunds).toEqual([]);
    await handleClick(w.deps, early);
    expect((await rowOf(id)).status).toBe('succeeded');
    expect(w.refunds).toHaveLength(1);
  });

  it('more than one page of results: each message updated once, a newer result is not hidden by shown ones', async () => {
    const store = newStore();
    const w = world(store);
    const cancelled = async (orderId: string) => {
      const id = await pendingRequest(store, orderId);
      const messageTs = `1797491900.${orderId.padStart(6, '0')}`;
      expect(await w.deps.db.saveMessage({ id, storeId: store, channel: CHANNEL, messageTs })).toBe(true);
      expect((await cancelPendingRefund(app, { id, storeId: store })).outcome).toBe('cancelled');
      return messageTs;
    };
    for (let i = 0; i < FINAL_LIMIT + 5; i += 1) await cancelled(`${1000 + i}`);
    expect(await housekeepingRound(w.deps)).toBe(FINAL_LIMIT);
    expect(await housekeepingRound(w.deps)).toBe(5);
    expect(await housekeepingRound(w.deps)).toBe(0);
    const updated = w.slackCalls.filter((c) => c.name === 'update').map((c) => c.ts);
    expect(updated).toHaveLength(FINAL_LIMIT + 5);
    expect(new Set(updated).size).toBe(FINAL_LIMIT + 5);
    const newest = await cancelled('2000');
    expect(await housekeepingRound(w.deps)).toBe(1);
    expect(w.slackCalls.at(-1)?.ts).toBe(newest);
  }, 30_000);

  it('a click on a request of another store is "unknown" and changes nothing', async () => {
    const store = newStore();
    const id = await pendingRequest(store, '18');
    const w = world(newStore());
    await handleClick(w.deps, payload(id, '1797491800.000001'));
    expect((await rowOf(id)).status).toBe('pending_approval');
    expect(w.slackCalls.at(-1)?.text).toBe('Unknown request. Nothing changed.');
  });

  it('leaves no connection checked out', async () => {
    for (const pool of [app, approver, admin]) {
      expect(pool.totalCount).toBe(pool.idleCount);
      expect(pool.waitingCount).toBe(0);
    }
  });
});