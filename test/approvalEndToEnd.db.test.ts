// End to end in the sandbox (design D3): the same wiring as src/scripts/approvals.ts (Bolt in Socket Mode +
// process.ts + the approval role's SQL + the store lock), against a local fake Slack (test/fakeSlack.ts), a fake
// store and a real, LOCAL Postgres as gateway_approver. Skipped unless GATEWAY_DB_TEST=1.
// Not covered here (needs the live run, D5): real Slack, the start checks against slack.com, Windows.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import pg, { type Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { refundRequestHash } from '../src/actions/refundInput.js';
import { createBoltApproval } from '../src/approvals/boltApp.js';
import { approvalsDb, handleClick, startLoops, type ProcessDeps } from '../src/approvals/process.js';
import { createSlackLogger } from '../src/approvals/slackLog.js';
import { approverPoolOptions } from '../src/approvals/startChecks.js';
import { tryLockStore } from '../src/db/approvals.js';
import { createPool, resolveDbSettings, type DbSettings } from '../src/db/dbSettings.js';
import { claimRefund, recordStep } from '../src/db/refundRequests.js';
import type { RefundPolicy } from '../src/policy/policyFile.js';
import type { StoreAdapter } from '../src/store/adapter.js';
import { FAKE_APP_TOKEN, FAKE_BOT_TOKEN, FAKE_TEAM, startFakeSlack, type FakeSlack } from './fakeSlack.js';

const ENABLED = process.env.GATEWAY_DB_TEST === '1';
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
const VERSION = '2026-12-17.1+aaaaaaaaaaaa';
const CHANNEL = 'C0FAKE00001';
const ALI = 'U0FAKEUSER1';
const STRANGER = 'U0FAKEUSER9';
const POLICY: RefundPolicy = {
  currency: 'USD',
  autoApproveMaxCents: 2500,
  returnWindowDays: 30,
  timeZone: 'UTC',
  refundableStatuses: ['completed'],
  allowPartialRefunds: true,
  policyVersion: '2026-12-18.1+cccccccccccc',
};

