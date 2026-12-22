// The Slack approval message for a refund that waits for a person, and the message it becomes once the
// request is decided. Pure: no Slack, no database, no store. Block Kit JSON is built here so every text and
// every Slack size limit is unit-tested. No customer data: the message shows only what the gateway stores.
// The final text is built ONLY from the stored row, so updating an old message again always shows the
// same, current result (a click on an already decided request re-runs the update).
import type { RequestStatus } from '../actions/refundAnswer.js';
import { calendarDateIn } from '../policy/refund.js';
import type { OrderSnapshot } from '../store/adapter.js';
import type { StorePlatform } from '../store/platform.js';
import { formatCents } from '../woo/money.js';

export const APPROVE_ACTION = 'approve_refund';
export const DENY_ACTION = 'deny_refund';

/** What the message says about the request: all of it from the stored row. */
export type ApprovalRequestView = Readonly<{
  requestId: string; // action_requests.id, also the button value
  orderId: string;
  amountCents: number;
  currency: string;
  platform: StorePlatform;
  storeId: string;
  expiresAt: Date; // set by the database clock when the request started waiting
}>;

/** The rules the message mentions, from the current policy file. */
export type ApprovalMessageRules = Readonly<{
  autoApproveMaxCents: number;
  policyCurrency: string;
  deniedCooldownDays: number;
  timeZone: string; // for "delivered N days ago" only
}>;

/** The stored row after a decision (or after the request finished). */
export type DecidedRow = Readonly<{
  status: RequestStatus;
  approver: string | null; // Slack user ID
  reasonCode: string | null;
  storeRefundId: string | null;
}>;

// Block Kit, only the parts used here.
export type PlainText = { type: 'plain_text'; text: string; emoji: false };
export type Mrkdwn = { type: 'mrkdwn'; text: string };
export type Confirm = {
  title: PlainText;
  text: PlainText;
  confirm: PlainText;
  deny: PlainText;
  style: 'primary' | 'danger';
};
export type Button = {
  type: 'button';
  action_id: string;
  text: PlainText;
  value: string;
  style: 'primary' | 'danger';
  confirm: Confirm;
};
export type Block =
  | { type: 'header'; text: PlainText }
  | { type: 'section'; text: Mrkdwn }
  | { type: 'section'; fields: Mrkdwn[] }
  | { type: 'context'; elements: Mrkdwn[] }
  | { type: 'actions'; elements: Button[] };
export type SlackMessage = Readonly<{ text: string; blocks: Block[] }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The approver column of migration 002.
const SLACK_USER_ID = /^[A-Z0-9]{2,32}$/;
const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

const PLATFORM_NAME: Readonly<Record<StorePlatform, string>> = { woocommerce: 'WooCommerce', shopify: 'Shopify' };

function plain(text: string): PlainText {
  return { type: 'plain_text', text, emoji: false };
}

function mrkdwn(text: string): Mrkdwn {
  return { type: 'mrkdwn', text };
}

/** Slack's three control characters in mrkdwn. Every stored value goes through this. */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function money(cents: number, currency: string): string {
  return `${formatCents(cents)} ${escapeMrkdwn(currency)}`;
}

function checkView(view: ApprovalRequestView): void {
  // Broken inputs are our bug: stop loudly instead of posting a wrong message.
  if (!UUID.test(view.requestId)) {
    throw new Error('approval message: the request id must be a lowercase UUID');
  }
  if (!Number.isSafeInteger(view.amountCents) || view.amountCents <= 0) {
    throw new Error('approval message: the amount must be whole, positive cents');
  }
  if (Number.isNaN(view.expiresAt.getTime())) {
    throw new Error('approval message: invalid expiry');
  }
}

