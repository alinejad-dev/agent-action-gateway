import { describe, expect, it } from 'vitest';
import type { RequestStatus, RowChange } from '../src/actions/refundAnswer.js';
import {
  planAfterApproval,
  recheckDetail,
  rowAfterApprovedReadError,
  rowAfterApprovedRefund,
  type ApprovedRow,
} from '../src/approvals/recheck.js';
import { loadPolicy, type RefundPolicy } from '../src/policy/policyFile.js';
import type { ActionRejection, OrderSnapshot } from '../src/store/adapter.js';

const NOW = new Date('2026-12-08T10:00:00Z');
const NEW_VERSION = '2026-12-17.1+aaaaaaaaaaaa';
const OLD_VERSION = '2026-12-06.1+86a46229e277';

// The refund rules of config/policy.json (label differs on purpose: the fresh check uses the CURRENT policy).
const POLICY: RefundPolicy = {
  currency: 'USD',
  autoApproveMaxCents: 2500,
  returnWindowDays: 30,
  timeZone: 'UTC',
  refundableStatuses: ['completed'],
  allowPartialRefunds: true,
  policyVersion: NEW_VERSION,
};

function order(change: Partial<OrderSnapshot>): OrderSnapshot {
  return {
    orderId: '22',
    status: 'completed',
    paid: true,
    currency: 'USD',
    totalCents: 8900,
    refundedCents: 0,
    deliveredOn: '2026-12-01',
    ...change,
  };
}

function approved(change: Partial<ApprovedRow> = {}): ApprovedRow {
  return {
    id: 'f6393d45-808f-45f8-96b6-be02b28e3689',
    amountCents: 8900,
    currency: 'USD',
    decision: 'NEEDS_APPROVAL',
    reasonCode: 'ABOVE_AUTO_LIMIT',
    policyVersion: OLD_VERSION,
    ...change,
  };
}

// The rules of migrations 001 + 002 for a change that starts from an approved row (written out once more in JS).
function keepsDatabaseRulesFromApproved(change: RowChange): void {
  const allowed: RequestStatus[] = ['rejected', 'succeeded', 'failed', 'unknown'];
  expect(allowed).toContain(change.status);
  expect(change.reasonCode).toMatch(/^[A-Z][A-Z0-9_]{0,63}$/);
  if (change.status === 'rejected') {
    expect(change.decision).toBe('REJECT');
  }
  if (change.status === 'succeeded' || change.status === 'unknown') {
    expect(['AUTO_APPROVE', 'NEEDS_APPROVAL']).toContain(change.decision);
  }
  if (change.status === 'succeeded') {
    expect(change.storeRefundId).not.toBeNull();
  } else {
    expect(change.storeRefundId).toBeNull();
  }
  expect(change.policyVersion).not.toBeNull();
  expect((change.policyVersion ?? '').length).toBeLessThanOrEqual(64);
}

