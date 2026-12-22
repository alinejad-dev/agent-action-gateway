// The approval process's logic (design B6-B13, C1, C2): what a click does, what each round posts or updates.
// No Slack library here: Slack is the small SlackApi interface (src/approvals/boltApp.ts implements it with
// Bolt), and the database is the ApprovalsDb interface (approvalsDb() binds src/db/approvals.ts to a pool).
// So every path is unit-tested with fakes and, with GATEWAY_DB_TEST=1, against the real gateway_approver.
// Rules: every decision comes from the database row, never from this process's memory or a message; every
// message text comes from the stored row; nothing here throws into Bolt (a click or a round logs and ends).
import { executionDetail, executionOutcome } from '../actions/refundFlow.js';
import {
  APPROVALS_ACTOR,
  decide,
  expireDue,
  listFinalMessages,
  listToPost,
  readRequest,
  recordNotApprover,
  saveMessage,
  type ApprovalRow,
  type DecideRequest,
  type DecideResult,
  type ToPost,
} from '../db/approvals.js';
import { recordStep, type RefundStep, type RequestsDb } from '../db/refundRequests.js';
import type { ApprovalPolicy, RefundPolicy } from '../policy/policyFile.js';
import type { StoreAdapter } from '../store/adapter.js';
import { StoreError } from '../store/errors.js';
import type { StorePlatform } from '../store/platform.js';
import { decideClick, describeClickDecision, NOT_APPROVER_TEXT, readClick, type ClickConfig } from './click.js';
import {
  approvalMessage,
  decidedMessage,
  resultLine,
  type ApprovalMessageRules,
  type ApprovalRequestView,
  type SlackMessage,
} from './message.js';
import { planAfterApproval, recheckDetail, rowAfterApprovedReadError, rowAfterApprovedRefund } from './recheck.js';

// ---- What the process needs from Slack and from the database ----

export type SlackResult = { ok: true } | { ok: false; error: string };
export type PostResult = { ok: true; ts: string } | { ok: false; error: string };

/** Never throws: a failed call is a result (error = a Slack error code or a short reason, never a secret). */
export type SlackApi = Readonly<{
  postMessage: (channel: string, message: SlackMessage) => Promise<PostResult>;
  updateMessage: (channel: string, ts: string, message: SlackMessage) => Promise<SlackResult>;
  /** An ephemeral answer to the person who clicked, through the click's response_url. */
  respond: (responseUrl: string, text: string) => Promise<SlackResult>;
}>;

/** The SQL the process uses (src/db/approvals.ts + recordStep), as one replaceable piece. */
export type ApprovalsDb = Readonly<{
  listToPost: (options: Readonly<{ storeId: string; limit: number }>) => Promise<ToPost>;
  saveMessage: (
    message: Readonly<{ id: string; storeId: string; channel: string; messageTs: string }>,
  ) => Promise<boolean>;
  decide: (request: DecideRequest) => Promise<DecideResult>;
  readRequest: (request: Readonly<{ id: string; storeId: string }>) => Promise<ApprovalRow | null>;
  recordNotApprover: (refusal: Readonly<{ requestId: string; storeId: string; userId: string }>) => Promise<boolean>;
  expireDue: (options: Readonly<{ storeId: string; limit: number }>) => Promise<ApprovalRow[]>;
  listFinalMessages: (
    options: Readonly<{ storeId: string; withinHours: number; limit: number; offset?: number }>,
  ) => Promise<ApprovalRow[]>;
  recordStep: (step: RefundStep) => Promise<SavedStep>;
}>;

/** What recordStep gives back: the stored columns the message needs (policy_version is the step's own). */
export type SavedStep = Pick<ApprovalRow, 'status' | 'decision' | 'reasonCode' | 'storeRefundId'>;

/** The real SQL on the approval process's pool (role gateway_approver). */
export function approvalsDb(db: RequestsDb): ApprovalsDb {
  return {
    listToPost: (options) => listToPost(db, options),
    saveMessage: (message) => saveMessage(db, message),
    decide: (request) => decide(db, request),
    readRequest: (request) => readRequest(db, request),
    recordNotApprover: (refusal) => recordNotApprover(db, refusal),
    expireDue: (options) => expireDue(db, options),
    listFinalMessages: (options) => listFinalMessages(db, options),
    recordStep: (step) => recordStep(db, step),
  };
}

