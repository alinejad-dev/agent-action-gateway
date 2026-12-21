// Stores the Slack settings of the approval process in .env (admin tool, never imported by the server).
//   npm run slack-keys:status        -> read-only: what is in .env, and does it look right? (no network)
//   npm run slack-keys:set-app       -> asks for the app-level token (xapp-, hidden input), writes .env
//   npm run slack-keys:set-bot       -> asks for the bot token (xoxb-, hidden input), writes .env
//   npm run slack-keys:set-approval  -> asks for the channel ID and the approvers' member IDs (shown after Enter)
//   npm run slack-keys:check         -> read-only live check of both tokens; nothing is posted to Slack
// A token is never printed, never passed on a command line (shell history) and never typed into an
// editor. Only its length is shown. Channel and member IDs are not secrets and are shown.
// If a token leaks: revoke it in the Slack app settings, create a new one, run set-app / set-bot again.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALL_SLACK_VARS,
  APPROVERS_VAR,
  CHANNEL_VAR,
  describeApproverIdsProblem,
  describeChannelProblem,
  describeTokenProblem,
  formatApproverIds,
  missingForApprovals,
  normalizeApproverIds,
  resolveSlackSettings,
  type SlackToken,
  TOKEN_VARS,
} from '../slack/keys.js';
import { checkAppToken, checkBotToken } from '../slack/tokenCheck.js';
import { writeFileAtomically } from './atomicWrite.js';
import { upsertEnvValues } from './envFile.js';
import { canPromptSecret, promptSecret, PromptCancelled } from './promptSecret.js';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const envPath = resolve(projectRoot, '.env');

const PROMPT_ATTEMPTS = 3;
const NOT_SERVER = 'Note: the MCP server never reads these values; only the approval process (npm run approvals) does.';

class ScriptError extends Error {}

// ---------- 1. Arguments and the .env file ----------

const MODES = ['status', 'set-app', 'set-bot', 'set-approval', 'check'] as const;
type Mode = (typeof MODES)[number];
const mode = process.argv[2];
if (!MODES.includes(mode as Mode)) {
  console.error(`Usage: tsx src/scripts/set-slack-keys.ts <${MODES.join('|')}>`);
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
  upsertEnvValues(envText, Object.fromEntries(ALL_SLACK_VARS.map((name) => [name, 'placeholder'])));
}

// How many lines of the text set this variable (plain "NAME=" spelling at the start of a line).
function countLines(envText: string, name: string): number {
  return envText.split(/\r?\n/).filter((line) => line.startsWith(`${name}=`)).length;
}

// The values the approval process will see: same parser (process.loadEnvFile) as src/config.ts.
function loadValues(): Record<string, string | undefined> {
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
  return process.env;
}

// ---------- 2. Status (no network) ----------

function showStatus(): void {
  checkLines(readEnvFile());
  const env = loadValues();
  for (const kind of ['app', 'bot'] as const) {
    const value = env[TOKEN_VARS[kind]] ?? '';
    const problem = describeTokenProblem(kind, value);
    const ok = `set (${value.length} characters, format ok)`;
    console.log(`${TOKEN_VARS[kind]}: ${value === '' ? 'not set' : problem ? `set, but ${problem}` : ok}`);
  }
  const channel = env[CHANNEL_VAR] ?? '';
  const channelProblem = describeChannelProblem(channel);
  const channelText = channel === '' ? 'not set' : channelProblem ? `set, but ${channelProblem}` : channel;
  console.log(`${CHANNEL_VAR}: ${channelText}`);
  const approvers = env[APPROVERS_VAR] ?? '';
  const ids = normalizeApproverIds(approvers);
  const approversProblem = describeApproverIdsProblem(ids);
  const approversText =
    approvers === ''
      ? 'not set'
      : approversProblem
        ? `set, but ${approversProblem}`
        : describePeople(ids);
  console.log(`${APPROVERS_VAR}: ${approversText}`);

  const result = resolveSlackSettings(env);
  if (!result.ok) {
    console.log('Problems:');
    for (const problem of result.problems) {
      console.log(`  - ${problem}`);
    }
    console.log('Result: NOT valid. Run the matching "npm run slack-keys:set-..." command again.');
    process.exitCode = 1;
    return;
  }
  const missing = missingForApprovals(result.settings);
  console.log(
    missing.length === 0
      ? 'Result: ok. Complete for the approval process.'
      : `Result: ok so far. Still missing for the approval process: ${missing.join(', ')}.`,
  );
  console.log(NOT_SERVER);
}

// ---------- 3. Set values ----------

// Asks until the value looks right (a few attempts). Hidden input; with "show" the accepted value
// is shown after Enter (only for values that are not secrets).
async function ask(
  label: string,
  check: (value: string) => string | null,
  show: ((value: string) => string) | null,
): Promise<string> {
  for (let attempt = 1; attempt <= PROMPT_ATTEMPTS; attempt++) {
    const value = await promptSecret(`${label} (${show ? 'shown after Enter' : 'hidden'}): `);
    const problem = check(value);
    if (!problem) {
      console.log(show ? `  ok: ${show(value)}` : `  ok: ${value.length} characters`);
      return value;
    }
    console.log(`  Not accepted: ${problem}.`);
  }
  throw new ScriptError(`No valid value after ${PROMPT_ATTEMPTS} attempts. Nothing was changed.`);
}

