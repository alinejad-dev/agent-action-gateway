import { McpServer } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  ActionStatusInputSchema,
  answerFromAction,
  REQUEST_NOT_FOUND_ANSWER,
  type ActionStatusInput,
} from '../src/actions/actionStatus.js';
import { answerFromCancelRow, type StoredCancelRequest } from '../src/actions/cancelAnswer.js';
import type { CancelFlowDeps } from '../src/actions/cancelFlow.js';
import { answerFromRow, type RequestStatus, type StoredRefundRequest } from '../src/actions/refundAnswer.js';
import type { RefundFlowDeps } from '../src/actions/refundFlow.js';
import { readAction } from '../src/db/actionStatus.js';
import { STATUSES, type RequestsDb } from '../src/db/refundRequests.js';
import { createServer } from '../src/server.js';
import {
  GET_ACTION_STATUS_DESCRIPTION,
  registerGetActionStatusTool,
  type ActionStatusToolDeps,
} from '../src/tools/getActionStatus.js';

// No database here: a fake pool records every query.

const ID = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const KEY = 'agent-key-0001';

const REFUND: StoredRefundRequest = {
  id: ID,
  status: 'pending_approval',
  decision: 'NEEDS_APPROVAL',
  reasonCode: 'ABOVE_AUTO_LIMIT',
  amountCents: 8900,
  currency: 'USD',
  storeRefundId: null,
};
const CANCEL: StoredCancelRequest = {
  id: ID,
  status: 'succeeded',
  decision: 'AUTO_APPROVE',
  reasonCode: 'UNPAID_ORDER',
};

const REFUND_RECORD = {
  id: ID,
  action: 'refund',
  order_id: '22',
  status: 'pending_approval',
  decision: 'NEEDS_APPROVAL',
  reason_code: 'ABOVE_AUTO_LIMIT',
  amount_cents: 8900,
  currency: 'USD',
  store_refund_id: null,
};
const CANCEL_RECORD = {
  ...REFUND_RECORD,
  action: 'cancel',
  order_id: '26',
  status: 'succeeded',
  decision: 'AUTO_APPROVE',
  reason_code: 'UNPAID_ORDER',
  amount_cents: null,
  currency: null,
};

function fakeDb(answer: Record<string, unknown>[] | Error) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const db = {
    query: async (sql: string, params: unknown[]) => {
      calls.push({ sql: sql.replace(/\s+/g, ' '), params });
      if (answer instanceof Error) throw answer;
      return { rows: answer, rowCount: answer.length };
    },
    connect: async () => {
      throw new Error('no transaction expected');
    },
  } as unknown as RequestsDb;
  return { db, calls };
}

describe('ActionStatusInputSchema', () => {
  it.each(['12345678', 'a'.repeat(100), 'refund-20_A1'])('accepts %s', (key) => {
    expect(ActionStatusInputSchema.parse({ idempotency_key: key })).toEqual({ idempotency_key: key });
  });

  it.each([
    [{}],
    [{ idempotency_key: '1234567' }],
    [{ idempotency_key: 'a'.repeat(101) }],
    [{ idempotency_key: 'has space 1' }],
    [{ idempotency_key: "key-0001' or 1=1" }],
    [{ idempotency_key: `${KEY}\n` }],
    [{ idempotency_key: 12345678 }],
    [{ idempotency_key: KEY, store_id: 'other-store' }],
    [{ idempotency_key: KEY, request_id: ID }],
  ])('refuses %j', (input) => {
    expect(ActionStatusInputSchema.safeParse(input).success).toBe(false);
  });
});