export type ProcessDeps = Readonly<{
  db: ApprovalsDb;
  slack: SlackApi;
  adapter: StoreAdapter; // with the write key (B4): reads with the read key, refunds with the write key
  storeId: string;
  platform: StorePlatform;
  policy: RefundPolicy; // the CURRENT policy, for the fresh check after Approve
  approval: ApprovalPolicy;
  click: ClickConfig; // workspace from auth.test, channel and approvers from .env
  now: () => Date; // the process clock, like the MCP server's (only for the fresh check's "today")
  log: (line: string) => void; // IDs and codes only: never a payload, a token or a URL
  shown: ShownResults; // which final result each message already shows (kept in memory only)
}>;

/** Which final status each request's message already shows (id:status). */
export type ShownResults = Set<string>;

function shownKey(row: ApprovalRow): string {
  return `${row.id}:${row.status}`;
}

// ---- Fixed numbers (design B6, C1, row 9 of the B-3 table) ----

export const POST_LIMIT = 10;
export const EXPIRE_LIMIT = 50;
export const FINAL_LIMIT = 50;
/** Final messages are updated again after a restart if they changed within this many hours. */
export const FINAL_WINDOW_HOURS = 48;

// ---- Texts only the clicker sees (ephemeral) ----

export const UNKNOWN_REQUEST_TEXT = 'Unknown request. Nothing changed.';
export const EXPIRED_TEXT = 'This request has expired. Nothing changed.';
export const OTHER_MESSAGE_TEXT =
  'This is not the current message for this request. Nothing changed. Please use the current message in the channel.';
export const NOT_READY_TEXT = 'This message is not ready yet. Nothing changed. Please click again in a moment.';
export const NOT_SAVED_TEXT =
  'Approved, but the result could not be saved. Do not refund by hand: reconciliation will check the store.';

export function alreadyDecidedText(row: ApprovalRow): string {
  return `Already decided. ${resultLine(row)}`;
}

const STEP_ACTOR = APPROVALS_ACTOR;

function rulesOf(deps: ProcessDeps): ApprovalMessageRules {
  return {
    autoApproveMaxCents: deps.policy.autoApproveMaxCents,
    policyCurrency: deps.policy.currency,
    deniedCooldownDays: deps.approval.deniedCooldownDays,
    timeZone: deps.policy.timeZone,
  };
}

/** The message's facts from the stored row; null for a row without an expiry (never posted, see A1). */
function viewOf(deps: ProcessDeps, row: ApprovalRow): ApprovalRequestView | null {
  if (row.expiresAt === null) {
    return null;
  }
  return {
    requestId: row.id,
    orderId: row.orderId,
    amountCents: row.amountCents,
    currency: row.currency,
    platform: deps.platform,
    storeId: row.storeId,
    expiresAt: row.expiresAt,
  };
}

function errorName(error: unknown): string {
  if (error instanceof StoreError) return `${error.name} ${error.kind}`;
  return error instanceof Error ? error.name : 'non-error value';
}

/** Replaces a message's buttons with the stored result. true = Slack took it. */
async function showResult(deps: ProcessDeps, row: ApprovalRow, channel: string, ts: string): Promise<boolean> {
  const view = viewOf(deps, row);
  if (view === null) {
    deps.log(`request ${row.id}: no expiry stored, message not updated`);
    return false;
  }
  const result = await deps.slack.updateMessage(channel, ts, decidedMessage(view, row));
  if (!result.ok) {
    deps.log(`request ${row.id}: message update failed (${result.error}); the next round or click tries again`);
  }
  return result.ok;
}

/**
 * showResult for a final status on the request's SAVED message, remembered so the next round does not send the same
 * update again. Only the saved message counts as shown. true = updated.
 */
async function showFinal(deps: ProcessDeps, row: ApprovalRow): Promise<boolean> {
  if (row.slackChannel === null || row.slackMessageTs === null) {
    return false;
  }
  if (!(await showResult(deps, row, row.slackChannel, row.slackMessageTs))) {
    return false;
  }
  deps.shown.add(shownKey(row));
  return true;
}

async function tell(deps: ProcessDeps, responseUrl: string | null, text: string): Promise<void> {
  if (responseUrl === null) {
    return;
  }
  const result = await deps.slack.respond(responseUrl, text);
  if (!result.ok) {
    deps.log(`private answer to the clicker failed (${result.error})`);
  }
}

