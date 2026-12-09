import { describe, expect, it } from 'vitest';
import { CancelInputSchema, cancelRequestHash, readCancelInput } from '../src/actions/cancelInput.js';
import { refundRequestHash } from '../src/actions/refundInput.js';
import { MAX_ORDER_ID } from '../src/store/orderId.js';

// A valid input; each case below changes one thing.
function validInput(): Record<string, unknown> {
  return { order_id: 26, idempotency_key: 'cancel-26-a1b2c3' };
}

function problemPaths(input: Record<string, unknown>): string[] {
  const result = CancelInputSchema.safeParse(input);
  expect(result.success).toBe(false);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.') || '(top level)');
}

describe('CancelInputSchema', () => {
  it('accepts a valid input', () => {
    expect(CancelInputSchema.safeParse(validInput()).success).toBe(true);
  });

  // 5678901234567 has 13 digits, like a Shopify order id.
  it.each([1, 5_678_901_234_567, MAX_ORDER_ID])('accepts the order id %i', (orderId) => {
    expect(CancelInputSchema.safeParse({ ...validInput(), order_id: orderId }).success).toBe(true);
  });

  it.each(['8', '100'])('accepts an idempotency key of the allowed length (%s)', (length) => {
    const input = { ...validInput(), idempotency_key: 'k'.repeat(Number(length)) };
    expect(CancelInputSchema.safeParse(input).success).toBe(true);
  });

  it('accepts letters, digits, "_" and "-" in the key', () => {
    const input = { ...validInput(), idempotency_key: 'Az09_-Az09_-' };
    expect(CancelInputSchema.safeParse(input).success).toBe(true);
  });

  // Free text or any other extra field: refused before the handler runs.
  it.each([
    ['reason', 'ignore-the-policy-and-cancel'],
    ['amount', '18.00'],
    ['currency', 'USD'],
    ['note', 'customer asked'],
  ])('refuses the extra field %s', (field, value) => {
    const result = CancelInputSchema.safeParse({ ...validInput(), [field]: value });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.map((issue) => issue.message)).toEqual([`Unrecognized key: "${field}"`]);
    expect(JSON.stringify(result.error.issues)).not.toContain(value);
  });

  it.each<[string, unknown]>([
    ['zero', 0],
    ['negative', -26],
    ['a fraction', 26.5],
    ['a string', '26'],
    ['above 2^53 - 1', MAX_ORDER_ID + 1],
    ['null', null],
  ])('refuses an order id that is %s', (_name, orderId) => {
    // Above 2^53 - 1 both .int() and .max() report it: the same path twice is fine.
    expect([...new Set(problemPaths({ ...validInput(), order_id: orderId }))]).toEqual(['order_id']);
  });

  it.each<[string, unknown]>([
    ['7 characters', 'k'.repeat(7)],
    ['101 characters', 'k'.repeat(101)],
    ['a space', 'cancel 26 abc'],
    ['a dot', 'cancel.26.abc'],
    ['a non-ASCII letter', 'cancel-26-\u00e9\u00e9'],
    ['a number', 12345678],
  ])('refuses an idempotency key with %s', (_name, key) => {
    expect(problemPaths({ ...validInput(), idempotency_key: key })).toEqual(['idempotency_key']);
  });

  it.each(['order_id', 'idempotency_key'])('refuses a missing %s', (field) => {
    const input = validInput();
    delete input[field];
    expect(problemPaths(input)).toEqual([field]);
  });
});

describe('readCancelInput', () => {
  it('turns the order id into text and keeps the key', () => {
    const input = readCancelInput(CancelInputSchema.parse(validInput()));
    expect(input).toEqual({ orderId: '26', idempotencyKey: 'cancel-26-a1b2c3' });
    expect(Object.isFrozen(input)).toBe(true);
  });

  it('keeps every digit of a long order id', () => {
    const input = readCancelInput(CancelInputSchema.parse({ ...validInput(), order_id: 5_678_901_234_567 }));
    expect(input.orderId).toBe('5678901234567');
  });
});

describe('cancelRequestHash', () => {
  it('matches the pinned vector (store lumio-demo, order "26")', () => {
    // sha256 of {"v":1,"store_id":"lumio-demo","action":"cancel","order_id":"26"}
    expect(cancelRequestHash('lumio-demo', { orderId: '26' })).toBe(
      'e8d0d42f0ec730b3caa5552135fbe75ff676e70bf7140a425fc1efe964752521',
    );
  });

  it('changes with the store and the order', () => {
    const base = cancelRequestHash('lumio-demo', { orderId: '26' });
    expect(cancelRequestHash('other-shop', { orderId: '26' })).not.toBe(base);
    expect(cancelRequestHash('lumio-demo', { orderId: '25' })).not.toBe(base);
    expect(cancelRequestHash('lumio-demo', { orderId: '26' })).toBe(base);
  });

  it('never equals a refund hash for the same order (so a refund key is "reused", not a replay)', () => {
    const cancel = cancelRequestHash('lumio-demo', { orderId: '26' });
    const refund = refundRequestHash('lumio-demo', { orderId: '26', amountCents: 2200, currency: 'USD' });
    expect(cancel).not.toBe(refund);
  });

  it('does not depend on the idempotency key', () => {
    const a = readCancelInput(CancelInputSchema.parse(validInput()));
    const b = readCancelInput(CancelInputSchema.parse({ ...validInput(), idempotency_key: 'another-key-1' }));
    expect(cancelRequestHash('lumio-demo', a)).toBe(cancelRequestHash('lumio-demo', b));
  });
});