/** "2026-12-18 09:05 UTC" */
export function formatExpiry(expiresAt: Date): string {
  const iso = expiresAt.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function dayNumber(date: string): number | null {
  const match = CALENDAR_DATE.exec(date);
  if (match === null) {
    return null;
  }
  const utc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(utc).toISOString().slice(0, 10) === date ? utc / DAY_MS : null;
}

/** "7 days ago (2026-12-10)", "today (2026-12-17)", "unknown". Display only: the policy counts on its own. */
export function describeDelivery(deliveredOn: string | null, now: Date, timeZone: string): string {
  if (deliveredOn === null) {
    return 'unknown';
  }
  const delivered = dayNumber(deliveredOn);
  const today = dayNumber(calendarDateIn(now, timeZone));
  if (delivered === null || today === null) {
    return 'unknown';
  }
  const days = today - delivered;
  if (days < 0) {
    return `${deliveredOn} (after today)`;
  }
  if (days === 0) {
    return `today (${deliveredOn})`;
  }
  return `${days} ${days === 1 ? 'day' : 'days'} ago (${deliveredOn})`;
}

function orderField(view: ApprovalRequestView): Mrkdwn {
  const where = `${PLATFORM_NAME[view.platform]}, store ${escapeMrkdwn(view.storeId)}`;
  return mrkdwn(`*Order*\n${escapeMrkdwn(view.orderId)} (${where})`);
}

function requestLine(view: ApprovalRequestView): Block {
  return { type: 'context', elements: [mrkdwn(`Request ${view.requestId}`)] };
}

const HEADER: Block = { type: 'header', text: plain('Refund approval') };

/**
 * The message posted when a refund starts waiting for a person.
 * order = the order as the store showed it just now (read key), or null if that read failed.
 */
export function approvalMessage(
  view: ApprovalRequestView,
  order: OrderSnapshot | null,
  rules: ApprovalMessageRules,
  now: Date,
): SlackMessage {
  checkView(view);
  const amount = money(view.amountCents, view.currency);
  const refundable =
    order === null
      ? 'unavailable: the store could not be read'
      : `${money(Math.max(order.totalCents - order.refundedCents, 0), order.currency)} of ` +
        money(order.totalCents, order.currency);
  const delivered = order === null ? 'unknown' : describeDelivery(order.deliveredOn, now, rules.timeZone);
  const limit = money(rules.autoApproveMaxCents, rules.policyCurrency);
  const orderId = escapeMrkdwn(view.orderId);

  const buttons: Button[] = [
    {
      type: 'button',
      action_id: APPROVE_ACTION,
      text: plain('Approve'),
      value: view.requestId,
      style: 'primary',
      confirm: {
        title: plain('Approve refund?'),
        text: plain(
          `The gateway re-reads order ${view.orderId}. If the current policy still allows it, ` +
            `a refund of ${formatCents(view.amountCents)} ${view.currency} is recorded in the store.`,
        ),
        confirm: plain('Approve'),
        deny: plain('Back'),
        style: 'primary',
      },
    },
    {
      type: 'button',
      action_id: DENY_ACTION,
      text: plain('Deny'),
      value: view.requestId,
      style: 'danger',
      confirm: {
        title: plain('Deny refund?'),
        text: plain(
          `Nothing is refunded. New refund requests for order ${view.orderId} are rejected for ` +
            `${rules.deniedCooldownDays} ${rules.deniedCooldownDays === 1 ? 'day' : 'days'}.`,
        ),
        confirm: plain('Deny'),
        deny: plain('Back'),
        style: 'danger',
      },
    },
  ];

  return {
    text: `Refund needs approval: order ${orderId}, ${amount}`,
    blocks: [
      HEADER,
      { type: 'section', text: mrkdwn(`*Refund needs approval:* ${amount} for order ${orderId}`) },
      {
        type: 'section',
        fields: [
          orderField(view),
          mrkdwn(`*Amount*\n${amount}`),
          mrkdwn(`*Refundable now*\n${refundable}`),
          mrkdwn(`*Why a person*\nAbove the automatic limit of ${limit}`),
          mrkdwn(`*Delivered*\n${delivered}`),
          mrkdwn(`*Expires*\n${formatExpiry(view.expiresAt)}`),
        ],
      },
      { type: 'actions', elements: buttons },
      {
        type: 'context',
        elements: [
          mrkdwn('Approve re-reads the order and checks it against the current policy before anything is refunded.'),
        ],
      },
      requestLine(view),
    ],
  };
}

function approvedBy(row: DecidedRow): string {
  if (row.approver === null || !SLACK_USER_ID.test(row.approver)) {
    throw new Error(`approval message: a ${row.status} request needs a valid approver`);
  }
  return `Approved by <@${row.approver}>`;
}

function code(row: DecidedRow): string {
  if (row.reasonCode === null) {
    throw new Error(`approval message: a ${row.status} request needs a reason code`);
  }
  return escapeMrkdwn(row.reasonCode);
}

/** The one line that replaces the buttons, from the stored row. */
export function resultLine(row: DecidedRow): string {
  switch (row.status) {
    case 'approved':
      return `${approvedBy(row)}: being sent to the store.`;
    case 'succeeded':
      if (row.storeRefundId === null) {
        throw new Error('approval message: a succeeded request needs a store refund id');
      }
      return `${approvedBy(row)}: refund recorded in the store (refund ${escapeMrkdwn(row.storeRefundId)}).`;
    case 'rejected':
      return `${approvedBy(row)}, but the fresh check rejected it: ${code(row)}. Nothing was refunded.`;
    case 'failed':
      // Never "not sent": the store may have refused it (STORE_REFUSED), or reconciliation found no refund there
      // (NOT_IN_STORE). This text is true for every code.
      return `${approvedBy(row)}, but no refund was recorded in the store: ${code(row)}. Nothing was refunded.`;
    case 'unknown':
      return (
        `${approvedBy(row)}, but the store did not confirm the refund. ` +
        'Do not refund by hand: reconciliation will check the store.'
      );
    case 'denied':
      if (row.approver === null || !SLACK_USER_ID.test(row.approver)) {
        throw new Error('approval message: a denied request needs a valid approver');
      }
      return `Denied by <@${row.approver}>. Nothing was refunded.`;
    case 'expired':
      return 'Expired: nobody decided in time. Nothing was refunded.';
    case 'cancelled':
      return 'Cancelled by an operator. Nothing was refunded.';
    case 'in_progress':
    case 'pending_approval':
      throw new Error(`approval message: a ${row.status} request is not decided`);
  }
}

/** The message after the decision: the same facts, the result instead of the buttons. */
export function decidedMessage(view: ApprovalRequestView, row: DecidedRow): SlackMessage {
  checkView(view);
  const amount = money(view.amountCents, view.currency);
  const result = resultLine(row);
  return {
    text: `Refund for order ${escapeMrkdwn(view.orderId)}: ${result}`,
    blocks: [
      HEADER,
      { type: 'section', fields: [orderField(view), mrkdwn(`*Amount*\n${amount}`)] },
      { type: 'section', text: mrkdwn(`*Result:* ${result}`) },
      requestLine(view),
    ],
  };
}