// ---- A click (B8-B12) ----

/**
 * Everything after the acknowledgement (boltApp acknowledges first, always). Never throws: an unexpected
 * error is logged and the stored row stays where the database left it (reconciliation settles an approved one).
 */
export async function handleClick(deps: ProcessDeps, payload: unknown): Promise<void> {
  try {
    await runClick(deps, payload);
  } catch (error) {
    deps.log(`click failed: ${errorName(error)}; the database row is unchanged or settled by reconciliation`);
  }
}

async function runClick(deps: ProcessDeps, payload: unknown): Promise<void> {
  const read = readClick(payload);
  if (read === null) {
    deps.log('click ignored: not one button click on a message');
    return;
  }
  const { click, responseUrl } = read;
  const decision = decideClick(click, deps.click);
  deps.log(describeClickDecision(decision));
  if (decision.kind === 'ignore') {
    return;
  }
  if (decision.kind === 'not_approver') {
    const audited = await deps.db.recordNotApprover({
      requestId: decision.requestId,
      storeId: deps.storeId,
      userId: decision.userId,
    });
    if (!audited) {
      deps.log(`request ${decision.requestId}: unknown in this store, refusal not audited`);
    }
    await tell(deps, responseUrl, NOT_APPROVER_TEXT);
    return;
  }

  const result = await deps.db.decide({
    id: decision.requestId,
    storeId: deps.storeId,
    decision: decision.decision,
    approver: decision.userId,
    channel: click.channelId,
    messageTs: click.messageTs,
  });
  if (result.outcome === 'not_found') {
    deps.log(`request ${decision.requestId}: not found in store ${deps.storeId}`);
    await tell(deps, responseUrl, UNKNOWN_REQUEST_TEXT);
    return;
  }
  if (result.outcome === 'not_open') {
    const { row } = result;
    if (row.status === 'in_progress') {
      deps.log(`request ${row.id}: clicked while in_progress`);
      await tell(deps, responseUrl, UNKNOWN_REQUEST_TEXT);
      return;
    }
    // decide already refused the click in the database; from here on it is only about the right answer.
    if (
      row.slackMessageTs !== null &&
      (row.slackChannel !== click.channelId || row.slackMessageTs !== click.messageTs)
    ) {
      // A copy posted twice, or another request's message: neither the request nor the clicked message changes.
      deps.log(`request ${row.id}: clicked on a message that is not its saved one`);
      await tell(deps, responseUrl, OTHER_MESSAGE_TEXT);
      return;
    }
    if (row.status === 'pending_approval' && !result.pastExpiry) {
      // Clicked between posting the message and saving it (postRound); saved by now or in a moment.
      deps.log(`request ${row.id}: clicked before its message was saved`);
      await tell(deps, responseUrl, NOT_READY_TEXT);
      return;
    }
    if (row.status === 'pending_approval') {
      // Past its expiry; the next round expires it and updates the message.
      deps.log(`request ${row.id}: clicked after its expiry`);
      await tell(deps, responseUrl, EXPIRED_TEXT);
      return;
    }
    deps.log(`request ${row.id}: already ${row.status}`);
    // approved: the click that approved it is still sending the refund and updates the message itself; an
    // update from here could arrive after its final one and show "being sent" again.
    if (row.status !== 'approved') {
      // B12: second click, second person, an update that failed: show the stored result again.
      await showFinal(deps, row);
    }
    await tell(deps, responseUrl, alreadyDecidedText(row));
    return;
  }

  const decided = result.row;
  deps.log(`request ${decided.id}: ${decided.status} by ${decided.approver ?? 'nobody'}`);
  if (decided.status === 'denied') {
    await showFinal(deps, decided);
    await tell(deps, responseUrl, resultLine(decided));
    return;
  }
  // "Approved by ...: being sent to the store." first, awaited: it must never arrive after the final text.
  // The clicked message is the saved one: decide checked it in the same update.
  await showResult(deps, decided, click.channelId, click.messageTs);
  const finished = await executeApproved(deps, decided);
  if (finished === null) {
    await tell(deps, responseUrl, NOT_SAVED_TEXT);
    return;
  }
  await showFinal(deps, finished);
  await tell(deps, responseUrl, resultLine(finished));
}

