import { describe, expect, it } from 'vitest';
import { checkAppToken, checkBotToken, type SlackFetch } from '../src/slack/tokenCheck.js';

// Fake values used only in tests (not real tokens).
const BOT_TOKEN = 'xoxb-1234567890123-1234567890123-' + 'B'.repeat(24);
const APP_TOKEN = 'xapp-1-A0CRZTWH005-1234567890123-' + 'a'.repeat(64);
const WSS_URL = 'wss://wss-primary.slack.com/link/?ticket=secret-ticket-123&app_id=abc';

type Call = { url: string; init: Parameters<SlackFetch>[1] };

// A fake fetch that records the call and answers with the given status and JSON body.
function fakeFetch(status: number, body: unknown, calls: Call[] = []): SlackFetch {
  return async (url, init) => {
    calls.push({ url, init });
    return {
      status,
      json: async () => {
        if (body instanceof Error) {
          throw body;
        }
        return body;
      },
    };
  };
}

const AUTH_TEST_OK = {
  ok: true,
  url: 'https://lumio.slack.com/',
  team: 'Lumio',
  user: 'action_gateway',
  team_id: 'T0ABCDEF123',
  user_id: 'U0BOTUSER12',
  bot_id: 'B0ABCDEF123',
  is_enterprise_install: false,
};

