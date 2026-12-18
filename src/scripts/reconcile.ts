import { createInterface } from 'node:readline/promises';
import { planCancelReconcile, readCancelStoreView } from '../actions/reconcileCancel.js';
import { planReconcile, SAFE_DELAY_SECONDS, type ReconcilePlan } from '../actions/reconcileRefund.js';
import { storeConnection, storePlatform } from '../config.js';
import { listCancelReconcileCandidates, recordCancelStep } from '../db/cancelRequests.js';
import { pool } from '../db/pool.js';
import { listReconcileCandidates, RECONCILE_ACTOR, recordStep } from '../db/refundRequests.js';
import { loadPlatformPolicy } from '../policy/policyFile.js';
import { createStoreAdapter, storeAdapterOptions } from '../store/factory.js';
import { formatCents } from '../woo/money.js';

// Finishes this store's refund and cancel requests that never got a clear store answer, after "yes":
// unknown (the store did not confirm), in_progress (the process stopped) and, for refunds, approved (a person
// approved it, but the approval process did not finish it), once they are older than the safe delay.
// Reads the store with the read key only (this script cannot change the store):
// a refund is looked up by its request id (found -> succeeded, absent -> failed), a cancel by the order's
// status (cancelled -> succeeded, still cancellable -> failed); anything unclear -> unchanged.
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
  if (status !== 'succeeded') return `${status} (${reasonCode})`;
  return storeRefundId === null ? 'succeeded' : `succeeded (store refund ${storeRefundId})`;
}

type Apply = Extract<ReconcilePlan, { kind: 'apply' }>;
type Planned = { id: string; orderId: string; plan: ReconcilePlan; save: (plan: Apply) => Promise<unknown> };

async function main(): Promise<number> {
  const loaded = loadPlatformPolicy(storePlatform);
  const { store, cancel } = loaded.policy;
  const minutes = SAFE_DELAY_SECONDS / 60;
  const options = { storeId: store.storeId, minAgeSeconds: SAFE_DELAY_SECONDS };
  const refunds = await listReconcileCandidates(pool, options);
  // No cancel rules (Shopify): cancel_order never runs there, so there are no cancel requests to settle.
  const cancels =
    cancel === null ? { candidates: [], recent: 0 } : await listCancelReconcileCandidates(pool, options);
  const recent = refunds.recent + cancels.recent;
  const recentNote =
    recent === 0 ? '' : `${recent} newer open request(s) left alone: they may still be running.`;
  if (refunds.candidates.length === 0 && cancels.candidates.length === 0) {
    console.log(
      `No open refund or cancel requests older than ${minutes} minutes in store ${store.storeId}. Nothing to do.`,
    );
    if (recentNote !== '') console.log(recentNote);
    return 0;
  }

  // Read-only on purpose (no write key, no write app): reconciliation never asks the store for anything new.
  const built = createStoreAdapter(storeAdapterOptions(storeConnection, loaded, { readOnly: true }));
  if (!built.ok) {
    console.error(`reconcile failed: ${built.problem}`);
    return 1;
  }
  const { adapter } = built;

  console.log(
    `Open refund and cancel requests older than ${minutes} minutes in store ${store.storeId}, checked in the store:`,
  );
  const planned: Planned[] = [];
  for (const candidate of refunds.candidates) {
    const was = candidate.decision === null ? `${candidate.status}, no decision` : candidate.status;
    const plan = planReconcile(
      candidate,
      await adapter.findRefund({ orderId: candidate.orderId, requestId: candidate.id }),
    );
    const amount = `${formatCents(candidate.amountCents)} ${candidate.currency}`;
    console.log(`  refund ${candidate.id}  order ${candidate.orderId}  ${amount}  ${was} -> ${describePlan(plan)}`);
    planned.push({
      id: candidate.id,
      orderId: candidate.orderId,
      plan,
      save: (apply) =>
        recordStep(pool, {
          id: candidate.id,
          expectedStatus: candidate.status,
          change: apply.change,
          audit: { eventType: 'execution', outcome: apply.outcome, detail: apply.detail, actor: RECONCILE_ACTOR },
        }),
    });
    printNote(plan);
  }
  for (const candidate of cancels.candidates) {
    const was = candidate.decision === null ? `${candidate.status}, no decision` : candidate.status;
    const view = await readCancelStoreView(adapter, candidate.orderId);
    const plan = planCancelReconcile(candidate, view, cancel?.cancellableStatuses ?? []);
    const seen = view.outcome === 'order' ? `store: ${view.status}` : `store: ${view.outcome}`;
    console.log(`  cancel ${candidate.id}  order ${candidate.orderId}  ${seen}  ${was} -> ${describePlan(plan)}`);
    planned.push({
      id: candidate.id,
      orderId: candidate.orderId,
      plan,
      save: (apply) =>
        recordCancelStep(pool, {
          id: candidate.id,
          storeId: store.storeId,
          expectedStatus: candidate.status,
          change: apply.change,
          audit: { eventType: 'execution', outcome: apply.outcome, detail: apply.detail, actor: RECONCILE_ACTOR },
        }),
    });
    printNote(plan);
  }
  if (recentNote !== '') console.log(recentNote);
  const alerts = planned.filter((p) => p.plan.kind === 'alert').length;
  const alertNote = alerts === 0 ? '' : `${alerts} request(s) need a person: see the ALERT line(s) above.`;
  const toApply = planned.filter((p): p is Planned & { plan: Apply } => p.plan.kind === 'apply');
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
  for (const { id, orderId, plan, save } of toApply) {
    try {
      await save(plan);
      applied += 1;
      console.log(`  ${plan.change.status}  ${id}  order ${orderId}`);
    } catch (error) {
      errors += 1;
      const message = error instanceof Error ? error.message : 'unknown error';
      console.error(`  ERROR  ${id}  order ${orderId}: ${message}`);
    }
  }
  console.log(`Reconciled ${applied} of ${toApply.length}. Nothing was sent to the store.`);
  if (alertNote !== '') console.log(alertNote);
  return alerts === 0 && errors === 0 ? 0 : 1;
}

/** The line under a plan: the warning of a change, or the message of an alert / "try again later". */
function printNote(plan: ReconcilePlan): void {
  if (plan.kind === 'apply') {
    if (plan.warning !== null) console.log(`    ${plan.warning}`);
  } else {
    console.log(`    ${plan.message}`);
  }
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