/**
 * B9: the order is read again and the CURRENT policy decides once more; then the refund, with the request id
 * as the store's idempotency key. Returns the finished row, or null when it stays approved (reconciliation).
 */
export async function executeApproved(deps: ProcessDeps, row: ApprovalRow): Promise<ApprovalRow | null> {
  const LOG = `request ${row.id} (order ${row.orderId})`;
  let order;
  try {
    order = await deps.adapter.getOrder(row.orderId);
  } catch (error) {
    if (!(error instanceof StoreError)) {
      deps.log(`${LOG}: reading the order failed (${errorName(error)}); it stays approved for reconciliation`);
      return null;
    }
    deps.log(`${LOG}: the order could not be read again (${error.kind}); nothing was sent to the store`);
    return finish(deps, row, {
      id: row.id,
      expectedStatus: 'approved',
      change: rowAfterApprovedReadError(error.kind, row),
      audit: {
        eventType: 'decision',
        outcome: null,
        detail: { step: 'approved-read', error: error.kind },
        actor: STEP_ACTOR,
      },
    });
  }

  // One clock reading: the same moment for the policy and for "today" in the audit.
  const now = deps.now();
  const plan = planAfterApproval(order, row, deps.policy, now);
  const detail = recheckDetail(order, plan.recheck, now, deps.policy.timeZone);
  if (plan.action === 'reject') {
    deps.log(`${LOG}: the fresh check rejected it (${plan.change.reasonCode}); nothing was sent to the store`);
    return finish(deps, row, {
      id: row.id,
      expectedStatus: 'approved',
      change: plan.change,
      audit: { eventType: 'decision', outcome: null, detail, actor: STEP_ACTOR },
    });
  }

  // Only reached after the approval was committed (decide) and the fresh check passed.
  const result = await deps.adapter.createRefund({
    orderId: row.orderId,
    amountCents: row.amountCents,
    requestId: row.id,
  });
  const outcome = executionOutcome(result);
  if (result.outcome === 'unknown') {
    deps.log(`${LOG}: the store did not confirm the refund. ` +
      'It is never retried: reconciliation must check the store.');
  }
  if (result.outcome === 'created' && result.amountCents !== row.amountCents) {
    deps.log(`WARNING: the store recorded ${result.amountCents} cents for request ${row.id}, ` +
      `${row.amountCents} cents were requested.`);
  }
  const step: RefundStep = {
    id: row.id,
    expectedStatus: 'approved',
    change: rowAfterApprovedRefund(row, result),
    audit: { eventType: 'execution', outcome, detail: { ...detail, ...executionDetail(result) }, actor: STEP_ACTOR },
  };
  try {
    return afterStep(row, step, await deps.db.recordStep(step));
  } catch {
    const refund = result.outcome === 'created' ? `, store refund ${result.storeRefundId}` : '';
    deps.log(`CRITICAL: the store answered "${outcome}"${refund} for request ${row.id} (order ${row.orderId}), ` +
      'but saving it failed. It stays approved: reconciliation will check the store.');
    return null;
  }
}

/** The row after a saved step: the database's answer, never the planned change. */
function afterStep(row: ApprovalRow, step: RefundStep, saved: SavedStep): ApprovalRow {
  const { status, decision, reasonCode, storeRefundId } = saved;
  return { ...row, status, decision, reasonCode, storeRefundId, policyVersion: step.change.policyVersion };
}

async function finish(deps: ProcessDeps, row: ApprovalRow, step: RefundStep): Promise<ApprovalRow | null> {
  try {
    return afterStep(row, step, await deps.db.recordStep(step));
  } catch (error) {
    deps.log(`request ${row.id}: saving ${step.change.status} failed (${errorName(error)}); ` +
      'it stays approved and nothing was sent: reconciliation will settle it');
    return null;
  }
}

// ---- Rounds (B6, C1, C2) ----

