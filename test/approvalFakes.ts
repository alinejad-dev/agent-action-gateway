// Shared fakes for the approval process tests (not a test file itself): an in-memory table with the rules of
// src/db/approvals.ts and migration 002, a Slack that remembers what each message shows, and a store with orders
// that can change at any time. No database, no Slack, no network.
import type { ApprovalsDb, ProcessDeps, SlackApi } from '../src/approvals/process.js';
import type { ApprovalRow } from '../src/db/approvals.js';
import type { ApprovalPolicy, RefundPolicy } from '../src/policy/policyFile.js';
import type { OrderSnapshot, RefundRequest, RefundResult, StoreAdapter } from '../src/store/adapter.js';

export const TEAM = 'T0B9T3UEM0F';
export const CHANNEL = 'C0CSZHM2K1N';
export const ALI = 'U0BB2S2Q456';
export const SECOND_APPROVER = 'U0BB2S2Q789';
export const STRANGER = 'U0STRANGER1';
export const RESPONSE_URL = 'https://hooks.slack.com/actions/T0B9T3UEM0F/1/abc';
export const VERSION = '2026-12-17.1+aaaaaaaaaaaa';
export const NOW = new Date('2026-12-18T08:00:00Z');

export const POLICY: RefundPolicy = {
  currency: 'USD',
  autoApproveMaxCents: 2500,
  returnWindowDays: 30,
  timeZone: 'UTC',
  refundableStatuses: ['completed'],
  allowPartialRefunds: true,
  policyVersion: '2026-12-18.1+cccccccccccc',
};
export const APPROVAL: ApprovalPolicy = { expiresAfterMinutes: 1440, deniedCooldownDays: 7, policyVersion: VERSION };

const FINAL = new Set(['succeeded', 'rejected', 'failed', 'unknown', 'denied', 'expired', 'cancelled']);

/** A refund that waits for a person, as the MCP server leaves it. */
export function pendingRow(change: Partial<ApprovalRow> & Pick<ApprovalRow, 'id' | 'orderId'>): ApprovalRow {
  return {
    storeId: 'lumio-demo',
    amountCents: 8900,
    currency: 'USD',
    status: 'pending_approval',
    decision: 'NEEDS_APPROVAL',
    reasonCode: 'ABOVE_AUTO_LIMIT',
    policyVersion: VERSION,
    storeRefundId: null,
    approver: null,
    expiresAt: new Date('2026-12-19T08:00:00Z'),
    slackChannel: null,
    slackMessageTs: null,
    ...change,
  };
}

export type AuditEntry = { requestId: string; event: string; outcome: string | null; actor: string };

export function memoryDb(rows: readonly ApprovalRow[]) {
  const table = new Map(rows.map((row) => [row.id, { ...row }]));
  const audit: AuditEntry[] = [];
  const pastExpiry = new Set<string>(); // ids whose time is up on the database clock
  let queries = 0;
  const inStore = (id: string, storeId: string) => {
    const row = table.get(id);
    return row !== undefined && row.storeId === storeId ? row : undefined;
  };
  const db: ApprovalsDb = {
    listToPost: async ({ storeId, limit }) => {
      queries += 1;
      const found = [...table.values()].filter(
        (r) =>
          r.storeId === storeId &&
          r.status === 'pending_approval' &&
          r.slackMessageTs === null &&
          !pastExpiry.has(r.id),
      );
      return { rows: found.slice(0, limit), dbNow: found.length === 0 ? null : NOW };
    },
    saveMessage: async ({ id, storeId, channel, messageTs }) => {
      queries += 1;
      const row = inStore(id, storeId);
      if (row === undefined || row.status !== 'pending_approval' || row.slackMessageTs !== null) return false;
      table.set(id, { ...row, slackChannel: channel, slackMessageTs: messageTs });
      return true;
    },
    // The check and the change happen in one step, like the one conditional UPDATE.
    decide: async ({ id, storeId, decision, approver, channel, messageTs }) => {
      queries += 1;
      const row = inStore(id, storeId);
      if (row === undefined) return { outcome: 'not_found' };
      const savedMessage = row.slackChannel === channel && row.slackMessageTs === messageTs;
      if (row.status !== 'pending_approval' || pastExpiry.has(id) || !savedMessage) {
        return { outcome: 'not_open', row, pastExpiry: pastExpiry.has(id) };
      }
      const status = decision === 'approve' ? ('approved' as const) : ('denied' as const);
      const decided = { ...row, status, approver };
      table.set(id, decided);
      audit.push({ requestId: id, event: 'approval', outcome: status, actor: `slack:${approver}` });
      return { outcome: 'decided', row: decided };
    },
    readRequest: async ({ id, storeId }) => {
      queries += 1;
      return inStore(id, storeId) ?? null;
    },
    recordNotApprover: async ({ requestId, storeId, userId }) => {
      queries += 1;
      if (inStore(requestId, storeId) === undefined) return false;
      audit.push({ requestId, event: 'refusal', outcome: 'NOT_APPROVER', actor: `slack:${userId}` });
      return true;
    },
    expireDue: async ({ storeId, limit }) => {
      queries += 1;
      const due = [...table.values()]
        .filter((r) => r.storeId === storeId && r.status === 'pending_approval' && pastExpiry.has(r.id))
        .slice(0, limit);
      return due.map((row) => {
        const expired = { ...row, status: 'expired' as const };
        table.set(row.id, expired);
        audit.push({ requestId: row.id, event: 'approval', outcome: 'expired', actor: 'approvals' });
        return expired;
      });
    },
    listFinalMessages: async ({ storeId, limit, offset = 0 }) => {
      queries += 1;
      return [...table.values()]
        .filter((r) => r.storeId === storeId && FINAL.has(r.status) && r.slackMessageTs !== null)
        .slice(offset, offset + limit);
    },
    recordStep: async (step) => {
      queries += 1;
      const row = table.get(step.id);
      if (row === undefined || row.status !== step.expectedStatus) throw new Error('recordStep: not 1 row');
      const changed = { ...row, ...step.change };
      table.set(step.id, changed);
      audit.push({
        requestId: step.id,
        event: step.audit.eventType,
        outcome: step.audit.outcome,
        actor: step.audit.actor ?? 'stdio',
      });
      return changed;
    },
  };
  const row = (id: string): ApprovalRow => {
    const found = table.get(id);
    if (found === undefined) throw new Error(`memoryDb: no row ${id}`);
    return found;
  };
  return { db, table, audit, pastExpiry, row, queries: () => queries };
}

