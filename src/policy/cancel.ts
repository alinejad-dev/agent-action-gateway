// The cancel policy: a pure function. Same order, same policy = same answer.
// No database, no store, no network and no clock: no cancel rule depends on a date.
// Rules are checked in a fixed order and the first rule that matches decides.

import type { OrderSnapshot } from '../store/adapter.js';
import type { CancelPolicy } from './policyFile.js';

export type CancelRejectCode = 'ALREADY_CANCELLED' | 'STATUS_NOT_ALLOWED' | 'PAID_ORDER';

// Fits gateway.action_requests: decision, reason_code, policy_version.
// There is no NEEDS_APPROVAL yet: a paid order is rejected, because cancelling it in WooCommerce does not
// return the money, and request_refund does not refund a cancelled order. A person handles it in the store.
export type CancelDecision =
  | { decision: 'AUTO_APPROVE'; reasonCode: 'UNPAID_ORDER'; policyVersion: string }
  | { decision: 'REJECT'; reasonCode: CancelRejectCode; policyVersion: string };

/**
 * Decides whether the gateway may cancel this order. The order must be the live re-fetch.
 * Rule order (first match wins):
 *   1 ALREADY_CANCELLED  - nothing left to do (WooCommerce would only overwrite our meta)
 *   2 STATUS_NOT_ALLOWED - status not in policy.json cancel.cancellableStatuses (never completed)
 *   3 PAID_ORDER         - the customer paid: a cancel alone would keep the money
 *   4 AUTO_APPROVE / UNPAID_ORDER
 */
export function decideCancel(order: OrderSnapshot, policy: CancelPolicy): CancelDecision {
  const { policyVersion } = policy;
  const reject = (reasonCode: CancelRejectCode): CancelDecision => ({
    decision: 'REJECT',
    reasonCode,
    policyVersion,
  });

  if (order.status === 'cancelled') {
    return reject('ALREADY_CANCELLED');
  }
  if (!policy.cancellableStatuses.includes(order.status)) {
    return reject('STATUS_NOT_ALLOWED');
  }
  if (order.paid) {
    return reject('PAID_ORDER');
  }
  return { decision: 'AUTO_APPROVE', reasonCode: 'UNPAID_ORDER', policyVersion };
}