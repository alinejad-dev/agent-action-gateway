import { describe, expect, it } from 'vitest';
import {
  APPROVE_ACTION,
  approvalMessage,
  decidedMessage,
  DENY_ACTION,
  describeDelivery,
  escapeMrkdwn,
  formatExpiry,
  resultLine,
  type ApprovalMessageRules,
  type ApprovalRequestView,
  type Block,
  type DecidedRow,
  type SlackMessage,
} from '../src/approvals/message.js';
import type { RequestStatus } from '../src/actions/refundAnswer.js';
import type { OrderSnapshot } from '../src/store/adapter.js';

const REQUEST_ID = 'f6393d45-808f-45f8-96b6-be02b28e3689';
const NOW = new Date('2026-12-17T09:30:00Z');

const VIEW: ApprovalRequestView = {
  requestId: REQUEST_ID,
  orderId: '22',
  amountCents: 8900,
  currency: 'USD',
  platform: 'woocommerce',
  storeId: 'lumio-demo',
  expiresAt: new Date('2026-12-18T09:05:31.103Z'),
};

const RULES: ApprovalMessageRules = {
  autoApproveMaxCents: 2500,
  policyCurrency: 'USD',
  deniedCooldownDays: 7,
  timeZone: 'UTC',
};

const ORDER: OrderSnapshot = {
  orderId: '22',
  status: 'completed',
  paid: true,
  currency: 'USD',
  totalCents: 8900,
  refundedCents: 0,
  deliveredOn: '2026-12-10',
};

// Slack's documented limits for the parts used (Block Kit reference, checked Dec 17, 2026).
function keepsSlackLimits(message: SlackMessage): void {
  expect(message.text.length).toBeGreaterThan(0);
  expect(message.text.length).toBeLessThanOrEqual(4000);
  expect(message.blocks.length).toBeLessThanOrEqual(50);
  for (const block of message.blocks) {
    switch (block.type) {
      case 'header':
        expect(block.text.text.length).toBeLessThanOrEqual(150);
        break;
      case 'section':
        if ('fields' in block) {
          expect(block.fields.length).toBeLessThanOrEqual(10);
          for (const field of block.fields) {
            expect(field.text.length).toBeLessThanOrEqual(2000);
          }
        } else {
          expect(block.text.text.length).toBeLessThanOrEqual(3000);
        }
        break;
      case 'context':
        expect(block.elements.length).toBeLessThanOrEqual(10);
        break;
      case 'actions':
        expect(block.elements.length).toBeLessThanOrEqual(25);
        for (const button of block.elements) {
          expect(button.text.text.length).toBeLessThanOrEqual(75);
          expect(button.action_id.length).toBeLessThanOrEqual(255);
          expect(button.value.length).toBeLessThanOrEqual(2000);
          expect(button.confirm.title.text.length).toBeLessThanOrEqual(100);
          expect(button.confirm.text.text.length).toBeLessThanOrEqual(300);
          expect(button.confirm.confirm.text.length).toBeLessThanOrEqual(30);
          expect(button.confirm.deny.text.length).toBeLessThanOrEqual(30);
        }
        break;
    }
  }
}

function actionsOf(message: SlackMessage): Extract<Block, { type: 'actions' }>[] {
  return message.blocks.filter((block): block is Extract<Block, { type: 'actions' }> => block.type === 'actions');
}

function fieldsOf(message: SlackMessage): string[] {
  const block = message.blocks.find((b): b is Extract<Block, { type: 'section'; fields: unknown }> => 'fields' in b);
  return block === undefined ? [] : block.fields.map((field) => field.text);
}

