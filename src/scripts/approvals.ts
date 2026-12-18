// The approval process (Phase 3): posts refund requests that wait for a person into the Slack channel, takes the
// Approve / Deny clicks, sends an approved refund to the store, expires requests nobody decided, keeps the messages
// up to date. Runs until Ctrl+C. Run: npm run approvals
// It refuses to start unless every check of src/approvals/startChecks.ts passes, and only one process per store
// runs at a time (advisory lock). Its own database login: DB_APPROVER_USER / DB_APPROVER_PASSWORD (role
// gateway_approver), never the MCP server's. No secret is ever printed: only IDs, codes and counts.
// Similar names: npm "approvals" (this process) vs audit event "approval" vs audit actor "approvals".
import pg from 'pg';
import { createBoltApproval } from '../approvals/boltApp.js';
import { approvalsDb, handleClick, startLoops, type Loops, type ProcessDeps } from '../approvals/process.js';
import { createSlackLogger } from '../approvals/slackLog.js';
import { APPROVER_POOL_MAX, approverPoolOptions, checkLive, checkLocal } from '../approvals/startChecks.js';
import { storeConnection, storeLabel, storePlatform } from '../config.js';
import { tryLockStore, type StoreLock } from '../db/approvals.js';
import { loadPlatformPolicy, PolicyFileError, type PlatformPolicy } from '../policy/policyFile.js';
import { checkBotToken } from '../slack/tokenCheck.js';
import { createStoreAdapter, storeAdapterOptions } from '../store/factory.js';

const POST_EVERY_MS = 10_000;
const HOUSEKEEPING_EVERY_MS = 60_000;

function log(line: string): void {
  console.log(`[approvals] ${new Date().toISOString()} ${line}`);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown error';
}

function refuse(problems: readonly string[]): number {
  console.error('The approval process cannot start:');
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  return 1;
}

async function main(): Promise<number> {
  let loaded: PlatformPolicy;
  try {
    loaded = loadPlatformPolicy(storePlatform);
  } catch (error) {
    if (error instanceof PolicyFileError) return refuse(error.problems);
    throw error;
  }
  const { refund, approval, store } = loaded.policy;

  const local = checkLocal(process.env, storeConnection);
  if (!local.ok) return refuse(local.problems);
  const { settings } = local;

  // With the write key (B4): the refund is sent after a person approves it.
  const built = createStoreAdapter(storeAdapterOptions(storeConnection, loaded, { readOnly: false }));
  if (!built.ok) return refuse([built.problem]);

  const pool = new pg.Pool(approverPoolOptions(settings.db));
  pool.on('error', (error) => log(`database pool error on an idle connection (${errorName(error)})`));
  try {
    const user = await pool.query<{ usr: string }>('select current_user as usr');
    const bot = await checkBotToken(settings.botToken);
    const live = checkLive({ currentUser: user.rows[0]?.usr ?? '', bot, approverIds: settings.approverIds });
    if (!live.ok) {
      await pool.end();
      return refuse(live.problems);
    }
    const { workspace } = live;

    let shutdown: (code: number) => Promise<void> = async () => undefined;
    const lock: StoreLock | null = await tryLockStore(pool, store.storeId, (error) => {
      log(`lost the database lock (${errorName(error)}): another process could start now, so this one stops`);
      void shutdown(1);
    });
    if (lock === null) {
      await pool.end();
      return refuse([`another approval process is running for store ${store.storeId}`]);
    }

    let deps: ProcessDeps | null = null;
    const bolt = createBoltApproval({
      appToken: settings.appToken,
      botToken: settings.botToken,
      logger: createSlackLogger(),
      onClick: async (payload) => {
        if (deps !== null) await handleClick(deps, payload);
      },
      log,
    });
    deps = {
      db: approvalsDb(pool),
      slack: bolt.slack,
      adapter: built.adapter,
      storeId: store.storeId,
      platform: storePlatform,
      policy: refund,
      approval,
      click: { teamId: workspace.teamId, channelId: settings.channel, approverIds: settings.approverIds },
      now: () => new Date(),
      log,
      shown: new Set(),
    };

    console.log(`Approval process for store ${store.storeId} (${storeLabel})`);
    console.log(
      `  Slack workspace ${workspace.team} (${workspace.teamId}), channel ${settings.channel}, ` +
        `${settings.approverIds.length} approver(s); the bot user ${workspace.botUserId} is not one of them`,
    );
    console.log(
      `  Policy ${refund.policyVersion}: automatic limit ${refund.autoApproveMaxCents / 100} ${refund.currency}, ` +
        `requests expire after ${approval.expiresAfterMinutes} minutes, ` +
        `denied orders wait ${approval.deniedCooldownDays} days`,
    );
    console.log(`  Database login ${user.rows[0]?.usr ?? ''} (at most ${APPROVER_POOL_MAX} connections)`);

    try {
      await bolt.start();
    } catch (error) {
      log(`connecting to Slack failed (${errorName(error)})`);
      await lock.release();
      await pool.end();
      return 1;
    }
    const loops: Loops = startLoops(deps, { postEveryMs: POST_EVERY_MS, housekeepingEveryMs: HOUSEKEEPING_EVERY_MS });
    log('connected to Slack. Posting every 10 s, expiry and message updates every 60 s. Press Ctrl+C to stop.');

    return await new Promise<number>((resolve) => {
      let stopping = false;
      shutdown = async (code: number) => {
        if (stopping) return;
        stopping = true;
        log('stopping: no new rounds, no new clicks; waiting for clicks that are still running (at most 30 s)');
        await loops.stop();
        const left = await bolt.stop();
        if (left > 0) {
          log(`${left} click(s) still running: an approved request that did not finish is settled by reconciliation`);
        }
        await lock.release();
        await pool.end();
        log('stopped');
        resolve(code);
      };
      const onSignal = () => {
        if (stopping) {
          log('second Ctrl+C: stopping now (the database releases the lock when the connection closes)');
          process.exit(1);
        }
        void shutdown(0);
      };
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
      // A library error nobody caught: never print it (it could carry a URL), stop cleanly instead.
      process.on('unhandledRejection', (error) => {
        log(`unexpected error (${errorName(error)}): stopping`);
        void shutdown(1);
      });
    });
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    // Only the name and message of our own errors; the settings (with passwords and tokens) are never printed.
    console.error('approvals failed:', error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error');
    process.exitCode = 1;
  });