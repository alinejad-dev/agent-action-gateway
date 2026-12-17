// What a click on an approval button means, before anything touches the database.
// Pure: no Slack, no database. readClick keeps only the listed fields of the Slack payload (the payload also
// carries a verification token, so it is never kept or logged whole); decideClick checks them in a fixed order.
// The decision itself (approve / deny) is made later by ONE atomic database update (src/db/approvals.ts).
import { APPROVE_ACTION, DENY_ACTION } from './message.js';

/** The fields of a block_actions payload the approval process uses. All are Slack IDs or our own values. */
export type ClickFields = Readonly<{
  teamId: string;
  channelId: string;
  userId: string;
  messageTs: string;
  actionId: string;
  value: string;
}>;

export type ReadClick = Readonly<{
  click: ClickFields;
  // Where an ephemeral answer to the clicker can go. Only kept for https://hooks.slack.com/. Never logged.
  responseUrl: string | null;
}>;

/** Where clicks are accepted: the workspace from auth.test, the channel and approvers from .env. */
export type ClickConfig = Readonly<{
  teamId: string;
  channelId: string;
  approverIds: readonly string[];
}>;

export type IgnoreReason = 'OTHER_WORKSPACE' | 'OTHER_CHANNEL' | 'UNKNOWN_ACTION' | 'BAD_VALUE' | 'BAD_USER';

export type ClickDecision =
  // Acknowledge and log one line; nothing else (not ours, or not a valid request id).
  | Readonly<{ kind: 'ignore'; reason: IgnoreReason }>
  // Acknowledge, tell the clicker privately, audit a refusal on the request. Nothing changes.
  | Readonly<{ kind: 'not_approver'; requestId: string; userId: string }>
  // An approver clicked Approve or Deny on a request of ours.
  | Readonly<{ kind: 'decide'; requestId: string; userId: string; decision: 'approve' | 'deny' }>;

export const NOT_APPROVER_TEXT = 'You are not on the approver list. Nothing changed.';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Member IDs as src/slack/keys.ts accepts them for SLACK_APPROVER_IDS (fits the approver column of 002).
const MEMBER_ID = /^[UW][A-Z0-9]{8,31}$/;
// The slack_message_ts column of migration 002.
const MESSAGE_TS = /^[0-9]{1,12}\.[0-9]{1,8}$/;
// Slack IDs are short; anything longer is not one of ours and is not compared or logged.
const MAX_ID_LENGTH = 64;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 2000 ? value : null;
}

function idOf(value: unknown): string | null {
  const id = text(record(value)?.id);
  return id !== null && id.length <= MAX_ID_LENGTH ? id : null;
}

/** response_url only if it really points at Slack. */
function slackResponseUrl(value: unknown): string | null {
  const raw = text(value);
  if (raw === null) {
    return null;
  }
  try {
    const url = new URL(raw);
    const slack =
      url.protocol === 'https:' &&
      url.hostname === 'hooks.slack.com' &&
      url.port === '' &&
      url.username === '' &&
      url.password === '';
    return slack ? raw : null;
  } catch {
    return null;
  }
}

/** The listed fields of a button click, or null if the payload is not one click on a message button. */
export function readClick(payload: unknown): ReadClick | null {
  const body = record(payload);
  if (body === null || body.type !== 'block_actions') {
    return null;
  }
  const actions = body.actions;
  if (!Array.isArray(actions) || actions.length !== 1) {
    return null;
  }
  const action = record(actions[0]);
  const teamId = idOf(body.team);
  const channelId = idOf(body.channel);
  const userId = idOf(body.user);
  const messageTs = text(record(body.container)?.message_ts);
  const actionId = text(action?.action_id);
  const value = text(action?.value);
  if (
    teamId === null ||
    channelId === null ||
    userId === null ||
    messageTs === null ||
    !MESSAGE_TS.test(messageTs) ||
    actionId === null ||
    value === null
  ) {
    return null;
  }
  return {
    click: { teamId, channelId, userId, messageTs, actionId, value },
    responseUrl: slackResponseUrl(body.response_url),
  };
}

/** Checks in a fixed order: workspace, channel, action, request id, user id, approver list. */
export function decideClick(click: ClickFields, config: ClickConfig): ClickDecision {
  if (click.teamId !== config.teamId) {
    return { kind: 'ignore', reason: 'OTHER_WORKSPACE' };
  }
  if (click.channelId !== config.channelId) {
    return { kind: 'ignore', reason: 'OTHER_CHANNEL' };
  }
  let decision: 'approve' | 'deny';
  if (click.actionId === APPROVE_ACTION) {
    decision = 'approve';
  } else if (click.actionId === DENY_ACTION) {
    decision = 'deny';
  } else {
    return { kind: 'ignore', reason: 'UNKNOWN_ACTION' };
  }
  if (!UUID.test(click.value)) {
    return { kind: 'ignore', reason: 'BAD_VALUE' };
  }
  if (!MEMBER_ID.test(click.userId)) {
    return { kind: 'ignore', reason: 'BAD_USER' };
  }
  if (!config.approverIds.includes(click.userId)) {
    return { kind: 'not_approver', requestId: click.value, userId: click.userId };
  }
  return { kind: 'decide', requestId: click.value, userId: click.userId, decision };
}

/** One log line. Only checked values: never the raw button value, never a URL or token. */
export function describeClickDecision(decision: ClickDecision): string {
  switch (decision.kind) {
    case 'ignore':
      return `click ignored: ${decision.reason}`;
    case 'not_approver':
      return `click refused: NOT_APPROVER, user ${decision.userId}, request ${decision.requestId}`;
    case 'decide':
      return `click: ${decision.decision} by ${decision.userId}, request ${decision.requestId}`;
  }
}