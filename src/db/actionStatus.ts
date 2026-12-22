// The database side of get_action_status: one SELECT as the app role. It changes nothing and writes no audit entry
// (nothing is decided, and an agent may ask often).
import type { StoredAction } from '../actions/actionStatus.js';
import { cancelRowFromDb } from './cancelRequests.js';
import { badColumn, rowFromDb, singleRow, type RequestsDb } from './refundRequests.js';

// Explicit columns, never "*": no approver, no Slack reference, no request hash.
// (store_id, idempotency_key) is unique, for refunds and cancels together: at most one row.
const SELECT_ACTION = `select id, action, order_id, status, decision, reason_code, amount_cents, currency, store_refund_id
  from gateway.action_requests
  where store_id = $1 and idempotency_key = $2`;

/** This store's request under this key, or null. */
export async function readAction(
  db: Pick<RequestsDb, 'query'>,
  request: Readonly<{ storeId: string; idempotencyKey: string }>,
): Promise<StoredAction | null> {
  const result = await db.query(SELECT_ACTION, [request.storeId, request.idempotencyKey]);
  if (result.rows.length === 0) {
    return null;
  }
  const record = singleRow(result.rows, 'readAction');
  const { action, order_id: orderId } = record;
  if (typeof orderId !== 'string') badColumn('order_id', 'readAction');
  switch (action) {
    case 'refund':
      return Object.freeze({ action, orderId, row: rowFromDb(record) });
    case 'cancel':
      return Object.freeze({ action, orderId, row: cancelRowFromDb(record) });
    default:
      return badColumn('action', 'readAction');
  }
}
