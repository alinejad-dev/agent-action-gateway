import { describe, expect, it } from 'vitest';
import {
  APPROVER_POOL_MAX,
  APPROVER_ROLE,
  approverPoolOptions,
  checkLive,
  checkLocal,
  hasStoreWriteKey,
  type LiveFacts,
} from '../src/approvals/startChecks.js';
import type { StoreConnection } from '../src/store/factory.js';

// Fake values used only in tests (not real tokens, keys or passwords).
const APP_TOKEN = 'xapp-1-A0CRZTWH005-1234567890123-' + 'a'.repeat(64);
const BOT_TOKEN = 'xoxb-1234567890123-1234567890123-' + 'B'.repeat(24);
const CHANNEL = 'C0CSZHM2K1N';
const ALI = 'U0BB2S2Q456';
const BOT_USER = 'U0CS3DBR6J2';
const APPROVER_PASSWORD = 'approver-secret-password-123456';
const APP_PASSWORD = 'app-secret-password-654321';
const CA = '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n';
const DB_OPTIONS = { readTextFile: () => CA };

const KEYS = { key: 'ck_' + '1'.repeat(40), secret: 'cs_' + '2'.repeat(40) };
const WOO_WRITE: StoreConnection = {
  platform: 'woocommerce',
  baseUrl: 'https://shop.example',
  readKeys: KEYS,
  writeKeys: { key: 'ck_' + '3'.repeat(40), secret: 'cs_' + '4'.repeat(40) },
};
const WOO_READ_ONLY: StoreConnection = { ...WOO_WRITE, writeKeys: null };
const CLIENT = { clientId: 'a'.repeat(32), clientSecret: 'shpss_' + 'b'.repeat(32) };
const SHOPIFY_WRITE: StoreConnection = {
  platform: 'shopify',
  credentials: { shop: 'lumio-demo', read: CLIENT, write: CLIENT },
};
const SHOPIFY_READ_ONLY: StoreConnection = {
  platform: 'shopify',
  credentials: { shop: 'lumio-demo', read: CLIENT, write: null },
};

const ENV: Record<string, string> = {
  SLACK_APP_TOKEN: APP_TOKEN,
  SLACK_BOT_TOKEN: BOT_TOKEN,
  SLACK_APPROVAL_CHANNEL: CHANNEL,
  SLACK_APPROVER_IDS: ALI,
  DB_HOST: 'aws-1-eu-central-1.pooler.supabase.com',
  DB_PORT: '5432',
  DB_NAME: 'postgres',
  DB_USER: 'gateway_app.mevrbnvifehjbztggfhn',
  DB_PASSWORD: APP_PASSWORD,
  DB_CA_CERT: 'certs/prod-ca-2021.crt',
  DB_APPROVER_USER: 'gateway_approver.mevrbnvifehjbztggfhn',
  DB_APPROVER_PASSWORD: APPROVER_PASSWORD,
};

function without(...names: string[]): Record<string, string> {
  const env = { ...ENV };
  for (const name of names) delete env[name];
  return env;
}

function problemsOf(result: ReturnType<typeof checkLocal>): string[] {
  if (result.ok) throw new Error('expected problems');
  return result.problems;
}

describe('hasStoreWriteKey', () => {
  it.each([
    [WOO_WRITE, true],
    [WOO_READ_ONLY, false],
    [SHOPIFY_WRITE, true],
    [SHOPIFY_READ_ONLY, false],
  ])('%#', (connection, expected) => {
    expect(hasStoreWriteKey(connection)).toBe(expected);
  });
});

describe('approverPoolOptions', () => {
  it('the shared options (TLS verify-full, timeouts) with at most 4 connections', () => {
    const db = { host: 'h', port: 5432, database: 'postgres', user: 'gateway_approver', password: 'p', ca: CA };
    const options = approverPoolOptions(db);
    expect(APPROVER_POOL_MAX).toBe(4);
    expect(options.max).toBe(4);
    expect(options.user).toBe('gateway_approver');
    expect(options.ssl).toEqual({ ca: CA });
    expect(options.statement_timeout).toBe(10_000);
    expect(options.connectionTimeoutMillis).toBe(10_000);
  });
});

