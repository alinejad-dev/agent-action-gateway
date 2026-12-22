import type { McpServer } from '@modelcontextprotocol/server';
import { ActionStatusInputSchema, answerFromAction } from '../actions/actionStatus.js';
import { readAction } from '../db/actionStatus.js';
import type { RequestsDb } from '../db/refundRequests.js';
import { fail, failFromError, ok } from './envelope.js';

/** The action tools' pool and store id (built once per process, runtime.ts). */
export type ActionStatusToolDeps = Readonly<{ db: Pick<RequestsDb, 'query'>; storeId: string }>;

export const GET_ACTION_STATUS_DESCRIPTION =
  'Look up the current status of an earlier request_refund or cancel_order call by its idempotency_key, ' +
  'for example whether a person has approved or denied a refund that was pending_approval, or when the first ' +
  'answer was lost. Read-only: it never sends or repeats the action. ' +
  'Read status and next_step in the answer: they say whether a retry is allowed.';

export function registerGetActionStatusTool(server: McpServer, deps: ActionStatusToolDeps): void {
  server.registerTool(
    'get_action_status',
    {
      title: 'Get action status',
      description: GET_ACTION_STATUS_DESCRIPTION,
      inputSchema: ActionStatusInputSchema, // strict: an extra field is refused before this code runs
      annotations: { readOnlyHint: true, openWorldHint: false }, // only the gateway's own database, never the store
    },
    async ({ idempotency_key }) => {
      try {
        const stored = await readAction(deps.db, { storeId: deps.storeId, idempotencyKey: idempotency_key });
        const answer = answerFromAction(stored);
        return answer.ok ? ok(answer.data) : fail(answer.code, answer.message);
      } catch (error) {
        // Database errors and bugs: details to stderr, INTERNAL_ERROR to the model.
        return failFromError(error);
      }
    },
  );
}