describe.skipIf(!ENABLED)('approval process end to end: fake Slack, real gateway_approver (GATEWAY_DB_TEST=1)', () => {
  let app: Pool;
  let approver: Pool;
  let counter = 0;

  function settingsFor(env: Record<string, string | undefined>, user: string, password: string): DbSettings {
    const resolved = resolveDbSettings({ ...env, DB_USER: user, DB_PASSWORD: password });
    if (!resolved.ok || resolved.settings === null || !LOCAL_HOSTS.includes(resolved.settings.host)) {
      throw new Error('GATEWAY_DB_TEST refuses to run against a database that is not on this machine');
    }
    return resolved.settings;
  }

  beforeAll(() => {
    const env = parseEnv(readFileSync(resolve(import.meta.dirname, '../.env'), 'utf8'));
    if (!env.DB_APPROVER_USER || !env.DB_APPROVER_PASSWORD) {
      throw new Error('GATEWAY_DB_TEST=1 needs DB_APPROVER_USER / DB_APPROVER_PASSWORD in .env');
    }
    app = createPool(settingsFor(env, env.DB_USER ?? '', env.DB_PASSWORD ?? ''));
    // The process's own options, but 2 connections: the role's limit of 5 is shared with other test files.
    const forApprover = settingsFor(env, env.DB_APPROVER_USER, env.DB_APPROVER_PASSWORD);
    approver = new pg.Pool({ ...approverPoolOptions(forApprover), max: 2 });
  });

  afterAll(async () => {
    await app?.end();
    await approver?.end();
  });

  async function pendingRequest(storeId: string, orderId: string): Promise<string> {
    counter += 1;
    const claim = await claimRefund(app, {
      storeId,
      orderId,
      amountCents: 8900,
      currency: 'USD',
      idempotencyKey: `ie2e-key-${counter}-${randomBytes(3).toString('hex')}`,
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

  async function rowOf(id: string) {
    const result = await approver.query(
      `select status, approver, store_refund_id, slack_channel, slack_message_ts
       from gateway.action_requests where id = $1`,
      [id],
    );
    return result.rows[0];
  }

  /** The row once the posting round has saved its message (polls up to 3 s). */
  async function savedMessage(id: string) {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const row = await rowOf(id);
      if (row?.slack_message_ts !== null && row?.slack_message_ts !== undefined) return row;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the message was never saved');
  }

  /** The script's wiring (src/scripts/approvals.ts), with fakes for Slack and the store. */
  async function startProcess(fake: FakeSlack, storeId: string) {
    const answers: { url: string; body: unknown }[] = [];
    const refunds: unknown[] = [];
    const logs: string[] = [];
    const slackLines: string[] = [];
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
      }),
      createRefund: async (request: unknown) => {
        refunds.push(request);
        return { outcome: 'created', storeRefundId: `s${refunds.length}`, amountCents: 8900 };
      },
    } as unknown as StoreAdapter;
    const lost: Error[] = [];
    const lock = await tryLockStore(approver, storeId, (error) => lost.push(error));
    if (lock === null) throw new Error('lock not taken');
    let deps: ProcessDeps | null = null;
    const bolt = createBoltApproval({
      appToken: FAKE_APP_TOKEN,
      botToken: FAKE_BOT_TOKEN,
      logger: createSlackLogger((level, line) => slackLines.push(`${level} ${line}`)),
      onClick: async (payload) => {
        if (deps !== null) await handleClick(deps, payload);
      },
      log: (line) => logs.push(line),
      slackApiUrl: fake.apiUrl,
      fetchFn: async (url, init) => {
        answers.push({ url, body: JSON.parse(String(init.body)) });
        return { status: 200 };
      },
    });
    deps = {
      db: approvalsDb(approver),
      slack: bolt.slack,
      adapter,
      storeId,
      platform: 'woocommerce',
      policy: POLICY,
      approval: { expiresAfterMinutes: 60, deniedCooldownDays: 7, policyVersion: VERSION },
      click: { teamId: FAKE_TEAM, channelId: CHANNEL, approverIds: [ALI] },
      now: () => new Date('2026-12-18T08:00:00Z'),
      log: (line) => logs.push(line),
      shown: new Set(),
    };
    await bolt.start();
    await fake.connected();
    const loops = startLoops(deps, { postEveryMs: 50, housekeepingEveryMs: 100 });
    const stop = async () => {
      await loops.stop();
      await bolt.stop(2000);
      await lock.release();
    };
    return { stop, answers, refunds, logs, slackLines, lost };
  }

  function click(id: string, ts: string, action = 'approve_refund', user = ALI) {
    return {
      type: 'block_actions',
      token: 'VerificationTokenNotKept1',
      team: { id: FAKE_TEAM },
      channel: { id: CHANNEL },
      user: { id: user },
      container: { message_ts: ts },
      actions: [{ action_id: action, value: id }],
      response_url: 'https://hooks.slack.com/actions/T0FAKE00001/1/secret-part',
    };
  }

  it('a waiting refund is posted, approved in "Slack", refunded, and its message shows the result', async () => {
    const fake = await startFakeSlack();
    const store = `ie2e-${randomBytes(4).toString('hex')}`;
    const id = await pendingRequest(store, '31');
    const p = await startProcess(fake, store);
    try {
      expect(await fake.waitFor(() => fake.calls.some((c) => c.method === 'chat.postMessage'))).toBe(true);
      const posted = await savedMessage(id);
      expect(posted).toMatchObject({ status: 'pending_approval', slack_channel: CHANNEL });
      const post = fake.calls.find((c) => c.method === 'chat.postMessage');
      expect(post?.token).toBe(FAKE_BOT_TOKEN);
      expect(post?.body).toMatchObject({ channel: CHANNEL, text: 'Refund needs approval: order 31, 89.00 USD' });

      const sent = fake.sendInteractive(click(id, posted.slack_message_ts));
      const ack = await fake.waitForAck(sent.envelopeId);
      expect((ack?.at ?? Infinity) - sent.at).toBeLessThan(250);
      expect(await fake.waitFor(() => p.answers.length === 1)).toBe(true);
      expect(await rowOf(id)).toMatchObject({ status: 'succeeded', approver: ALI, store_refund_id: 's1' });
      expect(p.refunds).toEqual([{ orderId: '31', amountCents: 8900, requestId: id }]);
      const updates = fake.calls.filter((c) => c.method === 'chat.update');
      expect(updates.map((c) => c.body.text)).toEqual([
        `Refund for order 31: Approved by <@${ALI}>: being sent to the store.`,
        `Refund for order 31: Approved by <@${ALI}>: refund recorded in the store (refund s1).`,
      ]);
      expect(updates.every((c) => c.body.ts === posted.slack_message_ts && c.token === FAKE_BOT_TOKEN)).toBe(true);
      expect(p.answers[0]).toEqual({
        url: 'https://hooks.slack.com/actions/T0FAKE00001/1/secret-part',
        body: {
          response_type: 'ephemeral',
          replace_original: false,
          text: `Approved by <@${ALI}>: refund recorded in the store (refund s1).`,
        },
      });

      // A second click on the same message: nothing new happens, the clicker hears why.
      const again = fake.sendInteractive(click(id, posted.slack_message_ts, 'deny_refund'));
      expect(await fake.waitForAck(again.envelopeId)).not.toBeNull();
      expect(await fake.waitFor(() => p.answers.length === 2)).toBe(true);
      expect((p.answers[1]?.body as { text: string }).text).toMatch(/^Already decided\. Approved by/);
      expect(p.refunds).toHaveLength(1);
      expect(await rowOf(id)).toMatchObject({ status: 'succeeded' });
    } finally {
      await p.stop();
      await fake.close();
    }
    expect(p.lost).toEqual([]);
    const all = [...p.logs, ...p.slackLines].join('\n');
    for (const secret of [FAKE_APP_TOKEN, FAKE_BOT_TOKEN, 'VerificationTokenNotKept1', 'secret-part', 'fake-ticket']) {
      expect(all).not.toContain(secret);
    }
  });

  it('Deny and a stranger\'s click, both acknowledged at once', async () => {
    const fake = await startFakeSlack();
    const store = `ie2e-${randomBytes(4).toString('hex')}`;
    const id = await pendingRequest(store, '32');
    const p = await startProcess(fake, store);
    try {
      const ts = (await savedMessage(id)).slack_message_ts;
      const stranger = fake.sendInteractive(click(id, ts, 'approve_refund', STRANGER));
      expect(await fake.waitForAck(stranger.envelopeId)).not.toBeNull();
      expect(await fake.waitFor(() => p.answers.length === 1)).toBe(true);
      expect((p.answers[0]?.body as { text: string }).text).toBe('You are not on the approver list. Nothing changed.');
      expect((await rowOf(id)).status).toBe('pending_approval');

      const deny = fake.sendInteractive(click(id, ts, 'deny_refund'));
      expect(await fake.waitForAck(deny.envelopeId)).not.toBeNull();
      expect(await fake.waitFor(() => p.answers.length === 2)).toBe(true);
      expect(await rowOf(id)).toMatchObject({ status: 'denied', approver: ALI });
      expect(p.refunds).toEqual([]);
      expect(fake.calls.filter((c) => c.method === 'chat.update').at(-1)?.body.text).toBe(
        `Refund for order 32: Denied by <@${ALI}>. Nothing was refunded.`,
      );
    } finally {
      await p.stop();
      await fake.close();
    }
  });

  it('a second process for the same store cannot take the lock; after stop it can', async () => {
    const fake = await startFakeSlack();
    const store = `ie2e-${randomBytes(4).toString('hex')}`;
    const p = await startProcess(fake, store);
    const never = () => undefined;
    try {
      expect(await tryLockStore(approver, store, never)).toBeNull();
    } finally {
      await p.stop();
      await fake.close();
    }
    const again = await tryLockStore(approver, store, never);
    expect(again).not.toBeNull();
    await again?.release();
  });

  it('leaves no connection checked out', async () => {
    for (const pool of [app, approver]) {
      expect(pool.totalCount).toBe(pool.idleCount);
      expect(pool.waitingCount).toBe(0);
    }
  });
});