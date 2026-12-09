// The largest order id the tools accept: the largest whole number JavaScript stores exactly
// (2^53 - 1). WooCommerce ids are small; Shopify order ids have about 13 digits (Phase 2.5).
// zod's .int() has the same limit today; the schemas state it anyway, so the limit does not
// depend on a library default. A larger number would already have lost digits in JSON.parse.
export const MAX_ORDER_ID = Number.MAX_SAFE_INTEGER;