// Rules for the two Shopify Dev Dashboard apps (client credentials grant). Pure functions (no .env,
// no network), unit-tested. Messages name the variable and the rule, never a value (secrets).
// Used by src/config.ts (STORE_PLATFORM=shopify) and src/scripts/set-shopify-keys.ts.

export type ShopifyApp = 'read' | 'write';
export type ShopifyClient = { clientId: string; clientSecret: string };
export type ShopifyCredentials = { shop: string; read: ShopifyClient | null; write: ShopifyClient | null };

export const SHOP_VAR = 'SHOPIFY_SHOP';
export const CLIENT_VARS: Record<ShopifyApp, { id: string; secret: string }> = {
  read: { id: 'SHOPIFY_READ_CLIENT_ID', secret: 'SHOPIFY_READ_CLIENT_SECRET' },
  write: { id: 'SHOPIFY_WRITE_CLIENT_ID', secret: 'SHOPIFY_WRITE_CLIENT_SECRET' },
};

// The shop's subdomain: "lumio-gateway-demo" for lumio-gateway-demo.myshopify.com.
const SHOP = /^[a-z0-9][a-z0-9-]{0,59}$/;
// The Dev Dashboard shows the client ID as 32 characters 0-9 a-f.
const CLIENT_ID = /^[0-9a-f]{32}$/;
// Shopify does not document the secret's format, so only what a .env line can hold safely is checked.
const CLIENT_SECRET = /^[A-Za-z0-9._-]{16,256}$/;
const MYSHOPIFY_SUFFIX = '.myshopify.com';

// Accepts the full domain too: "lumio-gateway-demo.myshopify.com" -> "lumio-gateway-demo".
export function normalizeShop(value: string): string {
  const trimmed = value.trim().toLowerCase();
  return trimmed.endsWith(MYSHOPIFY_SUFFIX) ? trimmed.slice(0, -MYSHOPIFY_SUFFIX.length) : trimmed;
}

// Returns null when the value is a usable shop subdomain, otherwise what is wrong with it.
export function describeShopProblem(value: string): string | null {
  if (value.length === 0) {
    return 'nothing was entered';
  }
  if (!SHOP.test(value)) {
    return 'expected only the shop name before .myshopify.com (a-z, 0-9 and -, e.g. lumio-gateway-demo)';
  }
  return null;
}

export function describeClientIdProblem(value: string): string | null {
  if (value.length === 0) {
    return 'nothing was entered';
  }
  if (!CLIENT_ID.test(value)) {
    return `expected 32 characters 0-9 a-f, as shown in the Dev Dashboard (got ${value.length} characters)`;
  }
  return null;
}

export function describeClientSecretProblem(value: string, clientId: string): string | null {
  if (value.length === 0) {
    return 'nothing was entered';
  }
  if (value === clientId) {
    return 'this is the client ID, not the client secret';
  }
  if (!CLIENT_SECRET.test(value)) {
    return `expected 16 to 256 characters A-Z, a-z, 0-9, ".", "_" or "-" (got ${value.length} characters)`;
  }
  return null;
}

// Only shown by the status command. Not enforced: the prefix is not in Shopify's documentation.
export function hasKnownSecretPrefix(value: string): boolean {
  return value.startsWith('shpss_');
}

export type ShopifyCredentialsResult =
  | { ok: true; credentials: ShopifyCredentials | null }
  | { ok: false; problems: string[] };

// The Shopify settings from the environment.
//   all empty or missing        -> ok, credentials: null (no Shopify store configured)
//   shop + zero, one or two apps -> ok (an app is null until both of its values are set)
//   anything else               -> not ok, with one line per problem
export function resolveShopifyCredentials(env: Record<string, string | undefined>): ShopifyCredentialsResult {
  const shop = env[SHOP_VAR] ?? '';
  const problems: string[] = [];
  const read = resolveClient(env, 'read', problems);
  const write = resolveClient(env, 'write', problems);
  const anyApp = hasAnyValue(env, 'read') || hasAnyValue(env, 'write');

  if (shop === '' && !anyApp) {
    return { ok: true, credentials: null };
  }
  if (shop === '') {
    problems.unshift(`${SHOP_VAR}: empty, but a Shopify app is set`);
  } else if (describeShopProblem(shop) !== null) {
    problems.unshift(`${SHOP_VAR}: ${describeShopProblem(shop)}`);
  }
  if (read !== null && write !== null) {
    if (read.clientId === write.clientId) {
      problems.push(`${CLIENT_VARS.write.id}: is the same as ${CLIENT_VARS.read.id} (two different apps are needed)`);
    }
    if (read.clientSecret === write.clientSecret) {
      problems.push(`${CLIENT_VARS.write.secret}: is the same as ${CLIENT_VARS.read.secret}`);
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, credentials: { shop, read, write } };
}

function hasAnyValue(env: Record<string, string | undefined>, app: ShopifyApp): boolean {
  return (env[CLIENT_VARS[app].id] ?? '') !== '' || (env[CLIENT_VARS[app].secret] ?? '') !== '';
}

// One app: both values or neither. Adds its problems to the list; returns the pair only when it is valid.
function resolveClient(
  env: Record<string, string | undefined>,
  app: ShopifyApp,
  problems: string[],
): ShopifyClient | null {
  const names = CLIENT_VARS[app];
  const clientId = env[names.id] ?? '';
  const clientSecret = env[names.secret] ?? '';
  if (clientId === '' && clientSecret === '') {
    return null;
  }
  const before = problems.length;
  if (clientId === '') {
    problems.push(`${names.id}: empty, but ${names.secret} is set (set both or neither)`);
  } else if (describeClientIdProblem(clientId) !== null) {
    problems.push(`${names.id}: ${describeClientIdProblem(clientId)}`);
  }
  if (clientSecret === '') {
    problems.push(`${names.secret}: empty, but ${names.id} is set (set both or neither)`);
  } else if (describeClientSecretProblem(clientSecret, clientId) !== null) {
    problems.push(`${names.secret}: ${describeClientSecretProblem(clientSecret, clientId)}`);
  }
  return problems.length === before ? { clientId, clientSecret } : null;
}