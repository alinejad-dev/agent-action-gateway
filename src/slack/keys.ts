// Rules for the Slack settings of the approval process (Slack app in Socket Mode). Pure functions
// (no .env, no network), unit-tested. Messages name the variable and the rule, never a token.
// Used by src/scripts/set-slack-keys.ts and the approval process (src/approvals/, npm run approvals).
// The MCP server never reads these values.

export type SlackToken = 'app' | 'bot';
export type SlackSettings = {
  appToken: string | null;
  botToken: string | null;
  channel: string | null;
  approverIds: string[];
};

export const TOKEN_VARS: Record<SlackToken, string> = { app: 'SLACK_APP_TOKEN', bot: 'SLACK_BOT_TOKEN' };
export const CHANNEL_VAR = 'SLACK_APPROVAL_CHANNEL';
export const APPROVERS_VAR = 'SLACK_APPROVER_IDS';
export const ALL_SLACK_VARS = [TOKEN_VARS.app, TOKEN_VARS.bot, CHANNEL_VAR, APPROVERS_VAR];
export const MAX_APPROVERS = 10;

// Slack documents the prefixes (app-level tokens xapp-, bot tokens xoxb-), not the rest of the
// format. So the prefix is enforced and the rest only has to be safe in a .env line.
const TOKEN_PREFIX: Record<SlackToken, string> = { app: 'xapp-', bot: 'xoxb-' };
const TOKEN_NAME: Record<SlackToken, string> = { app: 'app-level token', bot: 'bot token' };
const TOKEN_CHARS = /^[A-Za-z0-9-]{20,256}$/;
// Token rotation is off for this app, so a rotating token (xoxe.xapp-, xoxe.xoxb-) is never expected.
const ROTATING_PREFIX = 'xoxe.';
// IDs as Slack shows them ("Copy member ID", channel details). Migration 002 allows ^[A-Z0-9]{2,32}$
// in the approver and slack_channel columns; these rules are stricter and fit inside it.
const CHANNEL_ID = /^C[A-Z0-9]{8,31}$/;
const MEMBER_ID = /^[UW][A-Z0-9]{8,31}$/;

export function describeTokenProblem(kind: SlackToken, value: string): string | null {
  const other: SlackToken = kind === 'app' ? 'bot' : 'app';
  if (value.length === 0) {
    return 'nothing was entered';
  }
  if (value.startsWith(ROTATING_PREFIX)) {
    return `this is a rotating token (starts with ${ROTATING_PREFIX}); token rotation is off for this app`;
  }
  if (value.startsWith(TOKEN_PREFIX[other])) {
    return `this is the ${TOKEN_NAME[other]} (starts with ${TOKEN_PREFIX[other]}), not the ${TOKEN_NAME[kind]}`;
  }
  if (!value.startsWith(TOKEN_PREFIX[kind])) {
    const expected = `${kind === 'app' ? 'an' : 'a'} ${TOKEN_NAME[kind]} that starts with ${TOKEN_PREFIX[kind]}`;
    return `expected ${expected} (got ${value.length} characters)`;
  }
  if (!TOKEN_CHARS.test(value)) {
    return `expected 20 to 256 characters A-Z, a-z, 0-9 or "-" (got ${value.length} characters)`;
  }
  return null;
}

export function describeChannelProblem(value: string): string | null {
  if (value.length === 0) {
    return 'nothing was entered';
  }
  if (value.startsWith('#')) {
    return 'expected the channel ID (e.g. C0123456789), not the channel name';
  }
  if (!CHANNEL_ID.test(value)) {
    return `expected a channel ID: C and then 8 to 31 characters A-Z or 0-9 (got ${value.length} characters)`;
  }
  return null;
}

// "U1, U2,,U1" -> ["U1", "U2"]: split at commas, trim, drop empty items and repeats (order kept).
export function normalizeApproverIds(value: string): string[] {
  const ids = value
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');
  return [...new Set(ids)];
}

// The list as it is written to .env: comma-separated, no spaces.
export function formatApproverIds(ids: string[]): string {
  return ids.join(',');
}

// For a list from normalizeApproverIds. Names the item by its position, never its text (a token
// pasted into the wrong prompt must not be printed).
export function describeApproverIdsProblem(ids: string[]): string | null {
  if (ids.length === 0) {
    return 'nothing was entered';
  }
  if (ids.length > MAX_APPROVERS) {
    return `at most ${MAX_APPROVERS} member IDs (got ${ids.length})`;
  }
  for (const [index, id] of ids.entries()) {
    if (!MEMBER_ID.test(id)) {
      const rule = 'expected a member ID: U or W and then 8 to 31 characters A-Z or 0-9';
      return `item ${index + 1}: ${rule} (got ${id.length} characters)`;
    }
  }
  return null;
}

export type SlackSettingsResult = { ok: true; settings: SlackSettings } | { ok: false; problems: string[] };

// The Slack settings from the environment. Every value is optional on its own (the setup is done
// step by step); a value that is set must be valid. missingForApprovals says what is still missing.
export function resolveSlackSettings(env: Record<string, string | undefined>): SlackSettingsResult {
  const problems: string[] = [];
  const token = (kind: SlackToken): string | null => {
    const value = env[TOKEN_VARS[kind]] ?? '';
    if (value === '') {
      return null;
    }
    const problem = describeTokenProblem(kind, value);
    if (problem !== null) {
      problems.push(`${TOKEN_VARS[kind]}: ${problem}`);
      return null;
    }
    return value;
  };
  const appToken = token('app');
  const botToken = token('bot');

  const channelValue = env[CHANNEL_VAR] ?? '';
  let channel: string | null = null;
  if (channelValue !== '') {
    const problem = describeChannelProblem(channelValue);
    if (problem === null) {
      channel = channelValue;
    } else {
      problems.push(`${CHANNEL_VAR}: ${problem}`);
    }
  }

  const approversValue = env[APPROVERS_VAR] ?? '';
  let approverIds: string[] = [];
  if (approversValue !== '') {
    const ids = normalizeApproverIds(approversValue);
    const problem = describeApproverIdsProblem(ids);
    if (problem === null) {
      approverIds = ids;
    } else {
      problems.push(`${APPROVERS_VAR}: ${problem}`);
    }
  }

  if (problems.length > 0) {
    return { ok: false, problems };
  }
  return { ok: true, settings: { appToken, botToken, channel, approverIds } };
}

// The variables the approval process will need that are not set yet (empty list = complete).
export function missingForApprovals(settings: SlackSettings): string[] {
  const missing: string[] = [];
  if (settings.appToken === null) {
    missing.push(TOKEN_VARS.app);
  }
  if (settings.botToken === null) {
    missing.push(TOKEN_VARS.bot);
  }
  if (settings.channel === null) {
    missing.push(CHANNEL_VAR);
  }
  if (settings.approverIds.length === 0) {
    missing.push(APPROVERS_VAR);
  }
  return missing;
}