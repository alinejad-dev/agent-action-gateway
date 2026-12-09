import { describe, expect, it } from 'vitest';
import {
  planCancelReconcile,
  readCancelStoreView,
  type CancelReconcileCandidate,
  type CancelStoreView,
} from '../src/actions/reconcileCancel.js';
import type { OrderSnapshot, OrderStatus } from '../src/store/adapter.js';
import { StoreError } from '../src/store/errors.js';

const ID = '5f0c2a7e-8b1d-4c3e-9a6f-2d4b8e1c7a90';
const VERSION = '2026-12-06.1+86a46229e277';
const CANCELLABLE: readonly OrderStatus[] = ['pending', 'on_hold', 'processing'];

// An unknown row as the cancel flow leaves it after a lost store answer (decision AUTO_APPROVE).
function candidate(extra: Partial<CancelReconcileCandidate> = {}): CancelReconcileCandidate {
  return {
    id: ID,
    orderId: '27',
    status: 'unknown',
    decision: 'AUTO_APPROVE',
    reasonCode: 'UNPAID_ORDER',
    policyVersion: VERSION,
    updatedAt: new Date('2026-12-07T08:00:00.000Z'),
    ...extra,
  };
}

// in_progress without a decision: interrupted before the decision step was committed.
const INTERRUPTED = candidate({ status: 'in_progress', decision: null, reasonCode: null, policyVersion: VERSION });

const order = (status: OrderStatus): CancelStoreView => ({ outcome: 'order', status });
const NOT_FOUND: CancelStoreView = { outcome: 'not_found' };
const UNKNOWN: CancelStoreView = { outcome: 'unknown' };

describe('planCancelReconcile: a request with a decision (unknown, or in_progress after AUTO_APPROVE)', () => {
  it.each(['unknown', 'in_progress'] as const)('%s + order cancelled -> succeeded, decision kept', (status) => {
    expect(planCancelReconcile(candidate({ status }), order('cancelled'), CANCELLABLE)).toEqual({
      kind: 'apply',
      change: {
        status: 'succeeded',
        decision: 'AUTO_APPROVE',
        reasonCode: 'UNPAID_ORDER',
        policyVersion: VERSION,
        storeRefundId: null,
      },
      outcome: 'reconciled:found',
      detail: { step: 'reconcile', from: status, storeStatus: 'cancelled' },
      warning: null,
    });
  });

  it.each([
    ['unknown', 'pending'],
    ['unknown', 'on_hold'],
    ['unknown', 'processing'],
    ['in_progress', 'pending'],
    ['in_progress', 'on_hold'],
  ] as const)('%s + order still %s (a status a cancel starts from) -> failed NOT_IN_STORE', (status, storeStatus) => {
    expect(planCancelReconcile(candidate({ status }), order(storeStatus), CANCELLABLE)).toEqual({
      kind: 'apply',
      change: {
        status: 'failed',
        decision: 'AUTO_APPROVE',
        reasonCode: 'NOT_IN_STORE',
        policyVersion: VERSION,
        storeRefundId: null,
      },
      outcome: 'reconciled:absent',
      detail: { step: 'reconcile', from: status, storeStatus },
      warning: null,
    });
  });

  it.each(['completed', 'refunded', 'failed', 'other'] as const)(
    'order now %s (neither cancelled nor cancellable) -> alert, nothing changes',
    (storeStatus) => {
      expect(planCancelReconcile(candidate(), order(storeStatus), CANCELLABLE)).toEqual({
        kind: 'alert',
        message: `ALERT: order 27 is ${storeStatus} in the store, neither cancelled nor a status a cancel starts ` +
          `from (cancel request ${ID}). Nothing was changed: a person must check the store.`,
      });
    },
  );

  it('uses the policy list it is given: a status left out of the list -> alert, not failed', () => {
    expect(planCancelReconcile(candidate(), order('processing'), ['pending', 'on_hold']).kind).toBe('alert');
    expect(planCancelReconcile(candidate(), order('completed'), ['completed']).kind).toBe('apply');
  });

  it('keeps a null policy_version as it is', () => {
    const plan = planCancelReconcile(candidate({ policyVersion: null }), order('cancelled'), CANCELLABLE);
    expect(plan.kind === 'apply' && plan.change.policyVersion).toBeNull();
  });
});

