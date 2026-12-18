import { afterEach, describe, expect, it } from 'vitest';
import {
  boltClientOptions,
  createBoltApproval,
  createSlackApi,
  SLACK_API_URL,
  slackErrorCode,
  type ChatClient,
} from '../src/approvals/boltApp.js';
import type { SlackMessage } from '../src/approvals/message.js';
import { createSlackLogger } from '../src/approvals/slackLog.js';
import {
  FAKE_APP_TOKEN,
  FAKE_BOT_TOKEN,
  FAKE_TEAM,
  startFakeSlack,
  type FakeSlack,
} from './fakeSlack.js';

// Bolt against a local fake Slack (HTTP API + Socket Mode WebSocket, test/fakeSlack.ts). No database.

const MESSAGE = {
  text: 'Refund needs approval: order 22, 89.00 USD',
  blocks: [{ type: 'divider' }],
} as unknown as SlackMessage;
const VERIFY = 'VerificationTokenNotKept1';

function clickPayload(actionId = 'approve_refund') {
  return {
    type: 'block_actions',
    token: VERIFY,
    team: { id: FAKE_TEAM },
    channel: { id: 'C0FAKE00001' },
    user: { id: 'U0FAKEUSER1' },
    container: { message_ts: '1797500000.000001' },
    actions: [{ action_id: actionId, value: 'f6393d45-808f-45f8-96b6-be02b28e3689' }],
    response_url: 'https://hooks.slack.com/actions/T0FAKE00001/1/secret-part',
  };
}

describe('slackErrorCode', () => {
  it.each([
    [{ data: { error: 'channel_not_found' } }, 'channel_not_found'],
    [{ code: 'slack_webapi_rate_limited_error' }, 'rate_limited'],
    [{ code: 'slack_webapi_request_error' }, 'slack_webapi_request_error'],
    [{ data: { error: 'Has Spaces' }, code: 'x y' }, 'unknown_error'],
    [{ data: { error: `token ${FAKE_BOT_TOKEN}` } }, 'unknown_error'],
    [new Error('boom'), 'unknown_error'],
    [null, 'unknown_error'],
  ])('%o -> %s', (error, code) => {
    expect(slackErrorCode(error)).toBe(code);
  });
});

describe('boltClientOptions', () => {
  it('always names the Slack address (never taken from SLACK_API_URL), no retries, rate limits as errors', () => {
    const before = process.env.SLACK_API_URL;
    process.env.SLACK_API_URL = 'http://attacker.example/api/';
    try {
      expect(boltClientOptions()).toEqual({
        slackApiUrl: 'https://slack.com/api/',
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
        timeout: 10_000,
      });
    } finally {
      if (before === undefined) delete process.env.SLACK_API_URL;
      else process.env.SLACK_API_URL = before;
    }
    expect(SLACK_API_URL).toBe('https://slack.com/api/');
    expect(boltClientOptions('http://127.0.0.1:1/api/').slackApiUrl).toBe('http://127.0.0.1:1/api/');
  });
});

