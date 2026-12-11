import { McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../src/server.js';
import { registerGetOrderTool } from '../src/tools/getOrder.js';
import { registerSearchOrdersTool } from '../src/tools/searchOrders.js';
import type { WooReader } from '../src/woo/client.js';
import { getOrder, searchOrders } from '../src/woo/orders.js';
import type { FetchLike } from '../src/woo/request.js';

// The read tools get their store address and read-only key from the runtime (no .env, no config.ts).
// A fake fetch records what would be sent to the store.

type Call = { url: URL; method: string };

const READ_KEYS = { key: 'ck_read_key_never_printed', secret: 'cs_read_secret_never_printed' };

const ORDER = {
  id: 26,
  number: '26',
  status: 'completed',
  currency: 'USD',
  total: '18.00',
  date_created: '2026-10-07T10:00:00',
  billing: { first_name: 'Sara', last_name: 'Secret', email: 'sara@example.com' },
  meta_data: [],
  line_items: [{ name: 'Demo Mug', quantity: 1, total: '18.00' }],
  refunds: [],
};

function reader(body: unknown): { reader: WooReader; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, method: String(init.method) });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return { reader: { baseUrl: 'http://localhost:8080', keys: READ_KEYS, fetchImpl }, calls };
}

type Handler = (input: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;

function registeredHandler(register: (server: McpServer) => void): Handler {
  let handler: Handler | undefined;
  const server = {
    registerTool: (_name: string, _config: unknown, h: Handler) => {
      handler = h;
    },
  } as unknown as McpServer;
  register(server);
  if (handler === undefined) throw new Error('nothing registered');
  return handler;
}

describe('getOrder / searchOrders', () => {
  it('getOrder reads /orders/<id> from the reader with its read key', async () => {
    const fake = reader(ORDER);
    const order = await getOrder(fake.reader, 26);
    expect(order.id).toBe(26);
    expect(order.customerFirstName).toBe('Sara');
    expect(fake.calls).toHaveLength(1);
    const [call] = fake.calls;
    expect(call?.method).toBe('GET');
    expect(call?.url.origin).toBe('http://localhost:8080');
    expect(call?.url.pathname).toBe('/wp-json/wc/v3/orders/26');
    expect(call?.url.searchParams.get('oauth_consumer_key')).toBe(READ_KEYS.key);
  });

  it('searchOrders sends the search text and at most 10 results', async () => {
    const fake = reader([ORDER]);
    const orders = await searchOrders(fake.reader, 'Sara');
    expect(orders).toHaveLength(1);
    const [call] = fake.calls;
    expect(call?.url.pathname).toBe('/wp-json/wc/v3/orders');
    expect(call?.url.searchParams.get('search')).toBe('Sara');
    expect(call?.url.searchParams.get('per_page')).toBe('10');
    expect(call?.url.searchParams.get('oauth_consumer_key')).toBe(READ_KEYS.key);
  });
});

describe('read tools', () => {
  it('get_order uses the reader it was registered with', async () => {
    const fake = reader(ORDER);
    const handler = registeredHandler((server) => registerGetOrderTool(server, fake.reader));
    const answer = await handler({ order_id: 26 });
    expect(JSON.parse(answer.content[0]?.text ?? '')).toMatchObject({ ok: true, data: { id: 26 } });
    expect(fake.calls.map((call) => call.url.pathname)).toEqual(['/wp-json/wc/v3/orders/26']);
  });

  it('search_orders uses the reader it was registered with', async () => {
    const fake = reader([ORDER]);
    const handler = registeredHandler((server) => registerSearchOrdersTool(server, fake.reader));
    const answer = await handler({ query: 'Sara' });
    expect(JSON.parse(answer.content[0]?.text ?? '')).toMatchObject({ ok: true, data: { count: 1 } });
    expect(fake.calls.map((call) => call.url.searchParams.get('search'))).toEqual(['Sara']);
  });
});

describe('createServer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function toolNames(read: WooReader | null): string[] {
    const spy = vi.spyOn(McpServer.prototype, 'registerTool');
    createServer(read, null, null);
    return spy.mock.calls.map((call) => String(call[0]));
  }

  it('offers get_order and search_orders when there is a reader', () => {
    expect(toolNames(reader(ORDER).reader)).toEqual(['ping', 'get_order', 'search_orders']);
  });

  it('offers only ping without a reader', () => {
    expect(toolNames(null)).toEqual(['ping']);
  });
});