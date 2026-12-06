import { describe, expect, it } from 'vitest';
import { decideCancel } from '../src/policy/cancel.js';
import { loadPolicy, type CancelPolicy } from '../src/policy/policyFile.js';
import type { OrderSnapshot, OrderStatus } from '../src/store/adapter.js';

const VERSION = 'test-1+000000000000';

function policy(cancellableStatuses: OrderStatus[] = ['pending', 'on_hold', 'processing']): CancelPolicy {
  return { cancellableStatuses, policyVersion: VERSION };
}

// An unpaid order waiting for payment (pending), like a measured sandbox order.
function order(change: Partial<OrderSnapshot> = {}): OrderSnapshot {
  return {
    orderId: '11',
    status: 'pending',
    paid: false,
    currency: 'USD',
    totalCents: 1800,
    refundedCents: 0,
    deliveredOn: null,
    ...change,
  };
}

function code(o: OrderSnapshot, p: CancelPolicy = policy()): string {
  return decideCancel(o, p).reasonCode;
}

describe('decideCancel', () => {
  it('cancels an unpaid pending order automatically', () => {
    expect(decideCancel(order(), policy())).toEqual({
      decision: 'AUTO_APPROVE',
      reasonCode: 'UNPAID_ORDER',
      policyVersion: VERSION,
    });
  });

  // Every status the gateway knows, unpaid and paid, with the committed status list.
  it.each<[OrderStatus, string, string]>([
    ['pending', 'UNPAID_ORDER', 'PAID_ORDER'],
    ['on_hold', 'UNPAID_ORDER', 'PAID_ORDER'],
    ['processing', 'UNPAID_ORDER', 'PAID_ORDER'],
    ['completed', 'STATUS_NOT_ALLOWED', 'STATUS_NOT_ALLOWED'],
    ['refunded', 'STATUS_NOT_ALLOWED', 'STATUS_NOT_ALLOWED'],
    ['failed', 'STATUS_NOT_ALLOWED', 'STATUS_NOT_ALLOWED'],
    ['other', 'STATUS_NOT_ALLOWED', 'STATUS_NOT_ALLOWED'],
    ['cancelled', 'ALREADY_CANCELLED', 'ALREADY_CANCELLED'],
  ])('status %s: unpaid -> %s, paid -> %s', (status, unpaid, paid) => {
    expect(code(order({ status, paid: false }))).toBe(unpaid);
    expect(code(order({ status, paid: true }))).toBe(paid);
  });

  it('gives AUTO_APPROVE only with UNPAID_ORDER and REJECT with every other code', () => {
    const statuses: OrderStatus[] = ['pending', 'on_hold', 'processing', 'completed', 'refunded', 'cancelled'];
    for (const status of statuses) {
      for (const paid of [false, true]) {
        const decision = decideCancel(order({ status, paid }), policy());
        expect(decision.decision).toBe(decision.reasonCode === 'UNPAID_ORDER' ? 'AUTO_APPROVE' : 'REJECT');
        expect(decision.policyVersion).toBe(VERSION);
      }
    }
  });

  it('follows the status list from the policy file, not a fixed list', () => {
    expect(code(order({ status: 'processing' }), policy(['pending']))).toBe('STATUS_NOT_ALLOWED');
    expect(code(order({ status: 'on_hold' }), policy(['on_hold']))).toBe('UNPAID_ORDER');
    expect(code(order({ status: 'pending' }), policy(['on_hold']))).toBe('STATUS_NOT_ALLOWED');
  });

  // Rule order: each pair shows that the earlier rule wins when both match.
  it('ALREADY_CANCELLED wins over STATUS_NOT_ALLOWED (cancelled is never in the list)', () => {
    expect(code(order({ status: 'cancelled' }), policy(['pending']))).toBe('ALREADY_CANCELLED');
  });

  it('ALREADY_CANCELLED wins over PAID_ORDER', () => {
    expect(code(order({ status: 'cancelled', paid: true }))).toBe('ALREADY_CANCELLED');
  });

  it('STATUS_NOT_ALLOWED wins over PAID_ORDER', () => {
    expect(code(order({ status: 'completed', paid: true }))).toBe('STATUS_NOT_ALLOWED');
  });

  it('ignores totals, refunds, currency and delivery: only status and paid count', () => {
    const odd = order({ currency: 'EUR', totalCents: 0, refundedCents: 999, deliveredOn: '2020-01-01' });
    expect(code(odd)).toBe('UNPAID_ORDER');
    expect(code({ ...odd, paid: true })).toBe('PAID_ORDER');
  });

  it('works with the frozen committed policy and does not change the order', () => {
    const committed = loadPolicy().cancel;
    const o = Object.freeze(order({ status: 'on_hold' }));
    expect(decideCancel(o, committed)).toEqual({
      decision: 'AUTO_APPROVE',
      reasonCode: 'UNPAID_ORDER',
      policyVersion: committed.policyVersion,
    });
  });

  // The demo orders (handoff section 5): none of them may be cancelled automatically.
  it.each<[string, OrderStatus, boolean, string]>([
    ['20', 'completed', true, 'STATUS_NOT_ALLOWED'],
    ['21', 'processing', true, 'PAID_ORDER'],
    ['22', 'completed', true, 'STATUS_NOT_ALLOWED'],
    ['23', 'completed', true, 'STATUS_NOT_ALLOWED'],
    ['24', 'refunded', false, 'STATUS_NOT_ALLOWED'],
    ['25', 'completed', true, 'STATUS_NOT_ALLOWED'],
    ['26', 'processing', true, 'PAID_ORDER'],
  ])('demo order #%s (%s, paid %s) -> %s', (orderId, status, paid, expected) => {
    expect(code(order({ orderId, status, paid }), loadPolicy().cancel)).toBe(expected);
  });
});