describe('approvalMessage (posted when a refund starts waiting for a person)', () => {
  it('builds the whole message for order 22 ($89.00, above the $25.00 limit)', () => {
    const message = approvalMessage(VIEW, ORDER, RULES, NOW);
    expect(message).toEqual({
      text: 'Refund needs approval: order 22, 89.00 USD',
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: 'Refund approval', emoji: false } },
        { type: 'section', text: { type: 'mrkdwn', text: '*Refund needs approval:* 89.00 USD for order 22' } },
        {
          type: 'section',
          fields: [
            { type: 'mrkdwn', text: '*Order*\n22 (WooCommerce, store lumio-demo)' },
            { type: 'mrkdwn', text: '*Amount*\n89.00 USD' },
            { type: 'mrkdwn', text: '*Refundable now*\n89.00 USD of 89.00 USD' },
            { type: 'mrkdwn', text: '*Why a person*\nAbove the automatic limit of 25.00 USD' },
            { type: 'mrkdwn', text: '*Delivered*\n7 days ago (2026-12-10)' },
            { type: 'mrkdwn', text: '*Expires*\n2026-12-18 09:05 UTC' },
          ],
        },
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              action_id: 'approve_refund',
              text: { type: 'plain_text', text: 'Approve', emoji: false },
              value: REQUEST_ID,
              style: 'primary',
              confirm: {
                title: { type: 'plain_text', text: 'Approve refund?', emoji: false },
                text: {
                  type: 'plain_text',
                  text:
                    'The gateway re-reads order 22. If the current policy still allows it, ' +
                    'a refund of 89.00 USD is recorded in the store.',
                  emoji: false,
                },
                confirm: { type: 'plain_text', text: 'Approve', emoji: false },
                deny: { type: 'plain_text', text: 'Back', emoji: false },
                style: 'primary',
              },
            },
            {
              type: 'button',
              action_id: 'deny_refund',
              text: { type: 'plain_text', text: 'Deny', emoji: false },
              value: REQUEST_ID,
              style: 'danger',
              confirm: {
                title: { type: 'plain_text', text: 'Deny refund?', emoji: false },
                text: {
                  type: 'plain_text',
                  text: 'Nothing is refunded. New refund requests for order 22 are rejected for 7 days.',
                  emoji: false,
                },
                confirm: { type: 'plain_text', text: 'Deny', emoji: false },
                deny: { type: 'plain_text', text: 'Back', emoji: false },
                style: 'danger',
              },
            },
          ],
        },
        {
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text:
                'Approve re-reads the order and checks it against the current policy ' +
                'before anything is refunded.',
            },
          ],
        },
        { type: 'context', elements: [{ type: 'mrkdwn', text: `Request ${REQUEST_ID}` }] },
      ],
    });
    keepsSlackLimits(message);
  });

  it('the button value is the request id and nothing else; action ids are the exported constants', () => {
    const [actions] = actionsOf(approvalMessage(VIEW, ORDER, RULES, NOW));
    expect(actions?.elements.map((b) => [b.action_id, b.value])).toEqual([
      [APPROVE_ACTION, REQUEST_ID],
      [DENY_ACTION, REQUEST_ID],
    ]);
  });

  it('shows what is left to refund after an earlier partial refund', () => {
    const message = approvalMessage(VIEW, { ...ORDER, refundedCents: 2500 }, RULES, NOW);
    expect(fieldsOf(message)[2]).toBe('*Refundable now*\n64.00 USD of 89.00 USD');
  });

  it('never shows a negative remainder', () => {
    const message = approvalMessage(VIEW, { ...ORDER, refundedCents: 9000 }, RULES, NOW);
    expect(fieldsOf(message)[2]).toBe('*Refundable now*\n0.00 USD of 89.00 USD');
  });

  it('says "unavailable" when the store could not be read, and the delivery is then unknown', () => {
    const message = approvalMessage(VIEW, null, RULES, NOW);
    expect(fieldsOf(message)[2]).toBe('*Refundable now*\nunavailable: the store could not be read');
    expect(fieldsOf(message)[4]).toBe('*Delivered*\nunknown');
    // Still a complete message with both buttons.
    expect(actionsOf(message)[0]?.elements).toHaveLength(2);
  });

  it('shows an unknown delivery date as unknown', () => {
    const message = approvalMessage(VIEW, { ...ORDER, deliveredOn: null }, RULES, NOW);
    expect(fieldsOf(message)[4]).toBe('*Delivered*\nunknown');
  });

  it('names the platform and the store (Shopify)', () => {
    const view = { ...VIEW, orderId: '19130178207980', platform: 'shopify' as const, storeId: 'lumio-shopify' };
    const message = approvalMessage(view, { ...ORDER, orderId: '19130178207980' }, RULES, NOW);
    expect(fieldsOf(message)[0]).toBe('*Order*\n19130178207980 (Shopify, store lumio-shopify)');
    expect(message.text).toBe('Refund needs approval: order 19130178207980, 89.00 USD');
  });

  it('uses the limit and the cooldown from the rules it is given', () => {
    const message = approvalMessage(VIEW, ORDER, { ...RULES, autoApproveMaxCents: 5000, deniedCooldownDays: 1 }, NOW);
    expect(fieldsOf(message)[3]).toBe('*Why a person*\nAbove the automatic limit of 50.00 USD');
    const deny = actionsOf(message)[0]?.elements[1];
    expect(deny?.confirm.text.text).toBe(
      'Nothing is refunded. New refund requests for order 22 are rejected for 1 day.',
    );
  });

  it('counts "delivered N days ago" in the policy time zone', () => {
    const lateEvening = new Date('2026-12-17T22:30:00Z'); // already Dec 18 in Istanbul
    const utc = approvalMessage(VIEW, ORDER, RULES, lateEvening);
    const istanbul = approvalMessage(VIEW, ORDER, { ...RULES, timeZone: 'Europe/Istanbul' }, lateEvening);
    expect(fieldsOf(utc)[4]).toBe('*Delivered*\n7 days ago (2026-12-10)');
    expect(fieldsOf(istanbul)[4]).toBe('*Delivered*\n8 days ago (2026-12-10)');
  });

  it('names the limit in the policy currency (the limit is defined in it)', () => {
    const message = approvalMessage(VIEW, ORDER, { ...RULES, policyCurrency: 'EUR' }, NOW);
    expect(fieldsOf(message)[3]).toBe('*Why a person*\nAbove the automatic limit of 25.00 EUR');
  });

  it('escapes the currency too (second line of defence)', () => {
    const message = approvalMessage({ ...VIEW, currency: '<b>' }, null, RULES, NOW);
    expect(fieldsOf(message)[1]).toBe('*Amount*\n89.00 &lt;b&gt;');
  });

  it('writes money as amount + currency code, never with a "$" sign', () => {
    expect(JSON.stringify(approvalMessage(VIEW, ORDER, RULES, NOW))).not.toContain('$');
  });

  it('escapes Slack control characters in stored values', () => {
    // Not possible with today's database rules (store_id and order_id patterns); the escaping is a second line.
    const view = { ...VIEW, storeId: 'a<b>&c', orderId: '<!channel>' };
    const message = approvalMessage(view, ORDER, RULES, NOW);
    const all = JSON.stringify([message.text, fieldsOf(message)]);
    expect(all).toContain('a&lt;b&gt;&amp;c');
    expect(all).toContain('&lt;!channel&gt;');
    expect(all).not.toContain('<!channel>');
  });

  it('keeps every Slack limit with the longest values the database allows', () => {
    const view: ApprovalRequestView = {
      ...VIEW,
      orderId: String(Number.MAX_SAFE_INTEGER),
      amountCents: 2_147_483_647,
      storeId: 'x'.repeat(64),
    };
    const order = { ...ORDER, totalCents: 2_147_483_647, refundedCents: 1 };
    const message = approvalMessage(view, order, { ...RULES, deniedCooldownDays: 365 }, NOW);
    keepsSlackLimits(message);
    for (const status of ['succeeded', 'unknown', 'failed'] as const) {
      const longest = { approver: 'U'.padEnd(32, '9'), reasonCode: 'X'.repeat(64), storeRefundId: '9'.repeat(64) };
      keepsSlackLimits(decidedMessage(view, { status, ...longest }));
    }
  });

  it.each([
    ['an uppercase request id', { requestId: REQUEST_ID.toUpperCase() }, 'request id'],
    ['a request id that is not a UUID', { requestId: 'abc' }, 'request id'],
    ['an amount of 0', { amountCents: 0 }, 'amount'],
    ['a fractional amount', { amountCents: 1.5 }, 'amount'],
    ['an invalid expiry', { expiresAt: new Date(Number.NaN) }, 'expiry'],
  ])('refuses %s (our bug, never a wrong message)', (_name, change, message) => {
    expect(() => approvalMessage({ ...VIEW, ...change }, ORDER, RULES, NOW)).toThrow(message);
    const expired = { status: 'expired', approver: null, reasonCode: null, storeRefundId: null } as const;
    expect(() => decidedMessage({ ...VIEW, ...change }, expired)).toThrow(message);
  });
});