/** B6: post this store's waiting requests that have no message yet. Returns how many were posted and saved. */
export async function postRound(deps: ProcessDeps): Promise<number> {
  const { rows, dbNow } = await deps.db.listToPost({ storeId: deps.storeId, limit: POST_LIMIT });
  let saved = 0;
  for (const row of rows) {
    const view = viewOf(deps, row);
    if (view === null || dbNow === null) {
      continue; // listToPost only returns rows with an expiry in the future and a database time
    }
    // B7: "refundable now" from a live read with the read key; the message says "unavailable" if it fails.
    let order = null;
    try {
      order = await deps.adapter.getOrder(row.orderId);
    } catch (error) {
      deps.log(`request ${row.id}: order not readable for the message (${errorName(error)})`);
    }
    const message = approvalMessage(view, order, rulesOf(deps), dbNow);
    const posted = await deps.slack.postMessage(deps.click.channelId, message);
    if (!posted.ok) {
      // Slack is down or limits us: the rest waits for the next round.
      deps.log(`request ${row.id}: posting failed (${posted.error}); trying again next round`);
      break;
    }
    const stored = await deps.db.saveMessage({
      id: row.id,
      storeId: deps.storeId,
      channel: deps.click.channelId,
      messageTs: posted.ts,
    });
    if (stored) {
      saved += 1;
      deps.log(`request ${row.id}: message posted`);
      continue;
    }
    // Cancelled or expired between the list and the save: show the result on the new message at once. It is not the
    // saved message, so it is not remembered as shown (the rounds only update saved ones).
    const current = await deps.db.readRequest({ id: row.id, storeId: deps.storeId });
    if (current !== null && current.status !== 'pending_approval' && current.status !== 'in_progress') {
      deps.log(`request ${row.id}: ${current.status} before its message was saved`);
      await showResult(deps, current, deps.click.channelId, posted.ts);
    } else {
      deps.log(`request ${row.id}: message posted but not saved`);
    }
  }
  return saved;
}

/**
 * C1 + C2 + row 9: expire what is due, then bring every recent final message up to date (cancelled by an operator,
 * settled by reconciliation, decided while an update failed). Returns how many messages were updated.
 * Reads page by page: results already shown are skipped, so they must not keep newer ones out of the list. At most
 * FINAL_LIMIT updates are tried per round (no burst to Slack after a restart); the next round goes on. A row that
 * changes between two pages can be missed once; the next round sees it.
 */
export async function housekeepingRound(deps: ProcessDeps): Promise<number> {
  let updated = 0;
  const expired = await deps.db.expireDue({ storeId: deps.storeId, limit: EXPIRE_LIMIT });
  for (const row of expired) {
    deps.log(`request ${row.id}: expired`);
  }
  let tried = 0;
  for (let offset = 0; ; offset += FINAL_LIMIT) {
    const finals = await deps.db.listFinalMessages({
      storeId: deps.storeId,
      withinHours: FINAL_WINDOW_HOURS,
      limit: FINAL_LIMIT,
      offset,
    });
    for (const row of finals) {
      if (deps.shown.has(shownKey(row))) {
        continue;
      }
      if (tried === FINAL_LIMIT) {
        return updated;
      }
      tried += 1;
      if (await showFinal(deps, row)) {
        updated += 1;
      }
    }
    if (finals.length < FINAL_LIMIT) {
      return updated;
    }
  }
}

// ---- The two loops ----

export type Loops = Readonly<{ stop: () => Promise<void> }>;

/**
 * Runs postRound every postEveryMs and housekeepingRound every housekeepingEveryMs, the first of each at once.
 * A chain of timeouts, not intervals: a slow round is never overlapped by the next one. A failing round is
 * logged and the loop goes on. stop() waits for a round that is running.
 */
export function startLoops(
  deps: ProcessDeps,
  options: Readonly<{ postEveryMs: number; housekeepingEveryMs: number }>,
): Loops {
  let stopped = false;
  const running = new Set<Promise<unknown>>();
  const timers = new Set<NodeJS.Timeout>();

  const loop = (name: string, everyMs: number, round: () => Promise<unknown>) => {
    const tick = () => {
      if (stopped) return;
      const current = round()
        .catch((error: unknown) => deps.log(`${name} round failed: ${errorName(error)}`))
        .finally(() => {
          running.delete(current);
          if (stopped) return;
          const timer = setTimeout(() => {
            timers.delete(timer);
            tick();
          }, everyMs);
          timers.add(timer);
        });
      running.add(current);
    };
    tick();
  };

  loop('housekeeping', options.housekeepingEveryMs, () => housekeepingRound(deps));
  loop('post', options.postEveryMs, () => postRound(deps));

  return {
    stop: async () => {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await Promise.all([...running]);
    },
  };
}