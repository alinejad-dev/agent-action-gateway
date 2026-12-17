// Integration test of src/db/approvals.ts against a real, LOCAL Postgres with migrations 001 + 002 applied.
// Skipped unless GATEWAY_DB_TEST=1. Three connections from the sandbox's .env / .env.admin:
//   app       gateway_app: creates requests the way the MCP server does (claim -> pending_approval)
//   approver  gateway_approver: everything the approval process does (the role under test)
//   admin     postgres (table owner): ONLY to move a request's expiry into the past, in one transaction that
//             switches the update trigger off and on again (other sessions never see it off). Waiting for a
//             real expiry would take minutes: the trigger only accepts an expiry in the future.
// Never against Supabase (rows could never be removed). Every test uses its own random store_id.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import pg, { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cancelRequestHash } from '../src/actions/cancelInput.js';
import { refundRequestHash } from '../src/actions/refundInput.js';
import { planAfterApproval, rowAfterApprovedRefund } from '../src/approvals/recheck.js';
import {
  APPROVALS_ACTOR,
  decide,
  expireDue,
  listToPost,
  readRequest,
  recordNotApprover,
  saveMessage,
  tryLockStore,
  type DecideRequest,
} from '../src/db/approvals.js';
import { claimCancel } from '../src/db/cancelRequests.js';
import { createPool, poolOptions, resolveDbSettings, type DbSettings } from '../src/db/dbSettings.js';
import { claimRefund, recordStep } from '../src/db/refundRequests.js';
import type { RefundPolicy } from '../src/policy/policyFile.js';

const ENABLED = process.env.GATEWAY_DB_TEST === '1';
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
const VERSION = '2026-12-17.1+aaaaaaaaaaaa';
const NEEDS = { decision: 'NEEDS_APPROVAL', reasonCode: 'ABOVE_AUTO_LIMIT', policyVersion: VERSION } as const;
const APPROVER = 'U0ITEST01';
const OTHER_APPROVER = 'U0ITEST02';
const CHANNEL = 'C0ITEST0001';
const POLICY: RefundPolicy = {
  currency: 'USD',
  autoApproveMaxCents: 2500,
  returnWindowDays: 30,
  timeZone: 'UTC',
  refundableStatuses: ['completed'],
  allowPartialRefunds: true,
  policyVersion: '2026-12-17.2+bbbbbbbbbbbb',
};

