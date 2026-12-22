import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { registerCancelOrderTool, type CancelToolDeps } from './tools/cancelOrder.js';
import { registerGetActionStatusTool } from './tools/getActionStatus.js';
import { registerGetOrderTool } from './tools/getOrder.js';
import { registerRequestRefundTool, type RefundToolDeps } from './tools/requestRefund.js';
import { registerSearchOrdersTool } from './tools/searchOrders.js';
import type { WooReader } from './woo/client.js';

/**
 * Builds a fresh MCP server with all tools registered.
 * Shared by both entry points: stdio (index.ts) and HTTP (http.ts).
 * Over HTTP this runs once per request, so it must stay cheap and side-effect free:
 * the read tools' store reader and the action tools' pool, adapter and policy are built once per
 * process (runtime.ts) and passed in.
 * null: that tool is not offered at all (read: no reader; actions: no write key or no database).
 */
export function createServer(
  read: WooReader | null,
  refund: RefundToolDeps | null,
  cancel: CancelToolDeps | null,
): McpServer {
  const server = new McpServer({ name: 'agent-action-gateway', version: '0.2.0' });

  server.registerTool(
    'ping',
    {
      title: 'Ping',
      description: 'Health check. Returns "pong", optionally echoing a short message.',
      inputSchema: z.object({
        message: z.string().max(200).optional().describe('Optional text to echo back'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ message }) => ({
      content: [{ type: 'text', text: message ? `pong: ${message}` : 'pong' }],
    }),
  );

  if (read !== null) {
    registerGetOrderTool(server, read);
    registerSearchOrdersTool(server, read);
  }
  if (refund !== null) {
    registerRequestRefundTool(server, refund);
  }
  if (cancel !== null) {
    registerCancelOrderTool(server, cancel);
  }
  if (refund !== null) {
    // Offered whenever an action can be requested (cancel_order is never on without request_refund).
    registerGetActionStatusTool(server, { db: refund.flow.db, storeId: refund.flow.storeId });
  }

  return server;
}