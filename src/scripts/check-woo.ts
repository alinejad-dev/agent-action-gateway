import { StoreError } from '../store/errors.js';
import { getOrder } from '../woo/orders.js';

// Diagnostic: read one real order and one that does not exist.
for (const orderId of [20, 999]) {
  try {
    const order = await getOrder(orderId);
    console.log(`Order ${orderId}:`, order);
  } catch (error) {
    if (error instanceof StoreError) {
      console.log(`Order ${orderId}: ${error.kind} (${error.message})`);
    } else {
      throw error;
    }
  }
}