describe('describeDelivery (display only)', () => {
  it.each([
    ['2026-12-17', 'today (2026-12-17)'],
    ['2026-12-16', '1 day ago (2026-12-16)'],
    ['2026-12-10', '7 days ago (2026-12-10)'],
    ['2026-11-17', '30 days ago (2026-11-17)'],
    ['2026-12-18', '2026-12-18 (after today)'],
  ])('%s -> %s', (deliveredOn, expected) => {
    expect(describeDelivery(deliveredOn, NOW, 'UTC')).toBe(expected);
  });

  it.each([null, '2026-02-30', '17.12.2026', ''])('%s -> unknown', (deliveredOn) => {
    expect(describeDelivery(deliveredOn, NOW, 'UTC')).toBe('unknown');
  });

  it('counts days in the policy time zone', () => {
    const lateEvening = new Date('2026-12-17T22:30:00Z'); // already Dec 18 in Istanbul
    expect(describeDelivery('2026-12-17', lateEvening, 'UTC')).toBe('today (2026-12-17)');
    expect(describeDelivery('2026-12-17', lateEvening, 'Europe/Istanbul')).toBe('1 day ago (2026-12-17)');
  });
});

describe('formatExpiry and escapeMrkdwn', () => {
  it('shows the expiry in UTC to the minute', () => {
    expect(formatExpiry(new Date('2026-12-18T09:05:59.999Z'))).toBe('2026-12-18 09:05 UTC');
    expect(formatExpiry(new Date('2027-01-01T00:00:00Z'))).toBe('2027-01-01 00:00 UTC');
  });

  it('escapes &, < and > (in this order, so nothing is escaped twice)', () => {
    expect(escapeMrkdwn('a & <b> &lt;')).toBe('a &amp; &lt;b&gt; &amp;lt;');
    expect(escapeMrkdwn('lumio-demo 22')).toBe('lumio-demo 22');
  });
});