describe('checkLocal', () => {
  it('complete: Slack settings + the APPROVAL role\'s login (the app\'s DB_USER / DB_PASSWORD are ignored)', () => {
    const result = checkLocal(ENV, WOO_WRITE, DB_OPTIONS);
    if (!result.ok) throw new Error(result.problems.join('; '));
    const { settings } = result;
    expect(settings.appToken).toBe(APP_TOKEN);
    expect(settings.botToken).toBe(BOT_TOKEN);
    expect(settings.channel).toBe(CHANNEL);
    expect(settings.approverIds).toEqual([ALI]);
    expect(Object.isFrozen(settings.approverIds)).toBe(true);
    expect(settings.db).toEqual({
      host: 'aws-1-eu-central-1.pooler.supabase.com',
      port: 5432,
      database: 'postgres',
      user: 'gateway_approver.mevrbnvifehjbztggfhn',
      password: APPROVER_PASSWORD,
      ca: CA,
    });
    expect(Object.isFrozen(settings)).toBe(true);
  });

  it('the plain role name works too (a local database)', () => {
    const result = checkLocal({ ...ENV, DB_APPROVER_USER: 'gateway_approver' }, SHOPIFY_WRITE, DB_OPTIONS);
    expect(result.ok && result.settings.db.user).toBe('gateway_approver');
  });

  it('Slack settings not complete: names what is missing', () => {
    expect(problemsOf(checkLocal(without('SLACK_APP_TOKEN', 'SLACK_APPROVER_IDS'), WOO_WRITE, DB_OPTIONS))).toEqual([
      'not set yet: SLACK_APP_TOKEN, SLACK_APPROVER_IDS (see "npm run slack-keys:status")',
    ]);
    expect(problemsOf(checkLocal(without('SLACK_BOT_TOKEN'), WOO_WRITE, DB_OPTIONS))).toEqual([
      'not set yet: SLACK_BOT_TOKEN (see "npm run slack-keys:status")',
    ]);
    expect(problemsOf(checkLocal(without('SLACK_APPROVAL_CHANNEL'), WOO_WRITE, DB_OPTIONS))).toEqual([
      'not set yet: SLACK_APPROVAL_CHANNEL (see "npm run slack-keys:status")',
    ]);
    // No approver at all: nobody could ever decide.
    expect(problemsOf(checkLocal(without('SLACK_APPROVER_IDS'), WOO_WRITE, DB_OPTIONS))).toEqual([
      'not set yet: SLACK_APPROVER_IDS (see "npm run slack-keys:status")',
    ]);
  });

  it('an invalid Slack value: the rule from src/slack/keys.ts', () => {
    const problems = problemsOf(checkLocal({ ...ENV, SLACK_APPROVAL_CHANNEL: 'general' }, WOO_WRITE, DB_OPTIONS));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^SLACK_APPROVAL_CHANNEL: /);
  });

  it.each([['DB_APPROVER_USER'], ['DB_APPROVER_PASSWORD']])('%s missing or empty', (name) => {
    const expected = [
      'DB_APPROVER_USER / DB_APPROVER_PASSWORD: not set yet (run "npm run app-password:rotate-approver")',
    ];
    expect(problemsOf(checkLocal(without(name), WOO_WRITE, DB_OPTIONS))).toEqual(expected);
    expect(problemsOf(checkLocal({ ...ENV, [name]: '' }, WOO_WRITE, DB_OPTIONS))).toEqual(expected);
  });

  it.each([
    ['gateway_app'],
    ['gateway_app.mevrbnvifehjbztggfhn'],
    ['postgres'],
    ['gateway_approver.'],
    ['GATEWAY_APPROVER'],
  ])(
    'DB_APPROVER_USER=%s is refused (never another role\'s login)',
    (user) => {
      expect(problemsOf(checkLocal({ ...ENV, DB_APPROVER_USER: user }, WOO_WRITE, DB_OPTIONS))).toEqual([
        'DB_APPROVER_USER: must be gateway_approver (gateway_approver.<project ref> for the Supabase pooler)',
      ]);
    },
  );

  it('a broken shared database setting (host, port, CA) is reported as such', () => {
    expect(problemsOf(checkLocal({ ...ENV, DB_PORT: 'x' }, WOO_WRITE, DB_OPTIONS))).toHaveLength(1);
    expect(problemsOf(checkLocal({ ...ENV, DB_PORT: 'x' }, WOO_WRITE, DB_OPTIONS))[0]).toMatch(/^DB_PORT: /);
    expect(problemsOf(checkLocal(ENV, WOO_WRITE, { readTextFile: () => 'not a certificate' }))).toEqual([
      'DB_CA_CERT: file not found, not readable, or not a PEM certificate',
    ]);
    // The approval login alone, without the shared settings: the host is missing.
    const lone = { DB_APPROVER_USER: 'gateway_approver', DB_APPROVER_PASSWORD: APPROVER_PASSWORD };
    const noDb = without(...Object.keys(ENV).filter((name) => name.startsWith('DB_')));
    const problems = problemsOf(checkLocal({ ...noDb, ...lone }, WOO_WRITE, DB_OPTIONS));
    expect(problems.some((problem) => problem.startsWith('DB_HOST: '))).toBe(true);
  });

  it('no store write key: the matching command per platform', () => {
    expect(problemsOf(checkLocal(ENV, WOO_READ_ONLY, DB_OPTIONS))).toEqual([
      'no store write key: the refund is sent after a person approves it (run "npm run woo-write-key:set")',
    ]);
    expect(problemsOf(checkLocal(ENV, SHOPIFY_READ_ONLY, DB_OPTIONS))).toEqual([
      'no store write key: the refund is sent after a person approves it (run "npm run shopify-keys:set-write")',
    ]);
  });

  it('every problem at once, and never a secret in the text', () => {
    const env = { ...without('SLACK_BOT_TOKEN', 'DB_APPROVER_PASSWORD') };
    const problems = problemsOf(checkLocal(env, WOO_READ_ONLY, DB_OPTIONS));
    expect(problems).toHaveLength(3);
    const text = problems.join('\n');
    for (const secret of [APP_TOKEN, BOT_TOKEN, APP_PASSWORD, APPROVER_PASSWORD, KEYS.secret]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('checkLive', () => {
  const BOT = { ok: true, team: 'Lumio', teamId: 'T0B9T3UEM0F', botUserId: BOT_USER, botId: 'B0CSZPAE6GG' } as const;
  const FACTS: LiveFacts = { currentUser: APPROVER_ROLE, bot: BOT, approverIds: [ALI] };

  it('all good: the workspace from auth.test', () => {
    expect(checkLive(FACTS)).toEqual({
      ok: true,
      workspace: { team: 'Lumio', teamId: 'T0B9T3UEM0F', botUserId: BOT_USER },
    });
  });

  it('the database sees another role', () => {
    expect(checkLive({ ...FACTS, currentUser: 'gateway_app' })).toEqual({
      ok: false,
      problems: ['the database login is gateway_app, not gateway_approver'],
    });
  });

  it('the bot token does not work', () => {
    expect(checkLive({ ...FACTS, bot: { ok: false, error: 'invalid_auth' } })).toEqual({
      ok: false,
      problems: ['SLACK_BOT_TOKEN: invalid_auth'],
    });
  });

  it('the bot user is on the approver list', () => {
    expect(checkLive({ ...FACTS, approverIds: [ALI, BOT_USER] })).toEqual({
      ok: false,
      problems: [
        `SLACK_APPROVER_IDS: holds the bot user ${BOT_USER}; the bot must never approve its own messages ` +
          '(run "npm run slack-keys:set-approval")',
      ],
    });
  });

  it('every problem at once', () => {
    const result = checkLive({ currentUser: 'postgres', bot: BOT, approverIds: [BOT_USER] });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.problems).toHaveLength(2);
  });
});