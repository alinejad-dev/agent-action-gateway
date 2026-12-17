import { describe, expect, it } from 'vitest';
import {
  answerFromCancelRow,
  CANCEL_KEY_REUSED_ANSWER,
  CANCEL_PENDING_ANSWER,
  rowAfterCancelDecision,
  rowAfterCancelExecution,
  type StoredCancelRequest,
} from '../src/actions/cancelAnswer.js';
import {
  KEY_REUSED_ANSWER,
  REFUND_PENDING_ANSWER,
  STORE_UNAVAILABLE_MESSAGE,
  type RequestStatus,
  type RowChange,
} from '../src/actions/refundAnswer.js';
import type { CancelRejectCode } from '../src/policy/cancel.js';
import type { ActionRejection } from '../src/store/adapter.js';

const VERSION = '2026-12-06.1+000000000000';
const AUTO = { decision: 'AUTO_APPROVE', reasonCode: 'UNPAID_ORDER', policyVersion: VERSION } as const;
const ID = '0b6f2d3c-2b8e-4f43-9d2a-6a1b4c5d6e7f';

// The rules of migrations/001_init.sql that a row change must keep, starting from in_progress.
// A cancel never stores a refund id.
function keepsDatabaseRules(change: RowChange): void {
  expect(['in_progress', 'rejected', 'succeeded', 'failed', 'unknown']).toContain(change.status);
  expect(change.reasonCode).toMatch(/^[A-Z][A-Z0-9_]{0,63}$/);
  if (change.status === 'rejected') {
    expect(change.decision).toBe('REJECT');
  }
  if (change.status === 'succeeded' || change.status === 'unknown') {
    expect(change.decision).toBe('AUTO_APPROVE');
  }
  expect(change.storeRefundId).toBeNull();
  expect((change.policyVersion ?? '').length).toBeLessThanOrEqual(64);
}

function row(change: Partial<StoredCancelRequest> = {}): StoredCancelRequest {
  return { id: ID, status: 'succeeded', decision: 'AUTO_APPROVE', reasonCode: 'UNPAID_ORDER', ...change };
}

describe('rowAfterCancelDecision', () => {
  it.each<CancelRejectCode>(['ALREADY_CANCELLED', 'STATUS_NOT_ALLOWED', 'PAID_ORDER'])(
    'REJECT %s -> rejected with the policy version',
    (reasonCode) => {
      const change = rowAfterCancelDecision({ decision: 'REJECT', reasonCode, policyVersion: VERSION });
      expect(change).toEqual({
        status: 'rejected',
        decision: 'REJECT',
        reasonCode,
        policyVersion: VERSION,
        storeRefundId: null,
      });
      keepsDatabaseRules(change);
    },
  );

  it('AUTO_APPROVE stays in_progress until the store answers', () => {
    const change = rowAfterCancelDecision(AUTO);
    expect(change).toEqual({
      status: 'in_progress',
      decision: 'AUTO_APPROVE',
      reasonCode: 'UNPAID_ORDER',
      policyVersion: VERSION,
      storeRefundId: null,
    });
    keepsDatabaseRules(change);
  });
});

describe('rowAfterCancelExecution', () => {
  it('cancelled -> succeeded, the policy reason kept', () => {
    const change = rowAfterCancelExecution(AUTO, { outcome: 'cancelled' });
    expect(change).toEqual({
      status: 'succeeded',
      decision: 'AUTO_APPROVE',
      reasonCode: 'UNPAID_ORDER',
      policyVersion: VERSION,
      storeRefundId: null,
    });
    keepsDatabaseRules(change);
  });

  it.each<ActionRejection>(['WRITE_KEY_MISSING', 'AUTH', 'ORDER_NOT_FOUND', 'STORE_REFUSED', 'INVALID_REQUEST'])(
    'rejected %s -> failed with the store code',
    (reason) => {
      const change = rowAfterCancelExecution(AUTO, { outcome: 'rejected', reason });
      expect(change).toEqual({
        status: 'failed',
        decision: 'AUTO_APPROVE',
        reasonCode: reason,
        policyVersion: VERSION,
        storeRefundId: null,
      });
      keepsDatabaseRules(change);
    },
  );

  it('unknown -> unknown, never failed (the order may be cancelled)', () => {
    const change = rowAfterCancelExecution(AUTO, { outcome: 'unknown' });
    expect(change).toEqual({
      status: 'unknown',
      decision: 'AUTO_APPROVE',
      reasonCode: 'UNPAID_ORDER',
      policyVersion: VERSION,
      storeRefundId: null,
    });
    keepsDatabaseRules(change);
  });
});