describe('planAfterApproval (the current policy decides once more after a person approved)', () => {
  // The 7 demo orders (handoff v22 s5, dates relative to Dec 8), each approved for its full amount.
  it.each([
    ['#20 $18 within the limit', order({ orderId: '20', totalCents: 1800, deliveredOn: '2026-11-29' }), 'refund'],
    [
      '#21 not delivered',
      order({ orderId: '21', status: 'processing', totalCents: 12900, deliveredOn: null }),
      'NOT_DELIVERED',
    ],
    ['#22 $89 above the limit', order({ orderId: '22', totalCents: 8900, deliveredOn: '2026-12-01' }), 'refund'],
    [
      '#23 outside the window',
      order({ orderId: '23', totalCents: 6400, deliveredOn: '2026-10-21' }),
      'OUTSIDE_RETURN_WINDOW',
    ],
    [
      '#24 refunded, unpaid',
      order({
        orderId: '24',
        status: 'refunded',
        paid: false,
        totalCents: 7500,
        refundedCents: 7500,
        deliveredOn: '2026-11-26',
      }),
      'ALREADY_REFUNDED',
    ],
    ['#25 $35 above the limit', order({ orderId: '25', totalCents: 3500, deliveredOn: '2026-12-03' }), 'refund'],
    [
      '#26 not delivered',
      order({ orderId: '26', status: 'processing', totalCents: 2200, deliveredOn: null }),
      'NOT_DELIVERED',
    ],
  ])('%s -> %s', (_name, snapshot, expected) => {
    const plan = planAfterApproval(snapshot, approved({ amountCents: snapshot.totalCents }), POLICY, NOW);
    if (expected === 'refund') {
      expect(plan.action).toBe('refund');
    } else {
      expect(plan).toMatchObject({ action: 'reject', change: { reasonCode: expected } });
    }
  });

  it('a request above the limit is still sent: a person approved it (NEEDS_APPROVAL means send)', () => {
    expect(planAfterApproval(order({}), approved(), POLICY, NOW)).toEqual({
      action: 'refund',
      recheck: { decision: 'NEEDS_APPROVAL', reasonCode: 'ABOVE_AUTO_LIMIT', policyVersion: NEW_VERSION },
    });
  });

  it('AUTO_APPROVE (the limit was raised in the meantime) is sent too', () => {
    const plan = planAfterApproval(order({}), approved(), { ...POLICY, autoApproveMaxCents: 10_000 }, NOW);
    expect(plan).toEqual({
      action: 'refund',
      recheck: { decision: 'AUTO_APPROVE', reasonCode: 'WITHIN_AUTO_LIMIT', policyVersion: NEW_VERSION },
    });
  });

  it('refunded in the meantime -> approved -> rejected ALREADY_REFUNDED with the CURRENT policy version', () => {
    const plan = planAfterApproval(order({ status: 'refunded', refundedCents: 8900 }), approved(), POLICY, NOW);
    expect(plan).toEqual({
      action: 'reject',
      recheck: { decision: 'REJECT', reasonCode: 'ALREADY_REFUNDED', policyVersion: NEW_VERSION },
      change: {
        status: 'rejected',
        decision: 'REJECT',
        reasonCode: 'ALREADY_REFUNDED',
        policyVersion: NEW_VERSION,
        storeRefundId: null,
      },
    });
    if (plan.action === 'reject') {
      keepsDatabaseRulesFromApproved(plan.change);
    }
  });

  it('partly refunded in the meantime -> AMOUNT_EXCEEDS_REMAINING (nothing is refunded twice)', () => {
    const plan = planAfterApproval(order({ refundedCents: 2000 }), approved(), POLICY, NOW);
    expect(plan).toMatchObject({ action: 'reject', change: { reasonCode: 'AMOUNT_EXCEEDS_REMAINING' } });
  });

  it('uses the amount and currency of the stored row', () => {
    expect(planAfterApproval(order({}), approved({ currency: 'EUR' }), POLICY, NOW)).toMatchObject({
      action: 'reject',
      change: { reasonCode: 'CURRENCY_MISMATCH' },
    });
    expect(planAfterApproval(order({}), approved({ amountCents: 9000 }), POLICY, NOW)).toMatchObject({
      action: 'reject',
      change: { reasonCode: 'AMOUNT_EXCEEDS_REMAINING' },
    });
  });

  it('uses the clock it is given (return window counted on that day)', () => {
    const day30 = new Date('2026-12-31T23:59:00Z');
    const day31 = new Date('2027-01-01T00:00:00Z');
    expect(planAfterApproval(order({}), approved(), POLICY, day30).action).toBe('refund');
    expect(planAfterApproval(order({}), approved(), POLICY, day31)).toMatchObject({
      action: 'reject',
      change: { reasonCode: 'OUTSIDE_RETURN_WINDOW' },
    });
  });

  it('works with the real config/policy.json', () => {
    const plan = planAfterApproval(order({}), approved(), loadPolicy().refund, NOW);
    expect(plan.action).toBe('refund');
    expect(plan.recheck.policyVersion).toBe(loadPolicy().refund.policyVersion);
  });

  it.each([
    ['decision AUTO_APPROVE', { decision: 'AUTO_APPROVE' }],
    ['decision REJECT', { decision: 'REJECT' }],
    ['no decision', { decision: null }],
    ['no reason code', { reasonCode: null }],
    ['no policy version', { policyVersion: null }],
  ])('refuses a row with %s (not an approved request: our bug)', (_name, change) => {
    const message = 'not an approved NEEDS_APPROVAL';
    expect(() => planAfterApproval(order({}), approved(change), POLICY, NOW)).toThrow(message);
    expect(() => rowAfterApprovedReadError('UNAVAILABLE', approved(change))).toThrow(message);
    expect(() => rowAfterApprovedRefund(approved(change), { outcome: 'unknown' })).toThrow(message);
  });
});

