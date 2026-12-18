// The approval process refuses to start unless everything below holds (design B4). Pure functions:
// no .env loading, no network, no exit. src/scripts/approvals.ts gathers the facts and prints the problems.
//   local (before any connection): Slack settings complete and valid; the approval role's database login
//     (DB_APPROVER_USER / DB_APPROVER_PASSWORD) set and valid; a store write key (the refund is sent after Approve)
//   live (after the first database query and auth.test): the database really sees gateway_approver; the bot token
//     works; the bot user is NOT an approver (it must never be able to approve its own messages)
// Every problem names the variable and the rule, never a value (tokens and passwords are secrets).
import type { PoolConfig } from 'pg';
import { poolOptions, resolveDbSettings, type DbSettings, type DbSettingsOptions } from '../db/dbSettings.js';
import { APPROVERS_VAR, missingForApprovals, resolveSlackSettings } from '../slack/keys.js';
import type { BotTokenCheck } from '../slack/tokenCheck.js';
import type { StoreConnection } from '../store/factory.js';

export const APPROVER_ROLE = 'gateway_approver';

/**
 * The role allows 5 connections (migration 002). The process uses at most 4: one holds the store lock for the
 * whole run, three do the work, and one stays free for "npm run app-password:rotate-approver" or psql.
 */
export const APPROVER_POOL_MAX = 4;

// gateway_approver, or gateway_approver.<project ref> through the Supabase pooler.
const APPROVER_USER = /^gateway_approver(\.[a-z0-9]{1,40})?$/;

export type ApprovalSettings = Readonly<{
  appToken: string;
  botToken: string;
  channel: string;
  approverIds: readonly string[];
  db: DbSettings;
}>;

export type LocalCheck = { ok: true; settings: ApprovalSettings } | { ok: false; problems: string[] };

/** true when this installation can change the store (WooCommerce write key, Shopify write app). */
export function hasStoreWriteKey(connection: StoreConnection): boolean {
  return connection.platform === 'woocommerce'
    ? connection.writeKeys !== null
    : connection.credentials.write !== null;
}

/** The pool options of the approval process: the shared ones (TLS verify-full, timeouts), at most 4 connections. */
export function approverPoolOptions(db: DbSettings): PoolConfig {
  return { ...poolOptions(db), max: APPROVER_POOL_MAX };
}

/** Everything that can be checked without a connection. All problems at once, so one run shows them all. */
export function checkLocal(
  env: Readonly<Record<string, string | undefined>>,
  connection: StoreConnection,
  dbOptions: DbSettingsOptions = {},
): LocalCheck {
  const problems: string[] = [];

  const slack = resolveSlackSettings(env);
  let slackReady: Omit<ApprovalSettings, 'db'> | null = null;
  if (!slack.ok) {
    problems.push(...slack.problems);
  } else {
    const missing = missingForApprovals(slack.settings);
    const { appToken, botToken, channel, approverIds } = slack.settings;
    if (missing.length > 0 || appToken === null || botToken === null || channel === null) {
      problems.push(`not set yet: ${missing.join(', ')} (see "npm run slack-keys:status")`);
    } else {
      slackReady = { appToken, botToken, channel, approverIds: Object.freeze([...approverIds]) };
    }
  }

  const user = env.DB_APPROVER_USER ?? '';
  const password = env.DB_APPROVER_PASSWORD ?? '';
  let db: DbSettings | null = null;
  if (user === '' || password === '') {
    problems.push('DB_APPROVER_USER / DB_APPROVER_PASSWORD: not set yet (run "npm run app-password:rotate-approver")');
  } else if (!APPROVER_USER.test(user)) {
    problems.push(
      'DB_APPROVER_USER: must be gateway_approver (gateway_approver.<project ref> for the Supabase pooler)',
    );
  } else {
    const resolved = resolveDbSettings({ ...env, DB_USER: user, DB_PASSWORD: password }, dbOptions);
    if (!resolved.ok) {
      // User and password are set (checked above), so these name the shared DB_* settings (host, port, CA).
      problems.push(...resolved.problems);
    } else if (resolved.settings !== null) {
      db = resolved.settings;
    }
  }

  if (!hasStoreWriteKey(connection)) {
    const command =
      connection.platform === 'woocommerce' ? 'npm run woo-write-key:set' : 'npm run shopify-keys:set-write';
    problems.push(`no store write key: the refund is sent after a person approves it (run "${command}")`);
  }

  if (problems.length > 0 || slackReady === null || db === null) {
    return { ok: false, problems };
  }
  return { ok: true, settings: Object.freeze({ ...slackReady, db }) };
}

export type LiveFacts = Readonly<{
  currentUser: string; // select current_user, on the approval process's own pool
  bot: BotTokenCheck; // auth.test with the bot token
  approverIds: readonly string[];
}>;

export type Workspace = Readonly<{ team: string; teamId: string; botUserId: string }>;

export type LiveCheck = { ok: true; workspace: Workspace } | { ok: false; problems: string[] };

/** The checks that need the database and Slack. The workspace comes from auth.test (it is printed at start). */
export function checkLive(facts: LiveFacts): LiveCheck {
  const problems: string[] = [];
  if (facts.currentUser !== APPROVER_ROLE) {
    problems.push(`the database login is ${facts.currentUser}, not ${APPROVER_ROLE}`);
  }
  if (!facts.bot.ok) {
    problems.push(`SLACK_BOT_TOKEN: ${facts.bot.error}`);
  } else if (facts.approverIds.includes(facts.bot.botUserId)) {
    problems.push(
      `${APPROVERS_VAR}: holds the bot user ${facts.bot.botUserId}; the bot must never approve its own messages ` +
        '(run "npm run slack-keys:set-approval")',
    );
  }
  if (problems.length > 0 || !facts.bot.ok) {
    return { ok: false, problems };
  }
  const { team, teamId, botUserId } = facts.bot;
  return { ok: true, workspace: Object.freeze({ team, teamId, botUserId }) };
}