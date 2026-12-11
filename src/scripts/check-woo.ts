import { requireWoo } from '../config.js';
import { StoreError } from '../store/errors.js';
import { getOrder } from '../woo/orders.js';

// Diagnostic: read one real order and one that does not exist (read-only key).
const { config } = requireWoo('check-woo');
const reader = {
  baseUrl: config.WOO_BASE_URL,
  keys: { key: config.WOO_CONSUMER_KEY, secret: config.WOO_CONSUMER_SECRET },
};

for (const orderId of [20, 999]) {
  try {
    const order = await getOrder(reader, orderId);
    console.log(`Order ${orderId}:`, order);
  } catch (error) {
    if (error instanceof StoreError) {
      console.log(`Order ${orderId}: ${error.kind} (${error.message})`);
    } else {
      throw error;
    }
  }
}