describe('checkBotToken', () => {
  it('calls auth.test with the token only in the Authorization header', async () => {
    const calls: Call[] = [];
    const result = await checkBotToken(BOT_TOKEN, fakeFetch(200, AUTH_TEST_OK, calls));
    expect(result).toEqual({
      ok: true,
      team: 'Lumio',
      teamId: 'T0ABCDEF123',
      botUserId: 'U0BOTUSER12',
      botId: 'B0ABCDEF123',
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe('https://slack.com/api/auth.test');
    expect(call?.init.method).toBe('POST');
    expect(call?.init.headers).toEqual({
      Authorization: `Bearer ${BOT_TOKEN}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    });
    expect(call?.init.body).toBe('');
    expect(call?.url).not.toContain(BOT_TOKEN);
  });

  it('reports a Slack error code', async () => {
    expect(await checkBotToken(BOT_TOKEN, fakeFetch(200, { ok: false, error: 'invalid_auth' }))).toEqual({
      ok: false,
      error: 'Slack says invalid_auth',
    });
    expect(await checkBotToken(BOT_TOKEN, fakeFetch(200, { ok: false, error: 'token_revoked' }))).toEqual({
      ok: false,
      error: 'Slack says token_revoked',
    });
  });

  it.each([
    ['missing', { ok: false }],
    ['not a string', { ok: false, error: 42 }],
    ['with odd characters', { ok: false, error: `bad ${BOT_TOKEN}` }],
    ['too long', { ok: false, error: 'a'.repeat(65) }],
    ['with a space', { ok: false, error: 'invalid auth' }],
  ])('a strange error code (%s) is shown as unknown_error', async (_name, body) => {
    const error = 'Slack says unknown_error';
    expect(await checkBotToken(BOT_TOKEN, fakeFetch(200, body))).toEqual({ ok: false, error });
  });

  it('only ok: true (the boolean) counts as success', async () => {
    const body = { ...AUTH_TEST_OK, ok: 'true', error: 'invalid_auth' };
    const error = 'Slack says invalid_auth';
    expect(await checkBotToken(BOT_TOKEN, fakeFetch(200, body))).toEqual({ ok: false, error });
    expect((await checkBotToken(BOT_TOKEN, fakeFetch(200, { ...AUTH_TEST_OK, ok: 1 }))).ok).toBe(false);
  });

  it.each([
    ['team_id', { ...AUTH_TEST_OK, team_id: undefined }],
    ['user_id', { ...AUTH_TEST_OK, user_id: 'not an id' }],
    ['user_id (only part of it is an ID)', { ...AUTH_TEST_OK, user_id: 'U0BOT USER12' }],
    ['bot_id (a user token has none)', { ...AUTH_TEST_OK, bot_id: undefined }],
  ])('refuses an answer without a valid %s', async (_name, body) => {
    expect(await checkBotToken(BOT_TOKEN, fakeFetch(200, body))).toEqual({
      ok: false,
      error: 'unexpected answer (team_id, user_id or bot_id missing: is this a bot token?)',
    });
  });

  it('cleans the workspace name for the terminal', async () => {
    const body = { ...AUTH_TEST_OK, team: `Lu\u001b[31mmio\n${'x'.repeat(200)}` };
    const result = await checkBotToken(BOT_TOKEN, fakeFetch(200, body));
    expect(result.ok && result.team).toBe(`Lu[31mmio${'x'.repeat(91)}`);
  });

  it('a missing workspace name is shown as empty', async () => {
    const result = await checkBotToken(BOT_TOKEN, fakeFetch(200, { ...AUTH_TEST_OK, team: 7 }));
    expect(result.ok && result.team).toBe('');
  });

  it.each([
    [429, 'HTTP 429'],
    [500, 'HTTP 500'],
    [201, 'HTTP 201'],
  ])('reports HTTP %i', async (status, error) => {
    expect(await checkBotToken(BOT_TOKEN, fakeFetch(status, AUTH_TEST_OK))).toEqual({ ok: false, error });
  });

  it.each([
    ['not JSON', new SyntaxError('Unexpected token <'), 'answer is not JSON'],
    ['null', null, 'answer is not a JSON object'],
    ['an array', [AUTH_TEST_OK], 'answer is not a JSON object'],
    ['a string', 'ok', 'answer is not a JSON object'],
  ])('refuses an answer that is %s', async (_name, body, error) => {
    expect(await checkBotToken(BOT_TOKEN, fakeFetch(200, body))).toEqual({ ok: false, error });
  });

  it('a network error does not show its text', async () => {
    const failing: SlackFetch = async () => {
      throw new TypeError(`fetch failed for ${BOT_TOKEN}`);
    };
    expect(await checkBotToken(BOT_TOKEN, failing)).toEqual({
      ok: false,
      error: 'network error (no connection to slack.com)',
    });
  });

  it('gives up after the timeout', async () => {
    const hanging: SlackFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const started = Date.now();
    expect(await checkBotToken(BOT_TOKEN, hanging, 20)).toEqual({ ok: false, error: 'no answer within 0.02 s' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('a body that stops after the timeout is reported as the timeout', async () => {
    const slowBody: SlackFetch = async (_url, init) => ({
      status: 200,
      json: () =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    expect(await checkBotToken(BOT_TOKEN, slowBody, 20)).toEqual({ ok: false, error: 'no answer within 0.02 s' });
  });

  it('a fast answer is not cut off, and the timer is stopped', async () => {
    const calls: Call[] = [];
    expect((await checkBotToken(BOT_TOKEN, fakeFetch(200, AUTH_TEST_OK, calls), 20)).ok).toBe(true);
    // The timer is stopped once the answer is in: the signal is still not aborted after the timeout.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls[0]?.init.signal.aborted).toBe(false);
  });
});

describe('checkAppToken', () => {
  it('calls apps.connections.open and never returns the URL', async () => {
    const calls: Call[] = [];
    const result = await checkAppToken(APP_TOKEN, fakeFetch(200, { ok: true, url: WSS_URL }, calls));
    expect(result).toEqual({ ok: true });
    expect(JSON.stringify(result)).not.toContain('ticket');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://slack.com/api/apps.connections.open');
    expect(calls[0]?.init.headers.Authorization).toBe(`Bearer ${APP_TOKEN}`);
  });

  it.each([
    ['no URL', { ok: true }],
    ['an https URL', { ok: true, url: 'https://slack.com/' }],
    ['an unencrypted ws URL', { ok: true, url: 'ws://wss-primary.slack.com/link/' }],
    ['a URL that is not a string', { ok: true, url: 1 }],
  ])('refuses an answer with %s', async (_name, body) => {
    expect(await checkAppToken(APP_TOKEN, fakeFetch(200, body))).toEqual({
      ok: false,
      error: 'unexpected answer (no WebSocket URL)',
    });
  });

  it('reports a Slack error code', async () => {
    expect(await checkAppToken(APP_TOKEN, fakeFetch(200, { ok: false, error: 'not_allowed_token_type' }))).toEqual({
      ok: false,
      error: 'Slack says not_allowed_token_type',
    });
  });

  it('reports HTTP errors and network errors like the bot check', async () => {
    expect(await checkAppToken(APP_TOKEN, fakeFetch(503, {}))).toEqual({ ok: false, error: 'HTTP 503' });
    const failing: SlackFetch = async () => {
      throw new Error('ECONNRESET');
    };
    expect(await checkAppToken(APP_TOKEN, failing)).toEqual({
      ok: false,
      error: 'network error (no connection to slack.com)',
    });
  });
});