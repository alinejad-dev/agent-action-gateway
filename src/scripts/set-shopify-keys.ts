// Stores the Shopify shop name and the client ID + secret of the two Dev Dashboard apps in .env
// without showing them (admin tool, never imported by the server).
//   npm run shopify-keys:status     -> read-only: what is in .env, and does it look right?
//   npm run shopify-keys:set-read   -> asks for the "Action Gateway (read)" app (hidden input), writes .env
//   npm run shopify-keys:set-write  -> the same for the "Action Gateway (write)" app
// The ID and the secret are never printed, never passed on a command line (shell history) and
// never typed into an editor. Only their length is shown. The shop name is not a secret and is shown.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLIENT_VARS,
  describeClientIdProblem,
  describeClientSecretProblem,
  describeShopProblem,
  hasKnownSecretPrefix,
  normalizeShop,
  resolveShopifyCredentials,
  SHOP_VAR,
  type ShopifyApp,
} from '../shopify/keys.js';
import { writeFileAtomically } from './atomicWrite.js';
import { upsertEnvValues } from './envFile.js';
import { canPromptSecret, promptSecret, PromptCancelled } from './promptSecret.js';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const envPath = resolve(projectRoot, '.env');

const PROMPT_ATTEMPTS = 3;
const APP_NAMES: Record<ShopifyApp, string> = { read: 'Action Gateway (read)', write: 'Action Gateway (write)' };
const ALL_VARS = [
  SHOP_VAR,
  CLIENT_VARS.read.id,
  CLIENT_VARS.read.secret,
  CLIENT_VARS.write.id,
  CLIENT_VARS.write.secret,
];

class ScriptError extends Error {}

// ---------- 1. Arguments and the .env file ----------

const mode = process.argv[2];
if (mode !== 'status' && mode !== 'set-read' && mode !== 'set-write') {
  console.error('Usage: tsx src/scripts/set-shopify-keys.ts <status|set-read|set-write>');
  process.exit(1);
}

function readEnvFile(): string {
  try {
    return readFileSync(envPath, 'utf8');
  } catch {
    throw new ScriptError('Cannot read .env in the project root. Copy .env.example to .env first.');
  }
}

// Throws if .env sets one of the variables more than once or in another spelling. Nothing is written.
function checkLines(envText: string): void {
  upsertEnvValues(envText, Object.fromEntries(ALL_VARS.map((name) => [name, 'placeholder'])));
}

// How many lines of the text set this variable (plain "NAME=" spelling at the start of a line).
function countLines(envText: string, name: string): number {
  return envText.split(/\r?\n/).filter((line) => line.startsWith(`${name}=`)).length;
}

// The values the server would see: same parser (process.loadEnvFile) as src/config.ts.
function loadValues(): Record<string, string | undefined> {
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
  return process.env;
}

// ---------- 2. Status ----------

function describeValue(problem: string | null, value: string): string {
  if (value === '') {
    return 'not set';
  }
  return problem ? `set, but ${problem}` : `set (${value.length} characters, format ok)`;
}

function showStatus(): void {
  checkLines(readEnvFile());
  const env = loadValues();
  const shop = env[SHOP_VAR] ?? '';
  const shopProblem = describeShopProblem(shop);
  const shopText = shop === '' ? 'not set' : shopProblem ? `set, but ${shopProblem}` : `${shop}.myshopify.com`;
  console.log(`${SHOP_VAR}: ${shopText}`);
  for (const app of ['read', 'write'] as const) {
    const names = CLIENT_VARS[app];
    const id = env[names.id] ?? '';
    const secret = env[names.secret] ?? '';
    console.log(`${names.id}: ${describeValue(describeClientIdProblem(id), id)}`);
    console.log(`${names.secret}: ${describeValue(describeClientSecretProblem(secret, id), secret)}`);
    if (secret !== '') {
      console.log(`  starts with shpss_: ${hasKnownSecretPrefix(secret) ? 'yes' : 'no'}`);
    }
  }

  const result = resolveShopifyCredentials(env);
  if (!result.ok) {
    console.log('Problems:');
    for (const problem of result.problems) {
      console.log(`  - ${problem}`);
    }
    console.log('Result: NOT valid. Run "npm run shopify-keys:set-read" or "npm run shopify-keys:set-write".');
    process.exitCode = 1;
    return;
  }
  if (result.credentials === null) {
    console.log('Result: no Shopify store configured. Run "npm run shopify-keys:set-read" to add one.');
    return;
  }
  const apps = (['read', 'write'] as const).filter((app) => result.credentials?.[app] !== null);
  console.log(`Result: ok. Apps set: ${apps.length === 0 ? 'none' : apps.join(', ')}.`);
}

