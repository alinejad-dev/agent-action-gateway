import { describe, expect, it } from 'vitest';
import {
  planReconcile,
  SAFE_DELAY_SECONDS,
  type ReconcileCandidate,
} from '../src/actions/reconcileRefund.js';
import type { FindRefundResult } from '../src/store/adapter.js';

const ID = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const VERSION = '2026-11-24.2+2bbc3f6d69fc';

// An unknown row as the flow leaves it after a lost store answer (decision AUTO_APPROVE).
function candidate(extra: Partial<ReconcileCandidate> = {}): ReconcileCandidate {
  return {
    id: ID,
    orderId: '20',
    status: 'unknown',
    decision: 'AUTO_APPROVE',
    reasonCode: 'WITHIN_AUTO_LIMIT',
    policyVersion: VERSION,
    amountCents: 1800,
    currency: 'USD',
    updatedAt: new Date('2026-12-06T08:00:00.000Z'),
    ...extra,
  };
}

// in_progress without a decision: interrupted before the decision step was committed.
const INTERRUPTED = candidate({ status: 'in_progress', decision: null, reasonCode: null, policyVersion: null });

const FOUND: FindRefundResult = { outcome: 'found', storeRefundId: '41', amountCents: 1800 };
const ABSENT: FindRefundResult = { outcome: 'absent' };
const DUPLICATE: FindRefundResult = { outcome: 'duplicate', storeRefundIds: ['41', '42'] };
const UNKNOWN: FindRefundResult = { outcome: 'unknown' };

describe('planReconcile: a request with a decision to execute (unknown, or in_progress after AUTO_APPROVE)', () => {
  it.each(['unknown', 'in_progress'] as const)('%s + found -> succeeded with the store refund id', (status) => {
    expect(planReconcile(candidate({ status }), FOUND)).toEqual({
      kind: 'apply',
      change: {
        status: 'succeeded',
        decision: 'AUTO_APPROVE',
        reasonCode: 'WITHIN_AUTO_LIMIT',
        policyVersion: VERSION,
        storeRefundId: '41',
      },
      outcome: 'reconciled:found',
      detail: { step: 'reconcile', from: status, storeAmountCents: 1800 },
      warning: null,
    });
  });

  it.each(['unknown', 'in_progress'] as const)('%s + absent -> failed NOT_IN_STORE, decision kept', (status) => {
    expect(planReconcile(candidate({ status }), ABSENT)).toEqual({
      kind: 'apply',
      change: {
        status: 'failed',
        decision: 'AUTO_APPROVE',
        reasonCode: 'NOT_IN_STORE',
        policyVersion: VERSION,
        storeRefundId: null,
      },
      outcome: 'reconciled:absent',
      detail: { step: 'reconcile', from: status },
      warning: null,
    });
  });

  it.each([1700, 1900])('found with %s cents -> still succeeded (the store has it), with a warning', (cents) => {
    const plan = planReconcile(candidate(), { outcome: 'found', storeRefundId: '41', amountCents: cents });
    expect(plan).toMatchObject({
      kind: 'apply',
      change: { status: 'succeeded', storeRefundId: '41' },
      detail: { storeAmountCents: cents },
      warning: `WARNING: the store recorded ${cents} cents for request ${ID}, 1800 cents were requested.`,
    });
  });

  it('a request approved by a person (NEEDS_APPROVAL) keeps its decision and reason too', () => {
    const approved = candidate({ decision: 'NEEDS_APPROVAL', reasonCode: 'ABOVE_AUTO_LIMIT', amountCents: 8900 });
    expect(planReconcile(approved, { outcome: 'found', storeRefundId: '41', amountCents: 8900 })).toMatchObject({
      kind: 'apply',
      change: { status: 'succeeded', decision: 'NEEDS_APPROVAL', reasonCode: 'ABOVE_AUTO_LIMIT' },
      warning: null,
    });
  });

  it('duplicate -> alert naming every store refund, nothing changes', () => {
    expect(planReconcile(candidate(), DUPLICATE)).toEqual({
      kind: 'alert',
      message: `ALERT: store refunds 41, 42 all carry request ${ID} (order 20). ` +
        'Nothing was changed: a person must check the store.',
    });
  });

  it('unknown store answer -> later, nothing changes', () => {
    expect(planReconcile(candidate(), UNKNOWN)).toEqual({
      kind: 'later',
      message: `the store gave no certain answer for request ${ID} (order 20). Nothing was changed: run again later.`,
    });
  });
});

