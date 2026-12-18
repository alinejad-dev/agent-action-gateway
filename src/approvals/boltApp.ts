// The only file that loads Bolt (design B1, B2, B8, B11, B14). Socket Mode: no public URL, the process opens the
// connection to Slack. It does three things and nothing else:
//   1. every button click is acknowledged FIRST, before any database or store work (S4: an unacknowledged click
//      is never delivered again and Slack shows a warning sign), then handed to process.ts in the background;
//   2. SlackApi for process.ts: chat.postMessage / chat.update with the bot token, the private answer through the
//      click's response_url;
//   3. stop(): no new clicks, then wait for the clicks that are still running (B14).
// Logging: only the masking logger of slackLog.ts (never debug), and our own lines with IDs and codes only.
// Retries: none inside the Slack client (a retried chat.postMessage could post a second message); the rounds of
// process.ts try again by themselves. A rate limit is an error code ("rate_limited"), never a silent wait.
// Named import: Bolt is CommonJS, and its default export is the App class itself (not the module).
import { App, type Logger } from '@slack/bolt';
import type { SlackMessage } from './message.js';
import type { PostResult, SlackApi, SlackResult } from './process.js';

export const SLACK_API_URL = 'https://slack.com/api/';
export const SLACK_TIMEOUT_MS = 10_000;
/** How long stop() waits for clicks that are still running before it gives up on them. */
export const STOP_WAIT_MS = 30_000;

// Slack error codes look like channel_not_found or rate_limited; anything else is not printed.
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;

type Fetch = (url: string, init: RequestInit) => Promise<{ status: number }>;

/** A Slack API error -> its error code only (never a message, a URL or a token). */
export function slackErrorCode(error: unknown): string {
  const data = (error as { data?: { error?: unknown } } | null)?.data;
  if (typeof data?.error === 'string' && ERROR_CODE.test(data.error)) {
    return data.error;
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'slack_webapi_rate_limited_error') {
    return 'rate_limited';
  }
  if (typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code)) {
    return code;
  }
  return 'unknown_error';
}

/** The parts of Bolt's WebClient used here. */
export type ChatClient = Readonly<{
  chat: Readonly<{
    postMessage: (args: { channel: string; text: string; blocks: unknown[] }) => Promise<{ ts?: string }>;
    update: (args: { channel: string; ts: string; text: string; blocks: unknown[] }) => Promise<unknown>;
  }>;
}>;

/** SlackApi on Bolt's client (bot token) and fetch (response_url). Never throws. */
export function createSlackApi(client: ChatClient, fetchFn: Fetch = fetch, timeoutMs = SLACK_TIMEOUT_MS): SlackApi {
  return {
    postMessage: async (channel: string, message: SlackMessage): Promise<PostResult> => {
      try {
        const answer = await client.chat.postMessage({ channel, text: message.text, blocks: message.blocks });
        if (typeof answer.ts !== 'string' || !/^[0-9]{1,12}\.[0-9]{1,8}$/.test(answer.ts)) {
          return { ok: false, error: 'no_message_ts' };
        }
        return { ok: true, ts: answer.ts };
      } catch (error) {
        return { ok: false, error: slackErrorCode(error) };
      }
    },
    updateMessage: async (channel: string, ts: string, message: SlackMessage): Promise<SlackResult> => {
      try {
        await client.chat.update({ channel, ts, text: message.text, blocks: message.blocks });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: slackErrorCode(error) };
      }
    },
    respond: async (responseUrl: string, text: string): Promise<SlackResult> => {
      try {
        const answer = await fetchFn(responseUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // Only for the clicker; the approval message itself stays as it is.
          body: JSON.stringify({ response_type: 'ephemeral', replace_original: false, text }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        return answer.status === 200 ? { ok: true } : { ok: false, error: `http_${answer.status}` };
      } catch (error) {
        const timedOut = error instanceof Error && error.name === 'TimeoutError';
        return { ok: false, error: timedOut ? 'timeout' : 'network_error' };
      }
    },
  };
}

/**
 * The Web API client options. The address is always set: left out, Bolt would take it from the environment
 * variable SLACK_API_URL (and config.ts loads the whole .env), so a stray line could send the bot token elsewhere.
 */
export function boltClientOptions(slackApiUrl: string = SLACK_API_URL) {
  return {
    slackApiUrl,
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    timeout: SLACK_TIMEOUT_MS,
  };
}

export type BoltOptions = Readonly<{
  appToken: string;
  botToken: string;
  logger: Logger; // createSlackLogger()
  onClick: (payload: unknown) => Promise<void>; // handleClick(deps, payload); never throws
  log: (line: string) => void;
  slackApiUrl?: string; // tests only: a local fake Slack
  fetchFn?: Fetch; // tests only: where response_url answers go
}>;

export type BoltApproval = Readonly<{
  slack: SlackApi;
  /** Connects to Slack (Socket Mode). Rejects if Slack refuses the tokens. */
  start: () => Promise<void>;
  /** No new clicks; waits up to waitMs for running ones. Returns how many were still running then. */
  stop: (waitMs?: number) => Promise<number>;
  /** Clicks that are being handled right now. */
  running: () => number;
}>;

export function createBoltApproval(options: BoltOptions): BoltApproval {
  const clientOptions = boltClientOptions(options.slackApiUrl);
  const app = new App({
    token: options.botToken,
    appToken: options.appToken,
    socketMode: true,
    logger: options.logger,
    clientOptions,
    // The Socket Mode client (apps.connections.open) reads its options from here. Bolt 5.2.1 copies clientOptions
    // here by itself; set anyway, so a later Bolt version cannot quietly drop the address and the no-retry rule.
    installerOptions: { clientOptions },
  });

  const inFlight = new Set<Promise<void>>();
  let stopping = false;

  // Every block_actions payload (our two buttons and anything else): acknowledge first, decide later.
  app.action(/.*/, async ({ ack, body }) => {
    try {
      await ack();
    } catch (error) {
      const name = error instanceof Error ? error.name : 'unknown';
      options.log(`acknowledging a click failed (${name}); handling it anyway`);
    }
    if (stopping) {
      options.log('click received while stopping: acknowledged, not handled (the buttons stay; click again later)');
      return;
    }
    const work = options.onClick(body).finally(() => inFlight.delete(work));
    inFlight.add(work);
  });

  app.error(async (error) => {
    options.log(`Slack app error: ${error instanceof Error ? error.name : 'unknown'}`);
  });

  return {
    slack: createSlackApi(app.client as unknown as ChatClient, options.fetchFn),
    start: async () => {
      await app.start();
    },
    stop: async (waitMs = STOP_WAIT_MS) => {
      stopping = true;
      try {
        await app.stop();
      } catch (error) {
        options.log(`closing the Slack connection failed (${error instanceof Error ? error.name : 'unknown'})`);
      }
      if (inFlight.size > 0) {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
        });
        await Promise.race([Promise.allSettled([...inFlight]), timeout]);
        clearTimeout(timer);
      }
      return inFlight.size;
    },
    running: () => inFlight.size,
  };
}