describe('answerFromAction', () => {
  it('a refund: action, order and the stored facts; nothing about a person or a replay', () => {
    expect(answerFromAction({ action: 'refund', orderId: '22', row: REFUND })).toEqual({
      ok: true,
      data: {
        action: 'refund',
        order_id: '22',
        request_id: ID,
        status: 'pending_approval',
        decision: 'NEEDS_APPROVAL',
        reason_code: 'ABOVE_AUTO_LIMIT',
        amount: '89.00',
        currency: 'USD',
        store_refund_id: null,
        next_step:
          'A person must approve this refund. Nothing is refunded yet. ' +
          'Do not retry: the order is locked until a decision is made.',
      },
    });
  });

  it('a cancel: no amount, no currency, no refund id', () => {
    expect(answerFromAction({ action: 'cancel', orderId: '26', row: CANCEL })).toEqual({
      ok: true,
      data: {
        action: 'cancel',
        order_id: '26',
        request_id: ID,
        status: 'succeeded',
        decision: 'AUTO_APPROVE',
        reason_code: 'UNPAID_ORDER',
        next_step: 'The order is cancelled in the store. Nothing was refunded. Do not request it again.',
      },
    });
  });

  const nextStep = (answer: { ok: boolean; data?: { next_step: string } }) => answer.data?.next_step;

  it.each(STATUSES)('%s: the same status and next_step as the action tools', (status: RequestStatus) => {
    const refund = { ...REFUND, status };
    const refundAnswer = answerFromAction({ action: 'refund', orderId: '22', row: refund });
    expect(refundAnswer).toMatchObject({ ok: true, data: { status, next_step: expect.any(String) } });
    expect(nextStep(refundAnswer)).toBe(nextStep(answerFromRow(refund, true)));

    const cancel = { ...CANCEL, status };
    const cancelAnswer = answerFromAction({ action: 'cancel', orderId: '26', row: cancel });
    expect(cancelAnswer).toMatchObject({ ok: true, data: { status, next_step: expect.any(String) } });
    expect(nextStep(cancelAnswer)).toBe(nextStep(answerFromCancelRow(cancel, true)));
  });

  it('PREVIOUSLY_DENIED and PAID_ORDER keep their own next_step', () => {
    const denied = { ...REFUND, status: 'rejected', decision: 'REJECT', reasonCode: 'PREVIOUSLY_DENIED' } as const;
    expect(nextStep(answerFromAction({ action: 'refund', orderId: '22', row: denied }))).toContain(
      'A person recently denied a refund',
    );
    const paid = { ...CANCEL, status: 'rejected', decision: 'REJECT', reasonCode: 'PAID_ORDER' } as const;
    expect(nextStep(answerFromAction({ action: 'cancel', orderId: '26', row: paid }))).toContain('The order is paid');
  });

  it('a request that failed on reading the store is an ok answer: the lookup itself worked', () => {
    const failed = { status: 'failed', decision: null, reasonCode: 'STORE_UNAVAILABLE' } as const;
    expect(answerFromAction({ action: 'refund', orderId: '22', row: { ...REFUND, ...failed } })).toMatchObject({
      ok: true,
      data: {
        status: 'failed',
        reason_code: 'STORE_UNAVAILABLE',
        next_step: 'Nothing was refunded (see reason_code). To try again, use a new idempotency_key.',
      },
    });
    expect(answerFromAction({ action: 'cancel', orderId: '26', row: { ...CANCEL, ...failed } })).toMatchObject({
      ok: true,
      data: { status: 'failed', reason_code: 'STORE_UNAVAILABLE' },
    });
  });

  it('no request: REQUEST_NOT_FOUND', () => {
    expect(answerFromAction(null)).toBe(REQUEST_NOT_FOUND_ANSWER);
    expect(REQUEST_NOT_FOUND_ANSWER).toMatchObject({ ok: false, code: 'REQUEST_NOT_FOUND' });
  });
});

