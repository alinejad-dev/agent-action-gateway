// The business rules for actions, read from config/policy.json (committed and reviewed like code).
// The file is checked strictly at start-up: an unknown field, a wrong type or an unknown time zone
// stops the server instead of running with rules nobody meant.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as z from 'zod/v4';
import type { OrderStatus } from '../store/adapter.js';
import type { StorePlatform } from '../store/platform.js';

/** Default location: <repo>/config/policy.json (works from src/ with tsx and from dist/). */
export const DEFAULT_POLICY_PATH = fileURLToPath(new URL('../../config/policy.json', import.meta.url));

/** One policy file per platform. The label is what error messages show. */
export const POLICY_FILES: Readonly<Record<StorePlatform, Readonly<{ path: string; label: string }>>> =
  Object.freeze({
    woocommerce: Object.freeze({ path: DEFAULT_POLICY_PATH, label: 'config/policy.json' }),
    shopify: Object.freeze({
      path: fileURLToPath(new URL('../../config/policy.shopify.json', import.meta.url)),
      label: 'config/policy.shopify.json',
    }),
  });

// Every known order status except 'other': an unknown store status can never be made refundable.
const KNOWN_STATUSES = [
  'pending',
  'processing',
  'on_hold',
  'completed',
  'cancelled',
  'refunded',
  'failed',
] as const satisfies readonly OrderStatus[];

// The only statuses a cancel can ever be allowed from. Never completed (the goods are out), refunded,
// failed or cancelled: WooCommerce itself cancels from any status (measured), so the limit lives here.
const CANCELLABLE_STATUSES = ['pending', 'on_hold', 'processing'] as const satisfies readonly OrderStatus[];

/** True if Intl knows this time zone (IANA name like "Europe/Istanbul", "UTC", or an offset like "+03:00"). */
export function isKnownTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const RefundRulesSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/, 'must be a 3-letter ISO 4217 code like "USD"'),
  autoApproveMaxCents: z.int().min(0),
  returnWindowDays: z.int().min(0).max(365),
  // Must match the store's own time zone setting (WordPress: Settings > General > Timezone).
  timeZone: z.string().max(64).refine(isKnownTimeZone, 'unknown time zone'),
  refundableStatuses: z
    .array(z.enum(KNOWN_STATUSES))
    .min(1)
    .refine((list) => new Set(list).size === list.length, 'a status is listed twice'),
  allowPartialRefunds: z.boolean(),
});

// Requests that wait for a person (Phase 3). Both values are required: a missing section stops the server.
// Never 0: an expiry of 0 minutes would expire at once, and a cooldown of 0 days would turn off the rule that
// a denied order cannot be asked again (for any amount) by an agent trying a smaller one.
const ApprovalRulesSchema = z.strictObject({
  // How long a person has to decide (database clock). 5 minutes to 7 days.
  expiresAfterMinutes: z.int().min(5).max(10080),
  // After a person denied a refund for an order, new refund requests for it are rejected for this many days.
  deniedCooldownDays: z.int().min(1).max(365),
});

const CancelRulesSchema = z.strictObject({
  cancellableStatuses: z
    .array(z.enum(CANCELLABLE_STATUSES))
    .min(1)
    .refine((list) => new Set(list).size === list.length, 'a status is listed twice'),
});

// Which store this server acts on. Saved as store_id in every database row, so it uses the same
// pattern as the database CHECK in migrations/001_init.sql.
const StoreIdSchema = z.string().regex(/^[a-z0-9_-]{1,64}$/, 'lowercase letters, digits, "_" or "-" (1-64)');

const StoreSettingsSchema = z.strictObject({
  storeId: StoreIdSchema,
  deliveredMetaKey: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'letters, digits, "_" or "-" (1-64)'),
  apiRefund: z.boolean(),
  apiRestock: z.boolean(),
});

// Shopify: the shop and its apps come from .env; the policy file only names the store.
// "platform" is written in the file so that loading the WooCommerce file for Shopify (or the reverse) fails.
const ShopifyStoreSettingsSchema = z.strictObject({
  platform: z.literal('shopify'),
  storeId: StoreIdSchema,
});

const PolicyVersionSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,40}$/, 'letters, digits, ".", "_" or "-" (1-40)');

const PolicyFileSchema = z.strictObject({
  policyVersion: PolicyVersionSchema,
  refund: RefundRulesSchema,
  approval: ApprovalRulesSchema,
  cancel: CancelRulesSchema,
  store: StoreSettingsSchema,
});

// No "cancel" section: cancel_order is not supported on Shopify, and the schema refuses one.
const ShopifyPolicyFileSchema = z.strictObject({
  policyVersion: PolicyVersionSchema,
  refund: RefundRulesSchema,
  approval: ApprovalRulesSchema,
  store: ShopifyStoreSettingsSchema,
});

