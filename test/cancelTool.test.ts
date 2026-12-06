import type { McpServer } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { CancelFlowDeps } from '../src/actions/cancelFlow.js';
import { CancelInputSchema, type CancelInput } from '../src/actions/cancelInput.js';
import type { RequestsDb } from '../src/db/refundRequests.js';
import { loadPolicy } from '../src/policy/policyFile.js';
import type { StoreAdapter } from '../src/store/adapter.js';
import { CANCEL_ORDER_DESCRIPTION, registerCancelOrderTool, type CancelToolDeps } from '../src/tools/cancelOrder.js';

// The tool file only connects the MCP SDK to the flow: these tests capture what it registers
// and check how flow answers and thrown errors become the { ok, ... } envelope.
// The flow itself is tested in cancelFlow.test.ts / cancelFlow.db.test.ts.

type Registered = {
  name: string;
  config: Record<string, unknown>;
  handler: (input: CancelInput) => Promise<unknown>;
};

function register(deps: CancelToolDeps): Registered {
  let registered: Registered | undefined;
  const server = {
    registerTool: (name: string, config: Record<string, unknown>, handler: Registered['handler']) => {
      registered = { name, config, handler };
    },
  } as unknown as McpServer;
  registerCancelOrderTool(server, deps);
  if (registered === undefined) throw new Error('nothing registered');
  return registered;
}

const ID = '7d3e5a10-9c41-4f6b-8a2e-3b1c0d9e8f70';
const HASH = 'e8d0d42f0ec730b3caa5552135fbe75ff676e70bf7140a425fc1efe964752521'; // store lumio-demo, #26
const INPUT: CancelInput = { order_id: 26, idempotency_key: 'cancel-key-0001' };

const ADAPTER = {
  platform: 'woocommerce',
  getOrder: async () => {
    throw new Error('the store must not be called in these tests');
  },
} as unknown as StoreAdapter;

/** A pool that answers the claim with "this key is already used" and then the given stored row. */
function dbWithStoredRow(row: Record<string, unknown> | null, params: unknown[][] = []): RequestsDb {
  const answers: (Record<string, unknown> | Error)[] = [
    Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'action_requests_idempotency_key',
      table: 'action_requests',
      schema: 'gateway',
    }),
    { rows: row === null ? [] : [row] },
    { rows: [], rowCount: 1 }, // replay audit
  ];
  return {
    query: async (_sql: string, values: unknown[]) => {
      params.push(values);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
    connect: async () => {
      throw new Error('no transaction expected');
    },
  } as unknown as RequestsDb;
}

function deps(db: RequestsDb, actor: 'stdio' | 'http' = 'stdio'): CancelToolDeps {
  const flow: CancelFlowDeps = { db, adapter: ADAPTER, policy: loadPolicy().cancel, storeId: 'lumio-demo' };
  return { flow, actor };
}

const SUCCEEDED_ROW = {
  id: ID,
  request_hash: HASH,
  action: 'cancel',
  status: 'succeeded',
  decision: 'AUTO_APPROVE',
  reason_code: 'UNPAID_ORDER',
  amount_cents: null,
  currency: null,
  store_refund_id: null,
};

function envelope(result: unknown): { isError: boolean; body: unknown } {
  const { content, isError } = result as { content: { type: string; text: string }[]; isError?: boolean };
  expect(content).toHaveLength(1);
  expect(content[0]?.type).toBe('text');
  return { isError: isError === true, body: JSON.parse(String(content[0]?.text)) };
}

let stderr: MockInstance;
beforeEach(() => {
  stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  stderr.mockRestore();
});

describe('cancel_order tool registration', () => {
  it('registers the strict input schema, the description and the agreed annotations', () => {
    const tool = register(deps(dbWithStoredRow(null)));
    expect(tool.name).toBe('cancel_order');
    expect(tool.config).toEqual({
      title: 'Cancel order',
      description: CANCEL_ORDER_DESCRIPTION,
      inputSchema: CancelInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    });
  });

  it('the description names the side effects and says a cancel returns no money', () => {
    expect(CANCEL_ORDER_DESCRIPTION).toContain('unpaid order');
    expect(CANCEL_ORDER_DESCRIPTION).toContain('would not return the money');
    expect(CANCEL_ORDER_DESCRIPTION).toContain('does not refund anything');
    expect(CANCEL_ORDER_DESCRIPTION).toContain('back in stock');
    expect(CANCEL_ORDER_DESCRIPTION).toContain('email the shop');
    expect(CANCEL_ORDER_DESCRIPTION).toContain('idempotency_key');
  });
});

describe('cancel_order tool answers', () => {
  it('an ok answer becomes { ok: true, data } without isError, and the caller transport is the actor', async () => {
    const params: unknown[][] = [];
    const tool = register(deps(dbWithStoredRow(SUCCEEDED_ROW, params), 'http'));
    const { isError, body } = envelope(await tool.handler(INPUT));
    expect(isError).toBe(false);
    expect(body).toEqual({
      ok: true,
      data: {
        request_id: ID,
        status: 'succeeded',
        decision: 'AUTO_APPROVE',
        reason_code: 'UNPAID_ORDER',
        replayed: true,
        next_step: 'The order is cancelled in the store. Nothing was refunded. Do not request it again.',
      },
    });
    expect(params[0]?.at(-1)).toBe('http'); // claim: actor
    expect(params[2]?.[4]).toBe('http'); // replay audit: actor
  });

  it('a refusal by the gateway becomes { ok: false, error } with isError', async () => {
    const tool = register(deps(dbWithStoredRow({ ...SUCCEEDED_ROW, request_hash: 'a'.repeat(64) })));
    const { isError, body } = envelope(await tool.handler(INPUT));
    expect(isError).toBe(true);
    expect(body).toEqual({
      ok: false,
      error: {
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'This idempotency_key was already used for a different request. Use a new key for a new request.',
      },
    });
  });

  it('a thrown error becomes INTERNAL_ERROR; the details go to stderr only', async () => {
    const db = {
      query: async () => {
        throw new Error('connection to db.example.test refused');
      },
      connect: async () => {
        throw new Error('no');
      },
    } as unknown as RequestsDb;
    const tool = register(deps(db));
    const { isError, body } = envelope(await tool.handler(INPUT));
    expect(isError).toBe(true);
    expect(body).toEqual({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'Unexpected error while handling the request.' },
    });
    expect(JSON.stringify(body)).not.toContain('db.example.test');
    expect(stderr).toHaveBeenCalled();
  });
});