// ---------- 3. Set one app ----------

// Asks until the value looks right (a few attempts). Never prints the value.
async function ask(label: string, check: (value: string) => string | null): Promise<string> {
  for (let attempt = 1; attempt <= PROMPT_ATTEMPTS; attempt++) {
    const value = await promptSecret(`${label} (hidden): `);
    const problem = check(value);
    if (!problem) {
      console.log(`  ok: ${value.length} characters`);
      return value;
    }
    console.log(`  Not accepted: ${problem}.`);
  }
  throw new ScriptError(`No valid value after ${PROMPT_ATTEMPTS} attempts. Nothing was changed.`);
}

async function askShop(): Promise<string> {
  for (let attempt = 1; attempt <= PROMPT_ATTEMPTS; attempt++) {
    const shop = normalizeShop(await promptSecret('Shop name, e.g. lumio-gateway-demo (shown after Enter): '));
    const problem = describeShopProblem(shop);
    if (!problem) {
      console.log(`  ok: ${shop}.myshopify.com`);
      return shop;
    }
    console.log(`  Not accepted: ${problem}.`);
  }
  throw new ScriptError(`No valid shop name after ${PROMPT_ATTEMPTS} attempts. Nothing was changed.`);
}

async function setApp(app: ShopifyApp): Promise<void> {
  // Everything that can fail without asking for a secret comes first.
  if (!canPromptSecret()) {
    throw new ScriptError('This command needs an interactive terminal (no pipes or redirects). Nothing was changed.');
  }
  const envText = readEnvFile();
  checkLines(envText);
  const env = loadValues();
  const names = CLIENT_VARS[app];
  const other = CLIENT_VARS[app === 'read' ? 'write' : 'read'];
  const otherId = env[other.id] ?? '';
  const otherSecret = env[other.secret] ?? '';

  const currentShop = env[SHOP_VAR] ?? '';
  let shop: string;
  if (currentShop !== '' && describeShopProblem(currentShop) === null) {
    shop = currentShop;
    console.log(`Shop from .env: ${shop}.myshopify.com`);
  } else {
    shop = await askShop();
  }

  console.log(`Enter the client ID and the client secret of the Dev Dashboard app "${APP_NAMES[app]}"`);
  console.log('(Apps -> the app -> Settings -> Credentials). What you paste is not shown, only how many');
  console.log('characters arrived (a client ID has 32). Paste, check the count, then press Enter.');
  console.log('Ctrl+C cancels without changing anything.');
  const clientId = await ask('Client ID', (value) => {
    if (value !== '' && value === otherId) {
      return `this is the client ID of the other app (${other.id}); each app has its own`;
    }
    return describeClientIdProblem(value);
  });
  const clientSecret = await ask('Client secret', (value) => {
    if (value !== '' && value === otherSecret) {
      return `this is the client secret of the other app (${other.secret}); each app has its own`;
    }
    return describeClientSecretProblem(value, clientId);
  });

  const hadShop = countLines(envText, SHOP_VAR) === 1;
  const hadId = countLines(envText, names.id) === 1;
  const hadSecret = countLines(envText, names.secret) === 1;
  try {
    const values = { [SHOP_VAR]: shop, [names.id]: clientId, [names.secret]: clientSecret };
    const updated = upsertEnvValues(envText, values);
    writeFileAtomically(envPath, updated);
  } catch (error) {
    throw new ScriptError(`Could not write .env (${describe(error)}). Nothing was changed.`);
  }

  // Read the file back: all three lines must be there exactly once.
  const written = readEnvFile();
  if ([SHOP_VAR, names.id, names.secret].some((name) => countLines(written, name) !== 1)) {
    throw new ScriptError('.env was written, but the three lines were not found when reading it back.');
  }
  const how = (had: boolean): string => (had ? 'line replaced' : 'line added');
  console.log(`.env updated: ${SHOP_VAR}=${shop} (${how(hadShop)})`);
  console.log(`.env updated: ${names.id}=<${clientId.length} characters, not shown> (${how(hadId)})`);
  console.log(`.env updated: ${names.secret}=<${clientSecret.length} characters, not shown> (${how(hadSecret)})`);
  console.log('Now clear the clipboard, then run: npm run shopify-keys:status');
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  if (mode === 'status') {
    showStatus();
  } else {
    await setApp(mode === 'set-read' ? 'read' : 'write');
  }
}

main().catch((error: unknown) => {
  if (error instanceof PromptCancelled) {
    console.error('Cancelled. Nothing was changed.');
  } else {
    console.error(`Failed: ${describe(error)}`);
  }
  process.exitCode = 1;
});