/** What the refund policy sees. policyVersion = label from the file + "+" + 12 hex of the file's sha256. */
export type RefundPolicy = Readonly<
  Omit<z.infer<typeof RefundRulesSchema>, 'refundableStatuses'> & {
    refundableStatuses: readonly OrderStatus[];
    policyVersion: string;
  }
>;

/** What the cancel policy sees. Same policyVersion as the refund rules (one file, one version). */
export type CancelPolicy = Readonly<{
  cancellableStatuses: readonly OrderStatus[];
  policyVersion: string;
}>;

/** What the approval steps see. Same policyVersion as the refund rules (one file, one version). */
export type ApprovalPolicy = Readonly<z.infer<typeof ApprovalRulesSchema> & { policyVersion: string }>;

/** Store settings for the adapter (not business rules: the policy never sees them). */
export type StoreSettings = Readonly<z.infer<typeof StoreSettingsSchema>>;

export type LoadedPolicy = Readonly<{
  refund: RefundPolicy;
  approval: ApprovalPolicy;
  cancel: CancelPolicy;
  store: StoreSettings;
}>;

export type ShopifyStoreSettings = Readonly<z.infer<typeof ShopifyStoreSettingsSchema>>;

/** Shopify: same refund rules, no cancel rules (cancel_order is off), store settings without WooCommerce fields. */
export type ShopifyLoadedPolicy = Readonly<{
  refund: RefundPolicy;
  approval: ApprovalPolicy;
  cancel: null;
  store: ShopifyStoreSettings;
}>;

/** The policy of the configured platform. */
export type PlatformPolicy =
  | Readonly<{ platform: 'woocommerce'; policy: LoadedPolicy }>
  | Readonly<{ platform: 'shopify'; policy: ShopifyLoadedPolicy }>;

export class PolicyFileError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid policy file:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'PolicyFileError';
  }
}

/** The parsed JSON and the version (label + "+" + 12 hex of the file's sha256). Throws PolicyFileError. */
function readPolicyText<T extends { policyVersion: string }>(
  text: string,
  schema: z.ZodType<T>,
): { data: T; version: string } {
  // Same file on Windows (CRLF, BOM) and Linux (LF) = same version.
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  let json: unknown;
  try {
    json = JSON.parse(normalized);
  } catch {
    throw new PolicyFileError(['the file is not valid JSON']);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new PolicyFileError(
      parsed.error.issues.map((issue) => `${issue.path.join('.') || '(top level)'}: ${issue.message}`),
    );
  }
  // The hash changes with every edit, so an audit row can't point to rules that were changed
  // without a new label.
  const hash = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
  return { data: parsed.data, version: `${parsed.data.policyVersion}+${hash}` };
}

function freezeRefund(refund: z.infer<typeof RefundRulesSchema>, version: string): RefundPolicy {
  return Object.freeze({
    ...refund,
    refundableStatuses: Object.freeze([...refund.refundableStatuses]),
    policyVersion: version,
  });
}

function freezeApproval(approval: z.infer<typeof ApprovalRulesSchema>, version: string): ApprovalPolicy {
  return Object.freeze({ ...approval, policyVersion: version });
}

/** Checks the text of a policy file and returns frozen rules. Throws PolicyFileError. */
export function parsePolicyFile(text: string): LoadedPolicy {
  const { data, version } = readPolicyText(text, PolicyFileSchema);
  const { refund, approval, cancel, store } = data;
  return Object.freeze({
    refund: freezeRefund(refund, version),
    approval: freezeApproval(approval, version),
    cancel: Object.freeze({
      cancellableStatuses: Object.freeze([...cancel.cancellableStatuses]),
      policyVersion: version,
    }),
    store: Object.freeze({ ...store }),
  });
}

/** Same checks for a Shopify policy file (no cancel section). Throws PolicyFileError. */
export function parseShopifyPolicyFile(text: string): ShopifyLoadedPolicy {
  const { data, version } = readPolicyText(text, ShopifyPolicyFileSchema);
  return Object.freeze({
    refund: freezeRefund(data.refund, version),
    approval: freezeApproval(data.approval, version),
    cancel: null,
    store: Object.freeze({ ...data.store }),
  });
}

function readPolicyFileText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new PolicyFileError([`cannot read the policy file at ${path}`]);
  }
}

/** Reads and checks the (WooCommerce) policy file. Throws PolicyFileError if it is missing or invalid. */
export function loadPolicy(path: string = DEFAULT_POLICY_PATH): LoadedPolicy {
  return parsePolicyFile(readPolicyFileText(path));
}

/** Reads and checks the policy file of this platform. Throws PolicyFileError if it is missing or invalid. */
export function loadPlatformPolicy(
  platform: StorePlatform,
  path: string = POLICY_FILES[platform].path,
): PlatformPolicy {
  const text = readPolicyFileText(path);
  return platform === 'woocommerce'
    ? Object.freeze({ platform, policy: parsePolicyFile(text) })
    : Object.freeze({ platform, policy: parseShopifyPolicyFile(text) });
}