describe('planCancelReconcile: in_progress without a decision (interrupted before the decision commit)', () => {
  it.each(['pending', 'on_hold', 'processing', 'completed', 'refunded', 'failed', 'other'] as const)(
    'order %s (not cancelled) -> failed INTERRUPTED, no decision, policy_version kept',
    (storeStatus) => {
      expect(planCancelReconcile(INTERRUPTED, order(storeStatus), CANCELLABLE)).toEqual({
        kind: 'apply',
        change: {
          status: 'failed',
          decision: null,
          reasonCode: 'INTERRUPTED',
          policyVersion: VERSION,
          storeRefundId: null,
        },
        outcome: 'reconciled:interrupted',
        detail: { step: 'reconcile', from: 'in_progress', storeStatus },
        warning: null,
      });
    },
  );

  it('interrupted with no policy_version keeps null', () => {
    const plan = planCancelReconcile({ ...INTERRUPTED, policyVersion: null }, order('pending'), CANCELLABLE);
    expect(plan.kind === 'apply' && plan.change.policyVersion).toBeNull();
  });

  it('order cancelled although no decision was committed -> alert, never a guess', () => {
    expect(planCancelReconcile(INTERRUPTED, order('cancelled'), CANCELLABLE)).toEqual({
      kind: 'alert',
      message: `ALERT: order 27 is cancelled in the store, but cancel request ${ID} never got a decision. ` +
        'Nothing was changed: a person must check the store.',
    });
  });
});

describe('planCancelReconcile: the store gave no usable order', () => {
  it.each([candidate(), candidate({ status: 'in_progress' }), INTERRUPTED])(
    'order missing or trashed -> alert (row %#)',
    (c) => {
      expect(planCancelReconcile(c, NOT_FOUND, CANCELLABLE)).toEqual({
        kind: 'alert',
        message: `ALERT: order 27 of cancel request ${ID} is not in the store (missing or trashed). ` +
          'Nothing was changed: a person must check the store.',
      });
    },
  );

  it.each([candidate(), candidate({ status: 'in_progress' }), INTERRUPTED])(
    'no certain answer -> later (row %#)',
    (c) => {
      expect(planCancelReconcile(c, UNKNOWN, CANCELLABLE)).toEqual({
        kind: 'later',
        message: `the store gave no certain answer for cancel request ${ID} (order 27). ` +
          'Nothing was changed: run again later.',
      });
    },
  );
});

describe('planCancelReconcile: rows that cannot be open are bugs', () => {
  const views = [order('cancelled'), order('pending'), order('completed'), NOT_FOUND, UNKNOWN];

  it.each(views)('decision REJECT throws for every store answer (%#)', (view) => {
    expect(() => planCancelReconcile(candidate({ decision: 'REJECT' }), view, CANCELLABLE)).toThrow(
      new Error(`planCancelReconcile: cancel request ${ID} is open with decision REJECT`),
    );
  });

  it.each(views)('decision NEEDS_APPROVAL throws for every store answer (%#)', (view) => {
    expect(() => planCancelReconcile(candidate({ decision: 'NEEDS_APPROVAL' }), view, CANCELLABLE)).toThrow(
      new Error(`planCancelReconcile: cancel request ${ID} is open with decision NEEDS_APPROVAL`),
    );
  });

  it.each(views)('unknown without a decision throws for every store answer (%#)', (view) => {
    const row = candidate({ decision: null, reasonCode: null });
    expect(() => planCancelReconcile(row, view, CANCELLABLE)).toThrow(
      new Error(`planCancelReconcile: cancel request ${ID} is unknown without a decision`),
    );
  });

  it.each([order('cancelled'), order('pending')])('a decision without reason_code throws (%#)', (view) => {
    expect(() => planCancelReconcile(candidate({ reasonCode: null }), view, CANCELLABLE)).toThrow(
      new Error(`planCancelReconcile: cancel request ${ID} has a decision but no reason_code`),
    );
  });
});

describe('readCancelStoreView', () => {
  const snapshot = (status: OrderStatus): OrderSnapshot => ({
    orderId: '27',
    status,
    paid: false,
    currency: 'USD',
    totalCents: 1800,
    refundedCents: 0,
    deliveredOn: null,
  });

  it('reads the order once with getOrder and returns only its status', async () => {
    const asked: string[] = [];
    const view = await readCancelStoreView(
      {
        getOrder: async (orderId) => {
          asked.push(orderId);
          return snapshot('on_hold');
        },
      },
      '27',
    );
    expect(view).toEqual({ outcome: 'order', status: 'on_hold' });
    expect(asked).toEqual(['27']);
  });

  it('NOT_FOUND -> not_found', async () => {
    const adapter = { getOrder: async () => Promise.reject(new StoreError('NOT_FOUND', 'Order not found', 404)) };
    await expect(readCancelStoreView(adapter, '27')).resolves.toEqual({ outcome: 'not_found' });
  });

  it.each(['AUTH', 'UNAVAILABLE', 'BAD_RESPONSE'] as const)('%s -> unknown', async (kind) => {
    const adapter = { getOrder: async () => Promise.reject(new StoreError(kind, 'store error')) };
    await expect(readCancelStoreView(adapter, '27')).resolves.toEqual({ outcome: 'unknown' });
  });

  it('any other error is a bug: thrown, never turned into an answer', async () => {
    const bug = new TypeError('boom');
    await expect(readCancelStoreView({ getOrder: async () => Promise.reject(bug) }, '27')).rejects.toBe(bug);
  });
});