describe('createSlackApi (no network)', () => {
  function client(post: () => Promise<{ ts?: string }>, update: () => Promise<unknown> = async () => ({})) {
    const seen: unknown[] = [];
    const chat: ChatClient = {
      chat: {
        postMessage: async (args) => {
          seen.push(args);
          return post();
        },
        update: async (args) => {
          seen.push(args);
          return update();
        },
      },
    };
    return { chat, seen };
  }

  it('postMessage: text + blocks to the channel; the ts on success', async () => {
    const c = client(async () => ({ ts: '1797500000.000001' }));
    const api = createSlackApi(c.chat);
    expect(await api.postMessage('C0FAKE00001', MESSAGE)).toEqual({ ok: true, ts: '1797500000.000001' });
    expect(c.seen).toEqual([{ channel: 'C0FAKE00001', text: MESSAGE.text, blocks: MESSAGE.blocks }]);
  });

  it('postMessage: an error or an answer without a valid ts is a result, never a throw', async () => {
    const failing = createSlackApi(client(async () => Promise.reject({ data: { error: 'not_in_channel' } })).chat);
    expect(await failing.postMessage('C0FAKE00001', MESSAGE)).toEqual({ ok: false, error: 'not_in_channel' });
    const noTs = createSlackApi(client(async () => ({})).chat);
    expect(await noTs.postMessage('C0FAKE00001', MESSAGE)).toEqual({ ok: false, error: 'no_message_ts' });
    const badTs = createSlackApi(client(async () => ({ ts: 'abc' })).chat);
    expect(await badTs.postMessage('C0FAKE00001', MESSAGE)).toEqual({ ok: false, error: 'no_message_ts' });
  });

  it('updateMessage: channel, ts, text and blocks; errors as codes', async () => {
    const c = client(async () => ({}));
    expect(await createSlackApi(c.chat).updateMessage('C0FAKE00001', '1.2', MESSAGE)).toEqual({ ok: true });
    expect(c.seen).toEqual([{ channel: 'C0FAKE00001', ts: '1.2', text: MESSAGE.text, blocks: MESSAGE.blocks }]);
    const failing = client(async () => ({}), async () => Promise.reject({ data: { error: 'message_not_found' } }));
    expect(await createSlackApi(failing.chat).updateMessage('C0FAKE00001', '1.2', MESSAGE)).toEqual({
      ok: false,
      error: 'message_not_found',
    });
  });

  it('respond: an ephemeral JSON post to the response_url that keeps the message', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const api = createSlackApi(client(async () => ({})).chat, async (url, init) => {
      seen.push({ url, init });
      return { status: 200 };
    });
    expect(await api.respond('https://hooks.slack.com/actions/x', 'Nothing changed.')).toEqual({ ok: true });
    expect(seen[0]?.url).toBe('https://hooks.slack.com/actions/x');
    expect(seen[0]?.init.method).toBe('POST');
    expect(seen[0]?.init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual({
      response_type: 'ephemeral',
      replace_original: false,
      text: 'Nothing changed.',
    });
    expect(seen[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('respond: another status, a network error or a timeout become codes', async () => {
    const chat = client(async () => ({})).chat;
    expect(await createSlackApi(chat, async () => ({ status: 404 })).respond('u', 't')).toEqual({
      ok: false,
      error: 'http_404',
    });
    const offline = createSlackApi(chat, async () => Promise.reject(new TypeError('fetch failed')));
    expect(await offline.respond('u', 't')).toEqual({ ok: false, error: 'network_error' });
    const slow = createSlackApi(
      chat,
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
      20,
    );
    expect(await slow.respond('u', 't')).toEqual({ ok: false, error: 'timeout' });
  });
});

describe('createBoltApproval against a fake Slack', () => {
  let fake: FakeSlack;
  let stopApp: (() => Promise<unknown>) | null = null;

  afterEach(async () => {
    await stopApp?.();
    stopApp = null;
    await fake?.close();
  });

  async function startApp(onClick: (payload: unknown) => Promise<void>) {
    fake = await startFakeSlack();
    const lines: string[] = [];
    const logs: string[] = [];
    const bolt = createBoltApproval({
      appToken: FAKE_APP_TOKEN,
      botToken: FAKE_BOT_TOKEN,
      logger: createSlackLogger((level, line) => lines.push(`${level} ${line}`)),
      onClick,
      log: (line) => logs.push(line),
      slackApiUrl: fake.apiUrl,
    });
    stopApp = () => bolt.stop(100);
    await bolt.start();
    await fake.connected();
    return { bolt, lines, logs };
  }

  it('connects with the app token (Socket Mode) and uses the bot token for the Web API', async () => {
    const { bolt } = await startApp(async () => undefined);
    expect(fake.calls.find((call) => call.method === 'apps.connections.open')?.token).toBe(FAKE_APP_TOKEN);
    await bolt.slack.postMessage('C0FAKE00001', MESSAGE);
    const post = fake.calls.find((call) => call.method === 'chat.postMessage');
    expect(post?.token).toBe(FAKE_BOT_TOKEN);
    expect(post?.body).toMatchObject({ channel: 'C0FAKE00001', text: MESSAGE.text, blocks: MESSAGE.blocks });
  });

  it('acknowledges a click at once, BEFORE its slow work has finished, and hands over the payload', async () => {
    let finished = 0;
    const received: unknown[] = [];
    const { bolt } = await startApp(async (payload) => {
      received.push(payload);
      await new Promise((resolve) => setTimeout(resolve, 400));
      finished = performance.now();
    });
    const sent = fake.sendInteractive(clickPayload());
    const ack = await fake.waitForAck(sent.envelopeId);
    expect(ack).not.toBeNull();
    expect((ack?.at ?? Infinity) - sent.at).toBeLessThan(250);
    expect(finished).toBe(0); // the work is still running
    expect(bolt.running()).toBe(1);
    await fake.waitFor(() => finished > 0, 2000);
    expect(finished).toBeGreaterThan(ack?.at ?? 0);
    expect(received).toEqual([clickPayload()]);
    expect(bolt.running()).toBe(0);
  });

  it('any other action is acknowledged too (no warning sign in Slack); process.ts ignores it', async () => {
    const received: unknown[] = [];
    await startApp(async (payload) => {
      received.push(payload);
    });
    const sent = fake.sendInteractive(clickPayload('some_other_button'));
    expect(await fake.waitForAck(sent.envelopeId)).not.toBeNull();
    await fake.waitFor(() => received.length === 1);
    expect(received).toHaveLength(1);
  });

  it('two clicks are two envelopes, each acknowledged and handled', async () => {
    const received: unknown[] = [];
    await startApp(async (payload) => {
      received.push(payload);
    });
    const a = fake.sendInteractive(clickPayload());
    const b = fake.sendInteractive(clickPayload('deny_refund'));
    expect(await fake.waitForAck(a.envelopeId)).not.toBeNull();
    expect(await fake.waitForAck(b.envelopeId)).not.toBeNull();
    await fake.waitFor(() => received.length === 2);
    expect(received).toHaveLength(2);
  });

  it('stop: closes the connection, then waits for a click that is still running', async () => {
    let release: () => void = () => undefined;
    let done = false;
    const { bolt } = await startApp(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      done = true;
    });
    const sent = fake.sendInteractive(clickPayload());
    await fake.waitForAck(sent.envelopeId);
    await fake.waitFor(() => bolt.running() === 1);
    const stopping = bolt.stop(5000);
    await fake.waitFor(() => fake.openSockets() === 0, 2000);
    expect(fake.openSockets()).toBe(0);
    expect(done).toBe(false);
    const released = performance.now();
    release();
    expect(await stopping).toBe(0);
    expect(done).toBe(true);
    // It returns as soon as the click is done, not after the whole wait.
    expect(performance.now() - released).toBeLessThan(1000);
    stopApp = null;
  });

  it('stop gives up after its wait and reports the clicks still running', async () => {
    const { bolt } = await startApp(() => new Promise<void>(() => undefined));
    const sent = fake.sendInteractive(clickPayload());
    await fake.waitForAck(sent.envelopeId);
    await fake.waitFor(() => bolt.running() === 1);
    const started = performance.now();
    expect(await bolt.stop(50)).toBe(1);
    expect(performance.now() - started).toBeLessThan(1000);
    stopApp = null;
  });

  it('a Slack error is one call and one code: no retry (a retried post could post twice)', async () => {
    const { bolt } = await startApp(async () => undefined);
    fake.answerNext('chat.postMessage', { ok: false, error: 'channel_not_found' });
    expect(await bolt.slack.postMessage('C0FAKE00001', MESSAGE)).toEqual({ ok: false, error: 'channel_not_found' });
    fake.answerNext('chat.postMessage', { ok: false, error: 'ratelimited' });
    expect(await bolt.slack.postMessage('C0FAKE00001', MESSAGE)).toEqual({ ok: false, error: 'ratelimited' });
    expect(fake.calls.filter((call) => call.method === 'chat.postMessage')).toHaveLength(2);
    fake.answerNext('chat.update', { ok: false, error: 'message_not_found' });
    expect(await bolt.slack.updateMessage('C0FAKE00001', '1797500000.000001', MESSAGE)).toEqual({
      ok: false,
      error: 'message_not_found',
    });
  });

  it('an HTTP error is not retried, and a rate limit is an error at once (no silent wait)', async () => {
    const { bolt } = await startApp(async () => undefined);
    fake.answerNext('chat.update', { ok: false }, { status: 500 });
    const failed = await bolt.slack.updateMessage('C0FAKE00001', '1797500000.000001', MESSAGE);
    expect(failed.ok).toBe(false);
    expect(fake.calls.filter((call) => call.method === 'chat.update')).toHaveLength(1);
    const limited = { status: 429, headers: { 'Retry-After': '1' } };
    fake.answerNext('chat.postMessage', { ok: false, error: 'ratelimited' }, limited);
    const started = performance.now();
    expect(await bolt.slack.postMessage('C0FAKE00001', MESSAGE)).toEqual({ ok: false, error: 'rate_limited' });
    expect(performance.now() - started).toBeLessThan(900);
    expect(fake.calls.filter((call) => call.method === 'chat.postMessage')).toHaveLength(1);
  });

  it('nothing secret reaches the logs: no token, no WebSocket ticket, no payload, no response_url', async () => {
    const { lines, logs } = await startApp(async () => undefined);
    const sent = fake.sendInteractive(clickPayload());
    await fake.waitForAck(sent.envelopeId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const all = [...lines, ...logs].join('\n');
    for (const secret of [FAKE_APP_TOKEN, FAKE_BOT_TOKEN, 'fake-ticket', VERIFY, 'secret-part', 'hooks.slack.com']) {
      expect(all).not.toContain(secret);
    }
    expect(lines.every((line) => !line.startsWith('debug'))).toBe(true);
  });
});