// Everything that can fail without asking comes first. Returns the current .env text.
function prepareWrite(): string {
  if (!canPromptSecret()) {
    throw new ScriptError('This command needs an interactive terminal (no pipes or redirects). Nothing was changed.');
  }
  const envText = readEnvFile();
  checkLines(envText);
  return envText;
}

// Writes the values, reads the file back and reports each line (tokens only by length).
function writeValues(envText: string, values: Record<string, string>, secret: Set<string>): void {
  const had = Object.fromEntries(Object.keys(values).map((name) => [name, countLines(envText, name) === 1]));
  try {
    writeFileAtomically(envPath, upsertEnvValues(envText, values));
  } catch (error) {
    throw new ScriptError(`Could not write .env (${describe(error)}). Nothing was changed.`);
  }
  const written = readEnvFile();
  if (Object.keys(values).some((name) => countLines(written, name) !== 1)) {
    throw new ScriptError('.env was written, but the lines were not found when reading it back.');
  }
  for (const [name, value] of Object.entries(values)) {
    const shown = secret.has(name) ? `<${value.length} characters, not shown>` : value;
    console.log(`.env updated: ${name}=${shown} (${had[name] ? 'line replaced' : 'line added'})`);
  }
}

const TOKEN_HELP: Record<SlackToken, string[]> = {
  app: [
    'Enter the app-level token of the Slack app "Action Gateway (approvals)"',
    '(api.slack.com/apps -> the app -> Basic Information -> App-Level Tokens; scope connections:write).',
    'It starts with xapp-.',
  ],
  bot: [
    'Enter the bot token of the Slack app "Action Gateway (approvals)"',
    '(api.slack.com/apps -> the app -> OAuth & Permissions -> Bot User OAuth Token).',
    'It starts with xoxb-.',
  ],
};

async function setToken(kind: SlackToken): Promise<void> {
  const envText = prepareWrite();
  for (const line of TOKEN_HELP[kind]) {
    console.log(line);
  }
  console.log('What you paste is not shown, only how many characters arrived. Paste, check the count,');
  console.log('then press Enter. Ctrl+C cancels without changing anything.');
  const token = await ask('Token', (value) => describeTokenProblem(kind, value), null);
  writeValues(envText, { [TOKEN_VARS[kind]]: token }, new Set([TOKEN_VARS[kind]]));
  console.log('Now clear the clipboard, then run: npm run slack-keys:status');
}

async function setApproval(): Promise<void> {
  const envText = prepareWrite();
  console.log('Channel ID of the approval channel: in Slack open the channel, click its name at the top;');
  console.log('the ID (C...) is at the bottom of the About tab. Not the name (#...).');
  console.log('Ctrl+C cancels without changing anything.');
  const channel = await ask('Channel ID', describeChannelProblem, (value) => value);
  console.log('Member IDs of the people allowed to approve (U...): in Slack click the profile -> the');
  console.log('three dots -> Copy member ID. Several people: separate with commas.');
  const ids = normalizeApproverIds(
    await ask(
      'Member IDs',
      (value) => describeApproverIdsProblem(normalizeApproverIds(value)),
      (value) => describePeople(normalizeApproverIds(value)),
    ),
  );
  writeValues(envText, { [CHANNEL_VAR]: channel, [APPROVERS_VAR]: formatApproverIds(ids) }, new Set());
  console.log('Now run: npm run slack-keys:status');
}

// ---------- 4. Live check (read-only, nothing is posted) ----------

async function check(): Promise<void> {
  checkLines(readEnvFile());
  const result = resolveSlackSettings(loadValues());
  if (!result.ok) {
    throw new ScriptError('.env has invalid Slack values. Run "npm run slack-keys:status" to see which.');
  }
  const { appToken, botToken } = result.settings;
  console.log('Live check of the Slack tokens (read-only, nothing is posted to Slack).');
  let failed = false;

  if (botToken === null) {
    console.log(`${TOKEN_VARS.bot}: not set, skipped`);
  } else {
    const bot = await checkBotToken(botToken);
    if (bot.ok) {
      console.log(`${TOKEN_VARS.bot}: ok (auth.test) - workspace "${bot.team}" ${bot.teamId}`);
      console.log(`  bot user ${bot.botUserId}, bot ${bot.botId}`);
    } else {
      console.log(`${TOKEN_VARS.bot}: FAILED (auth.test) - ${bot.error}`);
      failed = true;
    }
  }

  if (appToken === null) {
    console.log(`${TOKEN_VARS.app}: not set, skipped`);
  } else {
    const app = await checkAppToken(appToken);
    if (app.ok) {
      console.log(`${TOKEN_VARS.app}: ok (apps.connections.open; the one-time URL is not shown and expires unused)`);
    } else {
      console.log(`${TOKEN_VARS.app}: FAILED (apps.connections.open) - ${app.error}`);
      failed = true;
    }
  }

  if (failed) {
    console.log('Result: NOT ok (see above). A revoked or wrong token: create a new one, then set-app / set-bot.');
    process.exitCode = 1;
  } else if (appToken === null && botToken === null) {
    console.log('Result: no token set yet.');
  } else {
    console.log('Result: ok.');
  }
}

function describePeople(ids: string[]): string {
  return `${formatApproverIds(ids)} (${ids.length} ${ids.length === 1 ? 'person' : 'people'})`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  if (mode === 'status') {
    showStatus();
  } else if (mode === 'set-app' || mode === 'set-bot') {
    await setToken(mode === 'set-app' ? 'app' : 'bot');
  } else if (mode === 'set-approval') {
    await setApproval();
  } else {
    await check();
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