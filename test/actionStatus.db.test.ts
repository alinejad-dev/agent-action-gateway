// get_action_status against a real, LOCAL Postgres as the app role from .env: the tool's own handler, the real SELECT.
// Skipped unless GATEWAY_DB_TEST=1. Never against Supabase (rows could never be removed). Random store_id per run.
// The statuses that need a person (approved, denied, expired) are in approvals.db.test.ts, with the approver role.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rowAfterCancelDecision, rowAfterCancelExecution } from '../src/actions/cancelAnswer.js';
import { cancelRequestHash } from '../src/actions/cancelInput.js';
import { refundRequestHash } from '../src/actions/refundInput.js';
import { claimCancel, recordCancelStep } from '../src/db/cancelRequests.js';
import { createPool, resolveDbSettings } from '../src/db/dbSettings.js';
import { cancelPendingRefund, claimRefund, recordStep } from '../src/db/refundRequests.js';
import { registerGetActionStatusTool } from '../src/tools/getActionStatus.js';

const ENABLED = process.env.GATEWAY_DB_TEST === '1';
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
const VERSION = '2026-12-17.1+aaaaaaaaaaaa';

describe.skipIf(!ENABLED)('get_action_status on a real Postgres (GATEWAY_DB_TEST=1)', () => {
  let pool: Pool;
  let counter = 0;
  const run = randomBytes(4).toString('hex');
  const storeId = `istat-${run}`;
  const otherStore = `istat-other-${run}`;

  beforeAll(() => {
    const resolved = resolveDbSettings(parseEnv(readFileSync(resolve(import.meta.dirname, '../.env'), 'utf8')));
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

  const newKey = () => `istat-key-${(counter += 1)}`;

  async function refund(orderId: string, key: string, store = storeId): Promise<string> {
    const claim = await claimRefund(pool, {
      storeId: store,
      orderId,
      amountCents: 1805,
      currency: 'USD',
      idempotencyKey: key,
      requestHash: refundRequestHash(store, { orderId, amountCents: 1805, currency: 'USD' }),
      actor: 'stdio',
    });
    if (claim.outcome !== 'claimed') throw new Error(`expected claimed, got ${claim.outcome}`);
    return claim.row.id;
  }

  async function cancel(orderId: string, key: string): Promise<string> {
    const claim = await claimCancel(pool, {
      storeId,
      orderId,
      idempotencyKey: key,
      requestHash: cancelRequestHash(storeId, { orderId }),
      actor: 'stdio',
    });
    if (claim.outcome !== 'claimed') throw new Error(`expected claimed, got ${claim.outcome}`);
    return claim.row.id;
  }

  /** Calls the registered tool as the MCP server would. */
  async function status(key: string, store = storeId): Promise<{ ok: boolean; data?: unknown; error?: unknown }> {
    type Handler = (input: { idempotency_key: string }) => Promise<{ content: { text: string }[] }>;
    let handler: Handler | undefined;
    const server = {
      registerTool: (_name: string, _config: unknown, registered: Handler) => {
        handler = registered;
      },
    } as unknown as McpServer;
    registerGetActionStatusTool(server, { db: pool, storeId: store });
    const result = await handler?.({ idempotency_key: key });
    return JSON.parse(result?.content[0]?.text ?? 'null');
  }

  /** Everything the lookup must leave alone. */
  async function snapshot(id: string) {
    const row = await pool.query('select * from gateway.action_requests where id = $1', [id]);
    const audit = await pool.query('select id from gateway.audit_log where request_id = $1 order by id', [id]);
    return { row: row.rows, audit: audit.rows };
  }

  it('a refund: in progress, then refunded; asking changes no row and writes no audit entry', async () => {
    const key = newKey();
    const id = await refund('4001', key);
    expect(await status(key)).toMatchObject({
      ok: true,
      data: { action: 'refund', order_id: '4001', request_id: id, status: 'in_progress', decision: null },
    });
    await recordStep(pool, {
      id,
      expectedStatus: 'in_progress',
      change: {
        status: 'succeeded',
        decision: 'AUTO_APPROVE',
        reasonCode: 'WITHIN_AUTO_LIMIT',
        policyVersion: VERSION,
        storeRefundId: '905',
      },
      audit: { eventType: 'execution', outcome: 'created', detail: {} },
    });
    const before = await snapshot(id);
    for (let i = 0; i < 3; i += 1) {
      expect(await status(key)).toMatchObject({
        ok: true,
        data: { status: 'succeeded', amount: '18.05', currency: 'USD', store_refund_id: '905' },
      });
    }
    expect(await snapshot(id)).toEqual(before);
  });

  it('a held refund that an operator cancelled', async () => {
    const key = newKey();
    const id = await refund('4002', key);
    await recordStep(pool, {
      id,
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
    expect(await status(key)).toMatchObject({ ok: true, data: { status: 'pending_approval' } });
    await cancelPendingRefund(pool, { id, storeId });
    expect(await status(key)).toMatchObject({ ok: true, data: { status: 'cancelled' } });
  });

  it('a cancel: no amount, no currency, no refund id in the answer', async () => {
    const key = newKey();
    const id = await cancel('4003', key);
    const auto = { decision: 'AUTO_APPROVE', reasonCode: 'UNPAID_ORDER', policyVersion: VERSION } as const;
    const step = { id, storeId, expectedStatus: 'in_progress' } as const;
    await recordCancelStep(pool, {
      ...step,
      change: rowAfterCancelDecision(auto),
      audit: { eventType: 'decision', outcome: null, detail: {} },
    });
    await recordCancelStep(pool, {
      ...step,
      change: rowAfterCancelExecution(auto, { outcome: 'cancelled' }),
      audit: { eventType: 'execution', outcome: 'cancelled', detail: {} },
    });
    const answer = await status(key);
    expect(answer).toMatchObject({
      ok: true,
      data: { action: 'cancel', order_id: '4003', request_id: id, status: 'succeeded', reason_code: 'UNPAID_ORDER' },
    });
    for (const field of ['amount', 'currency', 'store_refund_id']) expect(answer.data).not.toHaveProperty(field);
  });

  it('a refund and a cancel of two orders: each key finds its own request', async () => {
    const [refundKey, cancelKey] = [newKey(), newKey()];
    await refund('4004', refundKey);
    await cancel('4005', cancelKey);
    expect(await status(refundKey)).toMatchObject({ data: { action: 'refund', order_id: '4004' } });
    expect(await status(cancelKey)).toMatchObject({ data: { action: 'cancel', order_id: '4005' } });
  });

  it('the same key in two stores: each store sees only its own request', async () => {
    const key = newKey();
    const here = await refund('4006', key);
    expect(await status(key, otherStore)).toMatchObject({ ok: false, error: { code: 'REQUEST_NOT_FOUND' } });
    const there = await refund('4007', key, otherStore);
    expect(await status(key)).toMatchObject({ data: { request_id: here, order_id: '4006' } });
    expect(await status(key, otherStore)).toMatchObject({ data: { request_id: there, order_id: '4007' } });
  });

  it('an unknown key, another case of a key, and a call refused with REFUND_PENDING: not found', async () => {
    const key = newKey();
    await refund('4008', key);
    const refused = newKey();
    const second = await claimRefund(pool, {
      storeId,
      orderId: '4008',
      amountCents: 1805,
      currency: 'USD',
      idempotencyKey: refused,
      requestHash: refundRequestHash(storeId, { orderId: '4008', amountCents: 1805, currency: 'USD' }),
      actor: 'stdio',
    });
    expect(second.outcome).toBe('pending');
    for (const unknown of ['never-used-key', key.toUpperCase(), refused]) {
      expect(await status(unknown)).toMatchObject({ ok: false, error: { code: 'REQUEST_NOT_FOUND' } });
    }
  });

  it('leaves no connection checked out', () => {
    expect(pool.totalCount).toBe(pool.idleCount);
    expect(pool.waitingCount).toBe(0);
  });
});