describe('readAction', () => {
  it('one SELECT by this store and the key, with explicit columns', async () => {
    const fake = fakeDb([REFUND_RECORD]);
    expect(await readAction(fake.db, { storeId: 'lumio-demo', idempotencyKey: KEY })).toEqual({
      action: 'refund',
      orderId: '22',
      row: REFUND,
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.params).toEqual(['lumio-demo', KEY]);
    expect(fake.calls[0]?.sql).toBe(
      'select id, action, order_id, status, decision, reason_code, amount_cents, currency, store_refund_id ' +
        'from gateway.action_requests where store_id = $1 and idempotency_key = $2',
    );
  });

  it('a cancel row', async () => {
    const fake = fakeDb([CANCEL_RECORD]);
    expect(await readAction(fake.db, { storeId: 'lumio-demo', idempotencyKey: KEY })).toEqual({
      action: 'cancel',
      orderId: '26',
      row: CANCEL,
    });
  });

  it('no row: null', async () => {
    expect(await readAction(fakeDb([]).db, { storeId: 'lumio-demo', idempotencyKey: KEY })).toBeNull();
  });

  it.each([
    [[{ ...REFUND_RECORD, action: 'other' }], 'readAction: unexpected value in column action'],
    [[{ ...REFUND_RECORD, order_id: 22 }], 'readAction: unexpected value in column order_id'],
    [[{ ...REFUND_RECORD, status: 'done' }], 'rowFromDb: unexpected value in column status'],
    [[{ ...CANCEL_RECORD, amount_cents: 100 }], 'cancelRowFromDb: unexpected value in column amount_cents'],
    [[REFUND_RECORD, REFUND_RECORD], 'readAction: expected exactly 1 row, got 2'],
  ])('anything unexpected is an error, never a guess (%#)', async (rows, message) => {
    await expect(readAction(fakeDb(rows).db, { storeId: 'lumio-demo', idempotencyKey: KEY })).rejects.toThrow(
      new Error(message),
    );
  });
});

type Registered = {
  name: string;
  config: Record<string, unknown>;
  handler: (input: ActionStatusInput) => Promise<{ content: { text: string }[]; isError?: boolean }>;
};

function register(deps: ActionStatusToolDeps): Registered {
  let registered: Registered | undefined;
  const server = {
    registerTool: (name: string, config: Record<string, unknown>, handler: Registered['handler']) => {
      registered = { name, config, handler };
    },
  } as unknown as McpServer;
  registerGetActionStatusTool(server, deps);
  if (registered === undefined) throw new Error('nothing registered');
  return registered;
}

describe('get_action_status tool', () => {
  let stderr: MockInstance;
  beforeEach(() => {
    stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    stderr.mockRestore();
  });

  async function call(answer: Record<string, unknown>[] | Error) {
    const fake = fakeDb(answer);
    const result = await register({ db: fake.db, storeId: 'lumio-demo' }).handler({ idempotency_key: KEY });
    return { calls: fake.calls, isError: result.isError === true, body: JSON.parse(result.content[0]?.text ?? '') };
  }

  it('registers the strict input schema, the description and read-only annotations', () => {
    const tool = register({ db: fakeDb([]).db, storeId: 'lumio-demo' });
    expect(tool.name).toBe('get_action_status');
    expect(tool.config).toEqual({
      title: 'Get action status',
      description: GET_ACTION_STATUS_DESCRIPTION,
      inputSchema: ActionStatusInputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    });
  });

  it('a found request: { ok: true, data } after exactly one query (no audit entry, no transaction)', async () => {
    const { calls, isError, body } = await call([{ ...REFUND_RECORD, status: 'denied' }]);
    expect(isError).toBe(false);
    expect(body).toMatchObject({ ok: true, data: { action: 'refund', order_id: '22', status: 'denied' } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual(['lumio-demo', KEY]);
  });

  it('an unknown key: { ok: false } with REQUEST_NOT_FOUND', async () => {
    const { isError, body } = await call([]);
    expect(isError).toBe(true);
    expect(body).toMatchObject({ ok: false, error: { code: 'REQUEST_NOT_FOUND' } });
    expect(stderr).not.toHaveBeenCalled();
  });

  it('a database error becomes INTERNAL_ERROR; the details go to stderr only', async () => {
    const { isError, body } = await call(new Error('connection to db.example.test refused'));
    expect(isError).toBe(true);
    expect(body).toEqual({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'Unexpected error while handling the request.' },
    });
    expect(stderr).toHaveBeenCalled();
  });
});

describe('createServer offers get_action_status together with the action tools', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const flow = { db: fakeDb([]).db, storeId: 'lumio-demo' };
  const refund = { flow: flow as unknown as RefundFlowDeps, actor: 'stdio' as const };
  const cancel = { flow: flow as unknown as CancelFlowDeps, actor: 'stdio' as const };

  function toolNames(...args: Parameters<typeof createServer>): string[] {
    const spy = vi.spyOn(McpServer.prototype, 'registerTool');
    createServer(...args);
    return spy.mock.calls.map((call) => String(call[0]));
  }

  it('WooCommerce: with request_refund and cancel_order', () => {
    expect(toolNames(null, refund, cancel)).toEqual(['ping', 'request_refund', 'cancel_order', 'get_action_status']);
  });

  it('Shopify: with request_refund only', () => {
    expect(toolNames(null, refund, null)).toEqual(['ping', 'request_refund', 'get_action_status']);
  });

  it('action tools off: not offered', () => {
    expect(toolNames(null, null, null)).toEqual(['ping']);
  });
});