/** Remembers the current text of every message and whether its buttons are still there. */
export function memorySlack() {
  const messages = new Map<string, { text: string; buttons: boolean; json: string }>();
  const answers: { url: string; text: string }[] = [];
  let posted = 0;
  const show = (ts: string, message: Parameters<SlackApi['postMessage']>[1]) =>
    messages.set(ts, {
      text: message.text,
      buttons: message.blocks.some((block) => block.type === 'actions'),
      json: JSON.stringify(message),
    });
  const slack: SlackApi = {
    postMessage: async (_channel, message) => {
      posted += 1;
      const ts = `1797491800.${String(posted).padStart(6, '0')}`;
      show(ts, message);
      return { ok: true, ts };
    },
    updateMessage: async (_channel, ts, message) => {
      show(ts, message);
      return { ok: true };
    },
    respond: async (url, text) => {
      answers.push({ url, text });
      return { ok: true };
    },
  };
  const message = (ts: string | null) => {
    const found = ts === null ? undefined : messages.get(ts);
    if (found === undefined) throw new Error('memorySlack: no such message');
    return found;
  };
  return { slack, messages, answers, message };
}

/** Orders by id. Change or delete an entry to change the store between two steps. */
export function memoryStore(orders: readonly OrderSnapshot[]) {
  const current = new Map<string, OrderSnapshot>(orders.map((order) => [order.orderId, order]));
  const refunds: RefundRequest[] = [];
  const adapter = {
    platform: 'woocommerce',
    getOrder: async (orderId: string) => {
      const order = current.get(orderId);
      if (order === undefined) throw new Error(`memoryStore: no order ${orderId}`);
      return order;
    },
    createRefund: async (request: RefundRequest): Promise<RefundResult> => {
      refunds.push(request);
      return { outcome: 'created', storeRefundId: `${70 + refunds.length}`, amountCents: request.amountCents };
    },
  } as unknown as StoreAdapter;
  return { adapter, orders: current, refunds };
}

export function deliveredOrder(orderId: string, change: Partial<OrderSnapshot> = {}): OrderSnapshot {
  return {
    orderId,
    status: 'completed',
    paid: true,
    currency: 'USD',
    totalCents: 8900,
    refundedCents: 0,
    deliveredOn: '2026-12-10',
    ...change,
  };
}

/** The process's dependencies on these fakes. logs: every line the process wrote. */
export function processDeps(
  parts: Readonly<{ db: ApprovalsDb; slack: SlackApi; adapter: StoreAdapter }>,
  change: Partial<ProcessDeps> = {},
): { deps: ProcessDeps; logs: string[] } {
  const logs: string[] = [];
  const deps: ProcessDeps = {
    ...parts,
    storeId: 'lumio-demo',
    platform: 'woocommerce',
    policy: POLICY,
    approval: APPROVAL,
    click: { teamId: TEAM, channelId: CHANNEL, approverIds: [ALI, SECOND_APPROVER] },
    now: () => NOW,
    log: (line) => logs.push(line),
    shown: new Set(),
    ...change,
  };
  return { deps, logs };
}

/** A block_actions payload as Slack sends it; change overwrites top-level fields. */
export function clickPayload(
  click: Readonly<{ id: string; ts: string | null; action?: string; user?: string }>,
  change: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    type: 'block_actions',
    token: 'verification-token-not-kept',
    team: { id: TEAM },
    channel: { id: CHANNEL },
    user: { id: click.user ?? ALI },
    container: { type: 'message', message_ts: click.ts, channel_id: CHANNEL },
    actions: [{ action_id: click.action ?? 'approve_refund', value: click.id }],
    response_url: RESPONSE_URL,
    ...change,
  };
}