describe('planReconcile: in_progress without a decision (interrupted before the decision commit)', () => {
  it('absent -> failed INTERRUPTED, no decision', () => {
    expect(planReconcile(INTERRUPTED, ABSENT)).toEqual({
      kind: 'apply',
      change: {
        status: 'failed',
        decision: null,
        reasonCode: 'INTERRUPTED',
        policyVersion: null,
        storeRefundId: null,
      },
      outcome: 'reconciled:interrupted',
      detail: { step: 'reconcile', from: 'in_progress' },
      warning: null,
    });
  });

  it('keeps whatever policy_version the row has (the claim never sets one, so normally null)', () => {
    const plan = planReconcile({ ...INTERRUPTED, policyVersion: VERSION }, ABSENT);
    expect(plan).toMatchObject({ kind: 'apply', change: { reasonCode: 'INTERRUPTED', policyVersion: VERSION } });
  });

  it('found -> alert: a refund for a request that never decided is never accepted silently', () => {
    expect(planReconcile(INTERRUPTED, FOUND)).toEqual({
      kind: 'alert',
      message: `ALERT: store refund 41 carries request ${ID} (order 20), which never got a decision. ` +
        'Nothing was changed: a person must check the store.',
    });
  });

  it('duplicate -> alert; unknown -> later', () => {
    expect(planReconcile(INTERRUPTED, DUPLICATE).kind).toBe('alert');
    expect(planReconcile(INTERRUPTED, UNKNOWN).kind).toBe('later');
  });
});

describe('planReconcile: approved by a person, never finished by the approval process (C3)', () => {
  const APPROVED = candidate({
    status: 'approved',
    decision: 'NEEDS_APPROVAL',
    reasonCode: 'ABOVE_AUTO_LIMIT',
    amountCents: 8900,
  });

  it('found -> succeeded, the decision and reason stay the person-approved ones', () => {
    expect(planReconcile(APPROVED, { outcome: 'found', storeRefundId: '41', amountCents: 8900 })).toEqual({
      kind: 'apply',
      change: {
        status: 'succeeded',
        decision: 'NEEDS_APPROVAL',
        reasonCode: 'ABOVE_AUTO_LIMIT',
        policyVersion: VERSION,
        storeRefundId: '41',
      },
      outcome: 'reconciled:found',
      detail: { step: 'reconcile', from: 'approved', storeAmountCents: 8900 },
      warning: null,
    });
  });

  it('absent -> failed NOT_IN_STORE: nothing was refunded', () => {
    expect(planReconcile(APPROVED, ABSENT)).toEqual({
      kind: 'apply',
      change: {
        status: 'failed',
        decision: 'NEEDS_APPROVAL',
        reasonCode: 'NOT_IN_STORE',
        policyVersion: VERSION,
        storeRefundId: null,
      },
      outcome: 'reconciled:absent',
      detail: { step: 'reconcile', from: 'approved' },
      warning: null,
    });
  });

  it('duplicate -> alert, unknown -> later (nothing changes)', () => {
    expect(planReconcile(APPROVED, DUPLICATE).kind).toBe('alert');
    expect(planReconcile(APPROVED, UNKNOWN).kind).toBe('later');
  });

  it.each([FOUND, ABSENT])('approved with another decision cannot exist -> throws (%o)', (store) => {
    expect(() => planReconcile(candidate({ status: 'approved' }), store)).toThrow(
      new Error(`planReconcile: request ${ID} is approved with decision AUTO_APPROVE`),
    );
    expect(() => planReconcile(candidate({ status: 'approved', decision: null, reasonCode: null }), store)).toThrow(
      new Error(`planReconcile: request ${ID} is approved without a decision`),
    );
  });
});

describe('planReconcile: rows that cannot be open (our bug) throw for every store answer', () => {
  const cases: [string, ReconcileCandidate, string][] = [
    ['open with REJECT', candidate({ decision: 'REJECT', reasonCode: 'NOT_PAID' }), 'is open with decision REJECT'],
    ['unknown without a decision', candidate({ decision: null, reasonCode: null }), 'is unknown without a decision'],
  ];
  for (const [name, row, message] of cases) {
    it.each([FOUND, ABSENT, DUPLICATE, UNKNOWN])(`${name} -> throws (%o)`, (store) => {
      expect(() => planReconcile(row, store)).toThrow(new Error(`planReconcile: request ${ID} ${message}`));
    });
  }

  it.each([FOUND, ABSENT])('a decision without a reason_code -> throws (%o)', (store) => {
    expect(() => planReconcile(candidate({ reasonCode: null }), store)).toThrow(
      new Error(`planReconcile: request ${ID} has a decision but no reason_code`),
    );
  });
});

describe('SAFE_DELAY_SECONDS', () => {
  it('is 15 minutes', () => {
    expect(SAFE_DELAY_SECONDS).toBe(900);
  });
});