describe('rowAfterApprovedReadError (the order could not be read again: nothing was sent)', () => {
  it('a missing order -> rejected ORDER_NOT_FOUND, original policy version kept', () => {
    const change = rowAfterApprovedReadError('NOT_FOUND', approved());
    expect(change).toEqual({
      status: 'rejected',
      decision: 'REJECT',
      reasonCode: 'ORDER_NOT_FOUND',
      policyVersion: OLD_VERSION,
      storeRefundId: null,
    });
    keepsDatabaseRulesFromApproved(change);
  });

  it.each(['UNAVAILABLE', 'AUTH', 'BAD_RESPONSE'] as const)('%s -> failed STORE_UNAVAILABLE at once', (kind) => {
    const change = rowAfterApprovedReadError(kind, approved());
    expect(change).toEqual({
      status: 'failed',
      decision: 'NEEDS_APPROVAL',
      reasonCode: 'STORE_UNAVAILABLE',
      policyVersion: OLD_VERSION,
      storeRefundId: null,
    });
    keepsDatabaseRulesFromApproved(change);
  });
});

describe('rowAfterApprovedRefund (the store answered the approved refund)', () => {
  it('created -> succeeded, keeps NEEDS_APPROVAL / ABOVE_AUTO_LIMIT and the original policy version', () => {
    const change = rowAfterApprovedRefund(approved(), { outcome: 'created', storeRefundId: '39', amountCents: 8900 });
    expect(change).toEqual({
      status: 'succeeded',
      decision: 'NEEDS_APPROVAL',
      reasonCode: 'ABOVE_AUTO_LIMIT',
      policyVersion: OLD_VERSION,
      storeRefundId: '39',
    });
    keepsDatabaseRulesFromApproved(change);
  });

  it.each([
    'WRITE_KEY_MISSING',
    'AUTH',
    'ORDER_NOT_FOUND',
    'STORE_REFUSED',
    'INVALID_REQUEST',
    'STORE_UNAVAILABLE',
  ] satisfies ActionRejection[])('rejected %s -> failed with the store code', (reason) => {
    const change = rowAfterApprovedRefund(approved(), { outcome: 'rejected', reason });
    expect(change).toEqual({
      status: 'failed',
      decision: 'NEEDS_APPROVAL',
      reasonCode: reason,
      policyVersion: OLD_VERSION,
      storeRefundId: null,
    });
    keepsDatabaseRulesFromApproved(change);
  });

  it('unknown -> unknown (never retried; reconciliation finds it by the request id)', () => {
    const change = rowAfterApprovedRefund(approved(), { outcome: 'unknown' });
    expect(change).toEqual({
      status: 'unknown',
      decision: 'NEEDS_APPROVAL',
      reasonCode: 'ABOVE_AUTO_LIMIT',
      policyVersion: OLD_VERSION,
      storeRefundId: null,
    });
    keepsDatabaseRulesFromApproved(change);
  });
});

describe('recheckDetail (audit detail of the fresh check)', () => {
  it('records the day, the fresh result and the order field by field (no customer data)', () => {
    const snapshot = order({ refundedCents: 100 });
    const recheck = {
      decision: 'NEEDS_APPROVAL',
      reasonCode: 'ABOVE_AUTO_LIMIT',
      policyVersion: NEW_VERSION,
    } as const;
    expect(recheckDetail(snapshot, recheck, new Date('2026-12-17T22:30:00Z'), 'Europe/Istanbul')).toEqual({
      step: 'approved-recheck',
      today: '2026-12-18',
      recheck: { decision: 'NEEDS_APPROVAL', reasonCode: 'ABOVE_AUTO_LIMIT', policyVersion: NEW_VERSION },
      order: {
        orderId: '22',
        status: 'completed',
        paid: true,
        currency: 'USD',
        totalCents: 8900,
        refundedCents: 100,
        deliveredOn: '2026-12-01',
      },
    });
  });

  it('a new snapshot field does not reach the audit log unnoticed', () => {
    const snapshot = { ...order({}), customerEmail: 'ava@example.test' } as OrderSnapshot;
    const recheck = { decision: 'REJECT', reasonCode: 'NOT_DELIVERED', policyVersion: NEW_VERSION } as const;
    expect(JSON.stringify(recheckDetail(snapshot, recheck, NOW, 'UTC'))).not.toContain('ava@example.test');
  });
});