// Read-only live checks of the two Slack tokens (used by "npm run slack-keys:check").
// Nothing is posted to Slack. The token is only sent in the Authorization header to slack.com and is
// never part of a result or an error message.
//   bot token: auth.test -> workspace name and ID, bot user ID (not secrets)
//   app-level token: apps.connections.open -> Slack creates a one-time WebSocket URL that expires
//   unused. The URL holds a ticket, so it is never returned or printed.

export type SlackFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export type BotTokenCheck =
  | { ok: true; team: string; teamId: string; botUserId: string; botId: string }
  | { ok: false; error: string };
export type AppTokenCheck = { ok: true } | { ok: false; error: string };

const SLACK_API = 'https://slack.com/api/';
export const CHECK_TIMEOUT_MS = 10_000;
// Slack error codes look like invalid_auth or not_allowed_token_type.
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;
const SLACK_ID = /^[A-Z0-9]{2,32}$/;

export async function checkBotToken(
  token: string,
  fetchFn: SlackFetch = fetch,
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<BotTokenCheck> {
  const answer = await callSlack('auth.test', token, fetchFn, timeoutMs);
  if (!answer.ok) {
    return answer;
  }
  const { body } = answer;
  const team = typeof body.team === 'string' ? cleanText(body.team) : '';
  const teamId = body.team_id;
  const botUserId = body.user_id;
  const botId = body.bot_id;
  if (!isSlackId(teamId) || !isSlackId(botUserId) || !isSlackId(botId)) {
    return { ok: false, error: 'unexpected answer (team_id, user_id or bot_id missing: is this a bot token?)' };
  }
  return { ok: true, team, teamId, botUserId, botId };
}

export async function checkAppToken(
  token: string,
  fetchFn: SlackFetch = fetch,
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<AppTokenCheck> {
  const answer = await callSlack('apps.connections.open', token, fetchFn, timeoutMs);
  if (!answer.ok) {
    return answer;
  }
  if (typeof answer.body.url !== 'string' || !answer.body.url.startsWith('wss://')) {
    return { ok: false, error: 'unexpected answer (no WebSocket URL)' };
  }
  return { ok: true };
}

type CallResult = { ok: true; body: Record<string, unknown> } | { ok: false; error: string };

async function callSlack(method: string, token: string, fetchFn: SlackFetch, timeoutMs: number): Promise<CallResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: { status: number; json(): Promise<unknown> };
    try {
      response = await fetchFn(`${SLACK_API}${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: '',
        signal: controller.signal,
      });
    } catch {
      // The error text of a failed request is not printed: it is not needed and is not ours to trust.
      return {
        ok: false,
        error: controller.signal.aborted
          ? `no answer within ${timeoutMs / 1000} s`
          : 'network error (no connection to slack.com)',
      };
    }
    if (response.status !== 200) {
      return { ok: false, error: `HTTP ${response.status}` };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return {
        ok: false,
        error: controller.signal.aborted ? `no answer within ${timeoutMs / 1000} s` : 'answer is not JSON',
      };
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return { ok: false, error: 'answer is not a JSON object' };
    }
    const record = body as Record<string, unknown>;
    if (record.ok !== true) {
      const code = typeof record.error === 'string' && ERROR_CODE.test(record.error) ? record.error : 'unknown_error';
      return { ok: false, error: `Slack says ${code}` };
    }
    return { ok: true, body: record };
  } finally {
    clearTimeout(timer);
  }
}

function isSlackId(value: unknown): value is string {
  return typeof value === 'string' && SLACK_ID.test(value);
}

// The workspace name is shown in the terminal: no control characters, at most 100 characters.
function cleanText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100);
}