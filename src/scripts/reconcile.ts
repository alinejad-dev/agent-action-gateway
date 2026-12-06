import { createInterface } from 'node:readline/promises';
import {
  planReconcile,
  SAFE_DELAY_SECONDS,
  type ReconcileCandidate,
  type ReconcilePlan,
} from '../actions/reconcileRefund.js';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { listReconcileCandidates, RECONCILE_ACTOR, recordStep } from '../db/refundRequests.js';
import { loadPolicy } from '../policy/policyFile.js';
import { createWooAdapter } from '../woo/adapter.js';
import { formatCents } from '../woo/money.js';

// Finishes this store's refund requests that never got a clear store answer, after "yes":
// unknown (the store did not confirm) and in_progress (the process stopped), once they are older than
// the safe delay. Looks each one up in the store by its request id (read key only: this script
// cannot change the store), then: found -> succeeded, absent -> failed, anything unclear -> unchanged.
// Each change is saved in its own transaction together with its audit entry (actor script:reconcile).
// Run: npm run requests:reconcile
async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function describePlan(plan: ReconcilePlan): string {
  if (plan.kind === 'alert') return 'no change, a person must check';
  if (plan.kind === 'later') return 'no change, try again later';
  const { status, reasonCode, storeRefundId } = plan.change;
  return status === 'succeeded' ? `succeeded (store refund ${storeRefundId})` : `${status} (${reasonCode})`;
}

async function main(): Promise<number> {
  const { store } = loadPolicy();
  const minutes = SAFE_DELAY_SECONDS / 60;
  const { candidates, recent } = await listReconcileCandidates(pool, {
    storeId: store.storeId,
    minAgeSeconds: SAFE_DELAY_SECONDS,
  });
  const recentNote =
    recent === 0 ? '' : `${recent} newer open request(s) left alone: they may still be running.`;
  if (candidates.length === 0) {
    console.log(`No open refund requests older than ${minutes} minutes in store ${store.storeId}. Nothing to do.`);
    if (recentNote !== '') console.log(recentNote);
    return 0;
  }

  const adapter = createWooAdapter({
    baseUrl: config.WOO_BASE_URL,
    readKeys: { key: config.WOO_CONSUMER_KEY, secret: config.WOO_CONSUMER_SECRET },
    writeKeys: null, // read-only on purpose: reconciliation never asks the store for anything new
    deliveredMetaKey: store.deliveredMetaKey,
    refundFlags: { apiRefund: store.apiRefund, apiRestock: store.apiRestock }, // not used: no write key
  });

  console.log(`Open refund requests older than ${minutes} minutes in store ${store.storeId}, checked in the store:`);
  const toApply: { candidate: ReconcileCandidate; plan: Extract<ReconcilePlan, { kind: 'apply' }> }[] = [];
  let alerts = 0;
  for (const candidate of candidates) {
    const amount = `${formatCents(candidate.amountCents)} ${candidate.currency}`;
    const was = candidate.decision === null ? `${candidate.status}, no decision` : candidate.status;
    const plan = planReconcile(
      candidate,
      await adapter.findRefund({ orderId: candidate.orderId, requestId: candidate.id }),
    );
    console.log(`  ${candidate.id}  order ${candidate.orderId}  ${amount}  ${was} -> ${describePlan(plan)}`);
    if (plan.kind === 'apply') {
      toApply.push({ candidate, plan });
      if (plan.warning !== null) console.log(`    ${plan.warning}`);
    } else {
      console.log(`    ${plan.message}`);
      if (plan.kind === 'alert') alerts += 1;
    }
  }
  if (recentNote !== '') console.log(recentNote);
  const alertNote = alerts === 0 ? '' : `${alerts} request(s) need a person: see the ALERT line(s) above.`;
  if (toApply.length === 0) {
    console.log('Nothing to change. Nothing was sent to the store.');
    if (alertNote !== '') console.log(alertNote);
    return alerts === 0 ? 0 : 1;
  }

  const answer = await ask(`Type yes to apply ${toApply.length} change(s): `);
  if (answer !== 'yes') {
    console.log('Nothing was changed.');
    if (alertNote !== '') console.log(alertNote);
    return alerts === 0 ? 0 : 1;
  }

  let applied = 0;
  let errors = 0;
  for (const { candidate, plan } of toApply) {
    try {
      await recordStep(pool, {
        id: candidate.id,
        expectedStatus: candidate.status,
        change: plan.change,
        audit: { eventType: 'execution', outcome: plan.outcome, detail: plan.detail, actor: RECONCILE_ACTOR },
      });
      applied += 1;
      console.log(`  ${plan.change.status}  ${candidate.id}  order ${candidate.orderId}`);
    } catch (error) {
      errors += 1;
      const message = error instanceof Error ? error.message : 'unknown error';
      console.error(`  ERROR  ${candidate.id}  order ${candidate.orderId}: ${message}`);
    }
  }
  console.log(`Reconciled ${applied} of ${toApply.length}. Nothing was sent to the store.`);
  if (alertNote !== '') console.log(alertNote);
  return alerts === 0 && errors === 0 ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    // Only the message: the database settings (with the password) are never printed.
    console.error('reconcile failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());