describe('answerFromCancelRow', () => {
  it('builds the answer from the row only, with no amount', () => {
    expect(answerFromCancelRow(row(), false)).toEqual({
      ok: true,
      data: {
        request_id: ID,
        status: 'succeeded',
        decision: 'AUTO_APPROVE',
        reason_code: 'UNPAID_ORDER',
        replayed: false,
        next_step: 'The order is cancelled in the store. Nothing was refunded. Do not request it again.',
      },
    });
  });

  it('a replay gives the same answer with replayed: true', () => {
    const first = answerFromCancelRow(row(), false);
    const again = answerFromCancelRow(row(), true);
    expect(again).toEqual({ ...first, data: { ...(first.ok ? first.data : {}), replayed: true } });
  });

  const texts: Array<[RequestStatus, string]> = [
    ['rejected', 'This cancel is not allowed (see reason_code). Do not retry the same request.'],
    [
      'pending_approval',
      'A person must approve this cancel. Nothing is changed yet. ' +
        'Do not retry: the order is locked until a decision is made.',
    ],
    [
      'unknown',
      'The store did not confirm the cancel. Do not retry: the gateway will check the store and finish this request.',
    ],
    ['failed', 'The order was not cancelled (see reason_code). To try again, use a new idempotency_key.'],
    [
      'in_progress',
      'This request is still being processed or was interrupted. Do not retry: a person must check it.',
    ],
    [
      'cancelled',
      'This request was cancelled. Nothing was changed in the store. A new request needs a new idempotency_key.',
    ],
    // A cancel never waits for a person (no NEEDS_APPROVAL; constraint decided_means_needs_approval),
    // but the status type is shared, so a cancel row must never make the answer crash.
    ['approved', 'A person approved this cancel; it is being sent to the store. Do not retry.'],
    ['denied', 'A person denied this cancel. Do not retry.'],
    [
      'expired',
      'Nobody decided in time. Nothing was changed in the store. A new request needs a new idempotency_key.',
    ],
  ];

  it.each(texts)('status %s has its fixed next_step', (status, text) => {
    const answer = answerFromCancelRow(row({ status, reasonCode: 'STATUS_NOT_ALLOWED' }), false);
    expect(answer.ok && answer.data.next_step).toBe(text);
  });

  it('a paid order gets its own next_step: a person must handle it', () => {
    const paid = row({ status: 'rejected', decision: 'REJECT', reasonCode: 'PAID_ORDER' });
    const answer = answerFromCancelRow(paid, false);
    expect(answer.ok && answer.data.next_step).toBe(
      'The order is paid: cancelling it would not return the money. A person must handle it in the store. ' +
        'Do not retry.',
    );
  });

  it('PAID_ORDER text only for a rejected row (a failed row with that code keeps the failed text)', () => {
    const answer = answerFromCancelRow(row({ status: 'failed', reasonCode: 'PAID_ORDER' }), false);
    expect(answer.ok && answer.data.next_step).toBe(texts[3]![1]);
  });

  it('every next_step says whether to retry, and only the paid text mentions money', () => {
    const statuses: RequestStatus[] = ['succeeded', ...texts.map(([status]) => status)];
    for (const status of statuses) {
      const answer = answerFromCancelRow(row({ status, reasonCode: 'X' }), false);
      const text = answer.ok ? answer.data.next_step : '';
      expect(text).toMatch(/Do not (retry|request it again)|new idempotency_key/);
      expect(text).not.toMatch(/money|returned/i);
    }
  });

  it('a failed read (STORE_UNAVAILABLE) is an error answer with the shared message, also on replay', () => {
    const failed = row({ status: 'failed', decision: null, reasonCode: 'STORE_UNAVAILABLE' });
    const expected = { ok: false, code: 'STORE_UNAVAILABLE', message: STORE_UNAVAILABLE_MESSAGE };
    expect(answerFromCancelRow(failed, false)).toEqual(expected);
    expect(answerFromCancelRow(failed, true)).toEqual(expected);
  });

  it('only a failed row with STORE_UNAVAILABLE is an error answer (the code alone is not enough)', () => {
    const answer = answerFromCancelRow(row({ status: 'unknown', reasonCode: 'STORE_UNAVAILABLE' }), false);
    expect(answer).toMatchObject({ ok: true, data: { status: 'unknown', reason_code: 'STORE_UNAVAILABLE' } });
  });

  it('a missing order is a normal rejected answer (ORDER_NOT_FOUND)', () => {
    const answer = answerFromCancelRow(
      row({ status: 'rejected', decision: 'REJECT', reasonCode: 'ORDER_NOT_FOUND' }),
      false,
    );
    expect(answer).toMatchObject({ ok: true, data: { status: 'rejected', reason_code: 'ORDER_NOT_FOUND' } });
  });
});

describe('fixed error answers', () => {
  it('a reused key: same code and text as request_refund, frozen', () => {
    expect(CANCEL_KEY_REUSED_ANSWER).toEqual(KEY_REUSED_ANSWER);
    expect(Object.isFrozen(CANCEL_KEY_REUSED_ANSWER)).toBe(true);
  });

  it('another open request: CANCEL_PENDING with the same text as REFUND_PENDING, frozen', () => {
    expect(CANCEL_PENDING_ANSWER).toEqual({
      ok: false,
      code: 'CANCEL_PENDING',
      message: REFUND_PENDING_ANSWER.ok ? '' : REFUND_PENDING_ANSWER.message,
    });
    expect(Object.isFrozen(CANCEL_PENDING_ANSWER)).toBe(true);
  });

});