describe.skipIf(!ENABLED)('approval process SQL as the real gateway_approver (GATEWAY_DB_TEST=1)', () => {
  let app: Pool;
  let approver: Pool;
  let admin: Pool;
  let counter = 0;

  function newStore(): string {
    return `iappr-${randomBytes(4).toString('hex')}`;
  }

  function nextTs(): string {
    counter += 1;
    return `1797491738.${String(counter).padStart(6, '0')}`;
  }

  /** A $89 refund request that waits for a person, made exactly like the MCP server makes it. */
  async function pendingRequest(storeId: string, orderId: string, amountCents = 8900): Promise<string> {
    counter += 1;
    const claim = await claimRefund(app, {
      storeId,
      orderId,
      amountCents,
      currency: 'USD',
      idempotencyKey: `iappr-key-${counter}`,
      requestHash: refundRequestHash(storeId, { orderId, amountCents, currency: 'USD' }),
      actor: 'stdio',
    });
    if (claim.outcome !== 'claimed') throw new Error(`expected claimed, got ${claim.outcome}`);
    await recordStep(app, {
      id: claim.row.id,
      expectedStatus: 'in_progress',
      change: { status: 'pending_approval', ...NEEDS, storeRefundId: null },
      audit: { eventType: 'decision', outcome: null, detail: {} },
      expiresAfterMinutes: 60,
    });
    return claim.row.id;
  }

  /** Moves the expiry into the past (see the header). */
  async function expireNow(id: string): Promise<void> {
    const client = await admin.connect();
    try {
      await client.query('begin');
      await client.query('alter table gateway.action_requests disable trigger action_requests_before_update');
      const result = await client.query(
        "update gateway.action_requests set expires_at = now() - interval '1 second' where id = $1",
        [id],
      );
      await client.query('alter table gateway.action_requests enable trigger action_requests_before_update');
      await client.query('commit');
      if (result.rowCount !== 1) throw new Error('expireNow: no such row');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  function click(id: string, storeId: string, decision: 'approve' | 'deny', user = APPROVER): DecideRequest {
    return { id, storeId, decision, approver: user, channel: CHANNEL, messageTs: nextTs() };
  }

  async function auditRows(requestId: string) {
    const result = await approver.query(
      `select event_type, tool, store_id, order_id, amount_cents, decision, reason_code, policy_version,
              outcome, store_refund_id, actor, detail
       from gateway.audit_log where request_id = $1 order by id`,
      [requestId],
    );
    return result.rows;
  }

  async function rawRow(id: string) {
    const result = await approver.query(
      `select status, approver, approval_decided_at, expires_at, slack_channel, slack_message_ts
       from gateway.action_requests where id = $1`,
      [id],
    );
    return result.rows[0];
  }

  async function sqlState(work: Promise<unknown>): Promise<string | undefined> {
    try {
      await work;
      return undefined;
    } catch (error) {
      return (error as { code?: string }).code;
    }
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
    // gateway_approver has a connection limit of 5, shared with the other test files: keep this pool small.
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

  it('the three connections are the app role, the approval role and the table owner', async () => {
    expect((await app.query('select current_user as u')).rows[0].u).toBe('gateway_app');
    expect((await approver.query('select current_user as u')).rows[0].u).toBe('gateway_approver');
    expect((await admin.query('select current_user as u')).rows[0].u).toBe('postgres');
  });

  describe('listToPost', () => {
    it('lists only waiting requests of this store without a message and not expired, oldest first', async () => {
      const store = newStore();
      const first = await pendingRequest(store, '1');
      const second = await pendingRequest(store, '2');
      const third = await pendingRequest(store, '3');
      const withMessage = await pendingRequest(store, '4');
      const denied = await pendingRequest(store, '5');
      const expired = await pendingRequest(store, '6');
      await pendingRequest(newStore(), '1'); // another store
      expect(await saveMessage(approver, { id: withMessage, storeId: store, channel: CHANNEL, messageTs: nextTs() }))
        .toBe(true);
      expect((await decide(approver, click(denied, store, 'deny'))).outcome).toBe('decided');
      await expireNow(expired);

      const listed = await listToPost(approver, { storeId: store, limit: 10 });
      expect(listed.rows.map((row) => row.id)).toEqual([first, second, third]);
      expect(listed.rows[0]).toMatchObject({
        storeId: store,
        orderId: '1',
        amountCents: 8900,
        currency: 'USD',
        status: 'pending_approval',
        decision: 'NEEDS_APPROVAL',
        reasonCode: 'ABOVE_AUTO_LIMIT',
        policyVersion: VERSION,
        approver: null,
        slackChannel: null,
        slackMessageTs: null,
      });
      // Expiry from the database clock, about 60 minutes after the database's now.
      const minutes = ((listed.rows[0]?.expiresAt?.getTime() ?? 0) - (listed.dbNow?.getTime() ?? 0)) / 60_000;
      expect(minutes).toBeGreaterThan(59);
      expect(minutes).toBeLessThanOrEqual(60);

      expect((await listToPost(approver, { storeId: store, limit: 2 })).rows.map((row) => row.id)).toEqual([
        first,
        second,
      ]);
    });

    it('nothing to post: no rows and no clock reading', async () => {
      expect(await listToPost(approver, { storeId: newStore(), limit: 10 })).toEqual({ rows: [], dbNow: null });
    });
  });

  describe('saveMessage', () => {
    it('saves the message reference once', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '10');
      const ts = nextTs();
      expect(await saveMessage(approver, { id, storeId: store, channel: CHANNEL, messageTs: ts })).toBe(true);
      expect(await rawRow(id)).toMatchObject({ slack_channel: CHANNEL, slack_message_ts: ts });
      expect(await saveMessage(approver, { id, storeId: store, channel: CHANNEL, messageTs: nextTs() })).toBe(false);
      expect((await rawRow(id)).slack_message_ts).toBe(ts);
      // Saving a message is not an audit event: only the server's decision entry exists.
      expect((await auditRows(id)).map((row) => row.event_type)).toEqual(['decision']);
    });

    it('does not save on a decided request or for another store', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '11');
      const elsewhere = { id, storeId: newStore(), channel: CHANNEL, messageTs: nextTs() };
      expect(await saveMessage(approver, elsewhere)).toBe(false);
      await decide(approver, click(id, store, 'deny'));
      expect(await saveMessage(approver, { id, storeId: store, channel: CHANNEL, messageTs: nextTs() })).toBe(false);
      expect((await rawRow(id)).slack_message_ts).toBeNull();
    });
  });

  describe('decide', () => {
    it('approve: status, approver and decision time (database clock) + an approval audit entry', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '20');
      const request = click(id, store, 'approve');
      const result = await decide(approver, request);
      expect(result).toMatchObject({ outcome: 'decided', row: { id, status: 'approved', approver: APPROVER } });
      const raw = await rawRow(id);
      expect(raw.approval_decided_at).toBeInstanceOf(Date);
      const dbNow = (await approver.query('select now() as now')).rows[0].now as Date;
      expect(Math.abs(dbNow.getTime() - raw.approval_decided_at.getTime())).toBeLessThan(10_000);
      expect((await auditRows(id))[1]).toEqual({
        event_type: 'approval',
        tool: 'request_refund',
        store_id: store,
        order_id: '20',
        amount_cents: 8900,
        decision: 'NEEDS_APPROVAL',
        reason_code: 'ABOVE_AUTO_LIMIT',
        policy_version: VERSION,
        outcome: 'approved',
        store_refund_id: null,
        actor: `slack:${APPROVER}`,
        detail: { channel: CHANNEL, messageTs: request.messageTs },
      });
    });

    it('deny, then a second click (approve): not_open, nothing changes, no second audit entry', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '21');
      expect((await decide(approver, click(id, store, 'deny'))).outcome).toBe('decided');
      const second = await decide(approver, click(id, store, 'approve', OTHER_APPROVER));
      expect(second).toMatchObject({
        outcome: 'not_open',
        pastExpiry: false,
        row: { status: 'denied', approver: APPROVER },
      });
      expect((await auditRows(id)).map((row) => `${row.event_type}/${row.outcome}`)).toEqual([
        'decision/null',
        'approval/denied',
      ]);
    });

    it('after the expiry: not_open with pastExpiry, still pending, no audit entry', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '22');
      await expireNow(id);
      const result = await decide(approver, click(id, store, 'approve'));
      expect(result).toMatchObject({ outcome: 'not_open', pastExpiry: true, row: { status: 'pending_approval' } });
      expect((await rawRow(id)).approver).toBeNull();
      expect(await auditRows(id)).toHaveLength(1);
    });

    it('an unknown request, another store, or a cancel request: not_found', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '23');
      expect(await decide(approver, click('00000000-0000-4000-8000-000000000000', store, 'approve'))).toEqual({
        outcome: 'not_found',
      });
      expect(await decide(approver, click(id, newStore(), 'approve'))).toEqual({ outcome: 'not_found' });
      const cancel = await claimCancel(app, {
        storeId: store,
        orderId: '24',
        idempotencyKey: 'iappr-cancel-1',
        requestHash: cancelRequestHash(store, { orderId: '24' }),
        actor: 'stdio',
      });
      if (cancel.outcome !== 'claimed') throw new Error('expected claimed');
      expect(await decide(approver, click(cancel.row.id, store, 'approve'))).toEqual({ outcome: 'not_found' });
      expect(await readRequest(approver, { id: cancel.row.id, storeId: store })).toBeNull();
      expect((await rawRow(id)).status).toBe('pending_approval');
    });

    it('ten clicks at the same moment (approve and deny, two people): exactly one decision', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '25');
      const clicks = Array.from({ length: 10 }, (_, i) =>
        decide(approver, click(id, store, i % 2 === 0 ? 'approve' : 'deny', i % 3 === 0 ? OTHER_APPROVER : APPROVER)),
      );
      const results = await Promise.all(clicks);
      expect(results.filter((r) => r.outcome === 'decided')).toHaveLength(1);
      expect(results.filter((r) => r.outcome === 'not_open')).toHaveLength(9);
      expect((await auditRows(id)).filter((row) => row.event_type === 'approval')).toHaveLength(1);
    });
  });

  describe('the database rules themselves (the three probe-only mutants of session 33)', () => {
    it('approve after the expiry is refused by the trigger, even without our WHERE', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '30');
      await expireNow(id);
      const update = approver.query(
        "update gateway.action_requests set status = 'approved', approver = $2 where id = $1",
        [id, APPROVER],
      );
      expect(await sqlState(update)).toBe('23514');
      expect((await rawRow(id)).status).toBe('pending_approval');
    });

    it('the approver cannot be changed after the decision', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '31');
      await decide(approver, click(id, store, 'approve'));
      const update = approver.query('update gateway.action_requests set approver = $2 where id = $1', [
        id,
        OTHER_APPROVER,
      ]);
      expect(await sqlState(update)).toBe('23514');
      expect((await rawRow(id)).approver).toBe(APPROVER);
    });

    it('the Slack message reference cannot be changed once saved', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '32');
      const ts = nextTs();
      await saveMessage(approver, { id, storeId: store, channel: CHANNEL, messageTs: ts });
      const update = approver.query('update gateway.action_requests set slack_message_ts = $2 where id = $1', [
        id,
        nextTs(),
      ]);
      expect(await sqlState(update)).toBe('23514');
      expect((await rawRow(id)).slack_message_ts).toBe(ts);
    });

    it('the app role cannot decide (42501), and cannot write an approval audit entry', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '33');
      const update = app.query(
        "update gateway.action_requests set status = 'approved', approver = $2 where id = $1",
        [id, APPROVER],
      );
      expect(await sqlState(update)).toBe('42501');
      const audit = app.query(
        `insert into gateway.audit_log (request_id, event_type, tool, store_id, order_id, outcome, actor, detail)
         values ($1, 'approval', 'request_refund', $2, '33', 'approved', 'stdio', '{}')`,
        [id, store],
      );
      expect(await sqlState(audit)).toBe('42501');
    });
  });

  describe('after an approval: recordStep as gateway_approver (B9)', () => {
    async function approvedRequest(store: string, orderId: string) {
      const id = await pendingRequest(store, orderId);
      const result = await decide(approver, click(id, store, 'approve'));
      if (result.outcome !== 'decided') throw new Error('expected decided');
      return result.row;
    }

    it('store refund created -> succeeded, audit execution by the approval process', async () => {
      const store = newStore();
      const row = await approvedRequest(store, '40');
      const finished = await recordStep(approver, {
        id: row.id,
        expectedStatus: 'approved',
        change: rowAfterApprovedRefund(row, { outcome: 'created', storeRefundId: '39', amountCents: 8900 }),
        audit: {
          eventType: 'execution',
          outcome: 'created',
          detail: { storeAmountCents: 8900 },
          actor: APPROVALS_ACTOR,
        },
      });
      expect(finished).toMatchObject({ status: 'succeeded', decision: 'NEEDS_APPROVAL', storeRefundId: '39' });
      expect((await auditRows(row.id)).at(-1)).toMatchObject({
        event_type: 'execution',
        outcome: 'created',
        actor: 'approvals',
        policy_version: VERSION,
        store_refund_id: '39',
      });
    });

    it('the fresh check rejects -> rejected with the current policy version', async () => {
      const store = newStore();
      const row = await approvedRequest(store, '41');
      const order = {
        orderId: '41',
        status: 'refunded' as const,
        paid: true,
        currency: 'USD',
        totalCents: 8900,
        refundedCents: 8900,
        deliveredOn: '2026-12-10',
      };
      const plan = planAfterApproval(order, row, POLICY, new Date('2026-12-17T10:00:00Z'));
      if (plan.action !== 'reject') throw new Error('expected reject');
      const finished = await recordStep(approver, {
        id: row.id,
        expectedStatus: 'approved',
        change: plan.change,
        audit: { eventType: 'decision', outcome: null, detail: { step: 'approved-recheck' }, actor: APPROVALS_ACTOR },
      });
      expect(finished).toMatchObject({ status: 'rejected', decision: 'REJECT', reasonCode: 'ALREADY_REFUNDED' });
      expect((await auditRows(row.id)).at(-1)).toMatchObject({
        event_type: 'decision',
        policy_version: POLICY.policyVersion,
        actor: 'approvals',
      });
    });

    it('a finished request can no longer be changed by the approval role (RLS hides it)', async () => {
      const store = newStore();
      const row = await approvedRequest(store, '42');
      await recordStep(approver, {
        id: row.id,
        expectedStatus: 'approved',
        change: rowAfterApprovedRefund(row, { outcome: 'unknown' }),
        audit: { eventType: 'execution', outcome: 'unknown', detail: {}, actor: APPROVALS_ACTOR },
      });
      const again = approver.query("update gateway.action_requests set status = 'failed' where id = $1", [row.id]);
      expect(await again).toMatchObject({ rowCount: 0 });
    });
  });

  describe('recordNotApprover and readRequest', () => {
    it('audits a refusal on the clicked request (no amount, no decision)', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '50');
      expect(await recordNotApprover(approver, { requestId: id, storeId: store, userId: 'U0NOTALLOWED' })).toBe(true);
      expect((await auditRows(id)).at(-1)).toEqual({
        event_type: 'refusal',
        tool: 'request_refund',
        store_id: store,
        order_id: '50',
        amount_cents: null,
        decision: null,
        reason_code: null,
        policy_version: null,
        outcome: 'NOT_APPROVER',
        store_refund_id: null,
        actor: 'slack:U0NOTALLOWED',
        detail: {},
      });
      expect((await rawRow(id)).status).toBe('pending_approval');
    });

    it('writes nothing for an unknown request or another store', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '51');
      expect(await recordNotApprover(approver, { requestId: id, storeId: newStore(), userId: 'U0NOTALLOWED' })).toBe(
        false,
      );
      expect(
        await recordNotApprover(approver, {
          requestId: '00000000-0000-4000-8000-000000000000',
          storeId: store,
          userId: 'U0NOTALLOWED',
        }),
      ).toBe(false);
      expect(await auditRows(id)).toHaveLength(1);
    });

    it('readRequest returns the row of this store only', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '52');
      expect(await readRequest(approver, { id, storeId: store })).toMatchObject({ id, orderId: '52' });
      expect(await readRequest(approver, { id, storeId: newStore() })).toBeNull();
    });
  });

  describe('expireDue', () => {
    it('expires only due requests of this store, each with an approval/expired audit entry', async () => {
      const store = newStore();
      const due1 = await pendingRequest(store, '60');
      const due2 = await pendingRequest(store, '61');
      const notYet = await pendingRequest(store, '62');
      const decided = await pendingRequest(store, '63');
      await decide(approver, click(decided, store, 'deny'));
      const otherStore = newStore();
      const elsewhere = await pendingRequest(otherStore, '60');
      for (const id of [due1, due2, elsewhere]) await expireNow(id);

      const expired = await expireDue(approver, { storeId: store, limit: 50 });
      expect(expired.map((row) => row.id).sort()).toEqual([due1, due2].sort());
      expect(expired.every((row) => row.status === 'expired')).toBe(true);
      expect((await rawRow(due1)).approval_decided_at).toBeInstanceOf(Date);
      expect((await auditRows(due1)).at(-1)).toMatchObject({
        event_type: 'approval',
        outcome: 'expired',
        actor: 'approvals',
        amount_cents: 8900,
        decision: 'NEEDS_APPROVAL',
      });
      expect((await rawRow(notYet)).status).toBe('pending_approval');
      expect((await rawRow(decided)).status).toBe('denied');
      expect((await rawRow(elsewhere)).status).toBe('pending_approval');
      expect(await expireDue(approver, { storeId: store, limit: 50 })).toEqual([]);
    });

    it('takes at most "limit" requests per round', async () => {
      const store = newStore();
      const ids = [await pendingRequest(store, '70'), await pendingRequest(store, '71')];
      for (const id of ids) await expireNow(id);
      expect(await expireDue(approver, { storeId: store, limit: 1 })).toHaveLength(1);
      expect(await expireDue(approver, { storeId: store, limit: 1 })).toHaveLength(1);
      expect(await expireDue(approver, { storeId: store, limit: 1 })).toHaveLength(0);
    });

    it('an expired request frees the order for a new request', async () => {
      const store = newStore();
      const id = await pendingRequest(store, '72');
      await expireNow(id);
      await expireDue(approver, { storeId: store, limit: 50 });
      await expect(pendingRequest(store, '72')).resolves.toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  describe('tryLockStore', () => {
    it('one process per store: a second lock is refused until the first is released', async () => {
      const store = newStore();
      const first = await tryLockStore(approver, store);
      expect(first).not.toBeNull();
      expect(await tryLockStore(approver, store)).toBeNull();
      await first?.release();
      await first?.release(); // twice is fine
      const again = await tryLockStore(approver, store);
      expect(again).not.toBeNull();
      await again?.release();
    });

    it('another store has its own lock', async () => {
      const a = await tryLockStore(approver, newStore());
      const b = await tryLockStore(approver, newStore());
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
      await a?.release();
      await b?.release();
    });
  });

  it('leaves no connection checked out', async () => {
    for (const pool of [app, approver, admin]) {
      expect(pool.totalCount).toBe(pool.idleCount);
      expect(pool.waitingCount).toBe(0);
    }
  });
});