const APPROVER = 'U0BB2S2Q456';

function row(status: RequestStatus, change: Partial<DecidedRow> = {}): DecidedRow {
  return { status, approver: APPROVER, reasonCode: 'ABOVE_AUTO_LIMIT', storeRefundId: null, ...change };
}

describe('resultLine (built only from the stored row)', () => {
  it.each([
    [row('approved'), 'Approved by <@U0BB2S2Q456>: being sent to the store.'],
    [
      row('succeeded', { storeRefundId: '37' }),
      'Approved by <@U0BB2S2Q456>: refund recorded in the store (refund 37).',
    ],
    [
      row('rejected', { reasonCode: 'ALREADY_REFUNDED' }),
      'Approved by <@U0BB2S2Q456>, but the fresh check rejected it: ALREADY_REFUNDED. Nothing was refunded.',
    ],
    // failed: not sent (STORE_UNAVAILABLE), refused by the store, or not found there by reconciliation.
    [
      row('failed', { reasonCode: 'STORE_UNAVAILABLE' }),
      'Approved by <@U0BB2S2Q456>, but no refund was recorded in the store: STORE_UNAVAILABLE. Nothing was refunded.',
    ],
    [
      row('failed', { reasonCode: 'STORE_REFUSED' }),
      'Approved by <@U0BB2S2Q456>, but no refund was recorded in the store: STORE_REFUSED. Nothing was refunded.',
    ],
    [
      row('failed', { reasonCode: 'NOT_IN_STORE' }),
      'Approved by <@U0BB2S2Q456>, but no refund was recorded in the store: NOT_IN_STORE. Nothing was refunded.',
    ],
    [
      row('unknown'),
      'Approved by <@U0BB2S2Q456>, but the store did not confirm the refund. ' +
        'Do not refund by hand: reconciliation will check the store.',
    ],
    [row('denied', { reasonCode: 'ABOVE_AUTO_LIMIT' }), 'Denied by <@U0BB2S2Q456>. Nothing was refunded.'],
    [row('expired', { approver: null }), 'Expired: nobody decided in time. Nothing was refunded.'],
    [row('cancelled', { approver: null }), 'Cancelled by an operator. Nothing was refunded.'],
  ])('%o', (decided, expected) => {
    expect(resultLine(decided)).toBe(expected);
  });

  it('never says that money was returned', () => {
    const lines = [
      resultLine(row('succeeded', { storeRefundId: '1' })),
      resultLine(row('approved')),
      resultLine(row('unknown')),
    ].join(' ');
    expect(lines).not.toMatch(/money|returned/i);
  });

  it.each(['in_progress', 'pending_approval'] as const)('refuses %s: not decided', (status) => {
    expect(() => resultLine(row(status))).toThrow('is not decided');
  });

  it.each(['approved', 'succeeded', 'rejected', 'failed', 'unknown', 'denied'] as const)(
    '%s needs a valid approver',
    (status) => {
      const base = { storeRefundId: '1', reasonCode: 'X' };
      expect(() => resultLine(row(status, { ...base, approver: null }))).toThrow('valid approver');
      expect(() => resultLine(row(status, { ...base, approver: 'u0bb2s2q456' }))).toThrow('valid approver');
      expect(() => resultLine(row(status, { ...base, approver: '<@U1>' }))).toThrow('valid approver');
    },
  );

  it('a succeeded request needs the store refund id', () => {
    expect(() => resultLine(row('succeeded'))).toThrow('store refund id');
  });

  it.each(['rejected', 'failed'] as const)('%s needs a reason code', (status) => {
    expect(() => resultLine(row(status, { reasonCode: null }))).toThrow('reason code');
  });

  it('escapes stored codes and ids', () => {
    expect(resultLine(row('succeeded', { storeRefundId: '<b>' }))).toContain('(refund &lt;b&gt;)');
    expect(resultLine(row('failed', { reasonCode: 'A&B' }))).toContain('in the store: A&amp;B.');
  });
});

