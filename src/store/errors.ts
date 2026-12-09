// The error type every store adapter throws when it cannot read something (WooCommerce now,
// Shopify in Phase 2.5). Kept in its own module with NO imports, so code that only needs the
// error type (e.g. envelope.ts, tests) does not load config.ts or require a .env file.

export type StoreErrorKind = 'NOT_FOUND' | 'AUTH' | 'UNAVAILABLE' | 'BAD_RESPONSE';

/** The only error type the store clients throw. Messages never contain secrets. */
export class StoreError extends Error {
  readonly kind: StoreErrorKind;
  readonly status: number | undefined;

  constructor(kind: StoreErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'StoreError';
    this.kind = kind;
    this.status = status;
  }
}