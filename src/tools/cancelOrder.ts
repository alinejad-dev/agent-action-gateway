import type { McpServer } from '@modelcontextprotocol/server';
import { runCancel, type CancelFlowDeps } from '../actions/cancelFlow.js';
import { CancelInputSchema } from '../actions/cancelInput.js';
import type { Actor } from '../actions/refundFlow.js';
import { fail, failFromError, ok } from './envelope.js';

/** Built once per process (runtime.ts); the actor is the transport of the entry point. */
export type CancelToolDeps = Readonly<{ flow: CancelFlowDeps; actor: Actor }>;

// Says plainly what a cancel does in WooCommerce (measured): it returns no money, it can put items
// back in stock, and the store can email the shop.
export const CANCEL_ORDER_DESCRIPTION =
  'Cancel one unpaid order. The gateway reads the order again and applies the store\'s cancel policy: ' +
  'only an unpaid order in an allowed status is cancelled. A paid order is rejected, because cancelling it ' +
  'would not return the money. A cancel does not refund anything; the store may put the items back in stock ' +
  'and email the shop. Always send an idempotency_key. ' +
  'Read status and next_step in the answer: they say whether a retry is allowed.';

export function registerCancelOrderTool(server: McpServer, deps: CancelToolDeps): void {
  server.registerTool(
    'cancel_order',
    {
      title: 'Cancel order',
      description: CANCEL_ORDER_DESCRIPTION,
      inputSchema: CancelInputSchema, // strict: an extra field is refused before this code runs
      annotations: {
        readOnlyHint: false,
        destructiveHint: true, // it can cancel an order in the store
        idempotentHint: true, // the same idempotency_key and order return the first answer
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const answer = await runCancel(deps.flow, input, deps.actor);
        return answer.ok ? ok(answer.data) : fail(answer.code, answer.message);
      } catch (error) {
        // Database errors and bugs: details to stderr, INTERNAL_ERROR to the model.
        return failFromError(error);
      }
    },
  );
}