describe('decidedMessage (the message after the decision)', () => {
  it('keeps the facts, drops the buttons and shows the result', () => {
    const message = decidedMessage(VIEW, row('denied'));
    expect(message).toEqual({
      text: 'Refund for order 22: Denied by <@U0BB2S2Q456>. Nothing was refunded.',
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: 'Refund approval', emoji: false } },
        {
          type: 'section',
          fields: [
            { type: 'mrkdwn', text: '*Order*\n22 (WooCommerce, store lumio-demo)' },
            { type: 'mrkdwn', text: '*Amount*\n89.00 USD' },
          ],
        },
        {
          type: 'section',
          text: { type: 'mrkdwn', text: '*Result:* Denied by <@U0BB2S2Q456>. Nothing was refunded.' },
        },
        { type: 'context', elements: [{ type: 'mrkdwn', text: `Request ${REQUEST_ID}` }] },
      ],
    });
    keepsSlackLimits(message);
  });

  it.each(['approved', 'succeeded', 'rejected', 'failed', 'unknown', 'denied', 'expired', 'cancelled'] as const)(
    '%s: no buttons are left',
    (status) => {
      const message = decidedMessage(VIEW, row(status, { storeRefundId: '37' }));
      expect(actionsOf(message)).toEqual([]);
      expect(JSON.stringify(message)).not.toContain(APPROVE_ACTION);
      keepsSlackLimits(message);
    },
  );

  it('is the same for the same row (an update can be repeated)', () => {
    expect(decidedMessage(VIEW, row('expired'))).toEqual(decidedMessage(VIEW, row('expired')));
  });
});