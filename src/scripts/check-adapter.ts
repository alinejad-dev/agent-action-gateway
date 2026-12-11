// Read-only diagnostic: what the platform-neutral adapter sees for the demo orders.
//   npx tsx src/scripts/check-adapter.ts            (WooCommerce: orders 20 to 26)
//   npx tsx src/scripts/check-adapter.ts 20 22      (only these orders)
// Uses ONLY the read key (the adapter gets no write key), so it can never change the store.
// Prints the snapshot the policy will see (no customer data) and checks that findRefund
// answers 'absent' for a request id that was never used.
import { randomUUID } from 'node:crypto';
import { storeConnection, storePlatform } from '../config.js';
import { loadPlatformPolicy } from '../policy/policyFile.js';
import { StoreError } from '../store/errors.js';
import { createStoreAdapter, storeAdapterOptions } from '../store/factory.js';
import { formatCents } from '../woo/money.js';

const DEMO_ORDER_IDS = ['20', '21', '22', '23', '24', '25', '26']; // the WooCommerce demo store

// The delivery date setting comes from the platform's policy file, like in the server.
const built = createStoreAdapter(
  storeAdapterOptions(storeConnection, loadPlatformPolicy(storePlatform), { readOnly: true }),
);
if (!built.ok) {
  console.error(built.problem);
  process.exit(1);
}
const { adapter } = built;

const defaultIds = storePlatform === 'woocommerce' ? DEMO_ORDER_IDS : [];
const orderIds = process.argv.length > 2 ? process.argv.slice(2) : defaultIds;
if (orderIds.length === 0) {
  console.error('Give the order ids to check, e.g. npx tsx src/scripts/check-adapter.ts <order id>');
  process.exit(1);
}
const where =
  storeConnection.platform === 'woocommerce'
    ? `${storeConnection.baseUrl} (read key only)`
    : `${storeConnection.credentials.shop}.myshopify.com (read app only)`;
console.log(`Store: ${where}`);

for (const orderId of orderIds) {
  try {
    const order = await adapter.getOrder(orderId);
    const refund = await adapter.findRefund({ orderId, requestId: randomUUID() });
    console.log(
      `#${order.orderId}  ${order.status.padEnd(10)} ${order.paid ? 'paid    ' : 'not paid'}  ` +
        `${order.currency} ${formatCents(order.totalCents).padStart(8)}  ` +
        `refunded ${formatCents(order.refundedCents).padStart(8)}  ` +
        `delivered ${order.deliveredOn ?? 'unknown'}  ` +
        `unused request id: ${refund.outcome}`,
    );
  } catch (error) {
    if (error instanceof StoreError) {
      console.log(`#${orderId}  ${error.kind}`);
    } else {
      throw error;
    }
  }
}