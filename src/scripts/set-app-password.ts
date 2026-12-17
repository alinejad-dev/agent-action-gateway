// Sets (or rotates) the database password of one of the two login roles (admin tool, never imported by
// the server):
//   gateway_app       the MCP server's role (DB_USER / DB_PASSWORD in .env)
//   gateway_approver  the approval process's role, the only one allowed to approve or deny
//                     (DB_APPROVER_USER / DB_APPROVER_PASSWORD in .env; the MCP server never reads them)
//   npm run app-password:status           -> read-only: shows both roles and whether .env is ready
//   npm run app-password:rotate           -> new random password for gateway_app, .env gets the new login
//   npm run app-password:rotate-approver  -> the same for gateway_approver (adds its two .env lines if missing)
// The plain password is generated here and never leaves this machine: the database only
// receives a SCRAM-SHA-256 verifier (like psql's \password). It is never printed.
// Admin credentials come from .env.admin, which the server never loads.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as z from 'zod/v4';
import { dbConfig } from '../db/dbConfig.js';
import { buildScramVerifier, generatePassword, SCRAM_VERIFIER } from '../db/scram.js';
import { writeFileAtomically } from './atomicWrite.js';
import { replaceEnvValues, upsertEnvValues } from './envFile.js';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const envPath = resolve(projectRoot, '.env');

// The two login roles. Fixed in code, never taken from input (the role name is placed inside the
// SQL statement). linesMustExist: the app's two .env lines must already be there (the server needs
// them anyway); the approver's lines are added on the first rotate.
type RoleSpec = {
  role: 'gateway_app' | 'gateway_approver';
  label: string;
  userVar: string;
  passwordVar: string;
  linesMustExist: boolean;
  rotateCommand: string;
};

const ROLES = {
  app: {
    role: 'gateway_app',
    label: 'App',
    userVar: 'DB_USER',
    passwordVar: 'DB_PASSWORD',
    linesMustExist: true,
    rotateCommand: 'npm run app-password:rotate',
  },
  approver: {
    role: 'gateway_approver',
    label: 'Approver',
    userVar: 'DB_APPROVER_USER',
    passwordVar: 'DB_APPROVER_PASSWORD',
    linesMustExist: false,
    rotateCommand: 'npm run app-password:rotate-approver',
  },
} as const satisfies Record<string, RoleSpec>;

// After a password change the Supabase pooler may reject the new password for a
// few seconds (cached credentials). Few attempts on purpose: many failed logins
// in a row can trip the pooler's circuit breaker.
const LOGIN_ATTEMPTS = 4;
const LOGIN_RETRY_MS = 5_000;

class ScriptError extends Error {}

type RoleRow = { rolcanlogin: boolean; rolconnlimit: number; rolsuper: boolean; rolbypassrls: boolean };

// ---------- 1. Arguments and admin credentials ----------

const mode = process.argv[2];
if (mode !== 'status' && mode !== 'rotate' && mode !== 'rotate-approver') {
  console.error('Usage: tsx src/scripts/set-app-password.ts <status|rotate|rotate-approver>');
  process.exit(1);
}

try {
  process.loadEnvFile(resolve(projectRoot, '.env.admin'));
} catch {
  console.error('Missing .env.admin (admin credentials). See docs/database.md.');
  process.exit(1);
}

const AdminEnvSchema = z.object({
  DB_ADMIN_USER: z.string().min(1),
  DB_ADMIN_PASSWORD: z.string().min(1),
});

const adminParsed = AdminEnvSchema.safeParse(process.env);
if (!adminParsed.success) {
  console.error('Invalid admin configuration. Check your .env.admin file:');
  for (const issue of adminParsed.error.issues) {
    // Only the variable name and the rule, never the value.
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}
const admin = adminParsed.data;

// Supabase's shared pooler wants "<role>.<project-ref>" as the user name.
// Reuse the suffix of the admin user: "postgres.abc" -> "gateway_app.abc" / "gateway_approver.abc".
// A plain "postgres" (direct connection, local Postgres) gives the plain role name.
const dot = admin.DB_ADMIN_USER.indexOf('.');
function loginUser(spec: RoleSpec): string {
  return dot === -1 ? spec.role : `${spec.role}${admin.DB_ADMIN_USER.slice(dot)}`;
}

// ---------- 2. The .env file ----------

function readEnvFile(): string {
  try {
    return readFileSync(envPath, 'utf8');
  } catch {
    throw new ScriptError('Cannot read .env in the project root.');
  }
}

// The .env text with this role's login. Throws (nothing is written) if a line is set more than once or
// in another spelling, and for the app also if one of its two lines is missing.
function withLogin(spec: RoleSpec, envText: string, password: string): string {
  const updates = { [spec.userVar]: loginUser(spec), [spec.passwordVar]: password };
  return spec.linesMustExist ? replaceEnvValues(envText, updates) : upsertEnvValues(envText, updates);
}

// True when .env has a line "<name>=<something>" (call withLogin first: it refuses other spellings).
function hasValue(envText: string, name: string): boolean {
  return envText.split(/\r?\n/).some((line) => line.startsWith(`${name}=`) && line.length > name.length + 1);
}

// ---------- 3. Database ----------

const client = new pg.Client({
  host: dbConfig.host,
  port: dbConfig.port,
  database: dbConfig.database,
  user: admin.DB_ADMIN_USER,
  password: admin.DB_ADMIN_PASSWORD,
  ssl: { ca: dbConfig.ca }, // verify-full, same as the app pool
  application_name: 'gateway-set-app-password',
  connectionTimeoutMillis: 10_000,
  statement_timeout: 30_000,
});

async function readRole(spec: RoleSpec): Promise<RoleRow> {
  const res = await client.query<RoleRow>(
    'select rolcanlogin, rolconnlimit, rolsuper, rolbypassrls from pg_roles where rolname = $1',
    [spec.role],
  );
  const row = res.rows[0];
  if (!row) {
    throw new ScriptError(`Role ${spec.role} does not exist. Run "npm run migrate:apply" first.`);
  }
  if (row.rolsuper || row.rolbypassrls) {
    throw new ScriptError(`Role ${spec.role} is superuser or bypasses RLS. Refusing to give it a login.`);
  }
  return row;
}

function describeRole(row: RoleRow): string {
  return `login ${row.rolcanlogin ? 'enabled' : 'disabled'}, connection limit ${row.rolconnlimit}`;
}

// One login as the role's user with the new password, over the same host and TLS settings.
async function loginOnce(spec: RoleSpec, password: string): Promise<string> {
  const app = new pg.Client({
    host: dbConfig.host,
    port: dbConfig.port,
    database: dbConfig.database,
    user: loginUser(spec),
    password,
    ssl: { ca: dbConfig.ca },
    application_name: 'gateway-set-app-password-check',
    connectionTimeoutMillis: 10_000,
    statement_timeout: 10_000,
  });
  // A failed login can also be reported as an 'error' event; without a listener Node would crash.
  app.on('error', () => {});
  try {
    await app.connect();
    const res = await app.query<{ usr: string }>('select current_user as usr');
    return res.rows[0]?.usr ?? '';
  } finally {
    await app.end().catch(() => {});
  }
}

// Returns true when the login worked as exactly this role. Retries only "wrong password" (28P01), a few times.
async function checkLogin(spec: RoleSpec, password: string): Promise<boolean> {
  for (let attempt = 1; attempt <= LOGIN_ATTEMPTS; attempt++) {
    try {
      const usr = await loginOnce(spec, password);
      if (usr !== spec.role) {
        console.log(`Login check as ${loginUser(spec)}: FAILED (current_user = ${usr}, expected ${spec.role})`);
        return false;
      }
      console.log(`Login check as ${loginUser(spec)}: OK (current_user = ${usr})`);
      return true;
    } catch (error) {
      const code = (error as { code?: string }).code;
      console.log(`Login check ${attempt}/${LOGIN_ATTEMPTS} failed: ${describe(error)}`);
      if (code !== '28P01' || attempt === LOGIN_ATTEMPTS) {
        return false;
      }
      console.log(`  The pooler may still cache the old credentials. Waiting ${LOGIN_RETRY_MS / 1000}s ...`);
      await new Promise((done) => setTimeout(done, LOGIN_RETRY_MS));
    }
  }
  return false;
}

// ---------- 4. The modes ----------

async function showRoleStatus(spec: RoleSpec, envText: string): Promise<void> {
  const role = await readRole(spec);
  const user = loginUser(spec);
  console.log(`Role ${spec.role}: ${describeRole(role)}`);
  console.log(`${spec.label} login user: ${user}`);

  withLogin(spec, envText, 'placeholder'); // Throws if .env is not ready. Nothing is written.
  const lines = `${spec.userVar} and ${spec.passwordVar}`;
  if (!spec.linesMustExist) {
    const missing = [spec.userVar, spec.passwordVar].filter((name) => !hasValue(envText, name));
    if (missing.length === 2) {
      console.log(`.env: ${lines} not set yet.`);
      return;
    }
    if (missing.length === 1) {
      console.log(`.env: ${missing[0]} is not set yet. Run "${spec.rotateCommand}" to write both lines.`);
      return;
    }
  }
  const usesUser = envText.split(/\r?\n/).includes(`${spec.userVar}=${user}`);
  const which = spec.label.toLowerCase();
  console.log(`.env: ${lines} lines found. ${spec.userVar} is ${usesUser ? '' : 'NOT yet '}the ${which} user.`);
}

async function showStatus(): Promise<void> {
  const envText = readEnvFile();
  await showRoleStatus(ROLES.app, envText);
  await showRoleStatus(ROLES.approver, envText);
  console.log(`Run "${ROLES.app.rotateCommand}" (MCP server) or`);
  console.log(`"${ROLES.approver.rotateCommand}" (approval process) to set a new password and update .env.`);
}

async function rotate(spec: RoleSpec): Promise<void> {
  // Everything that can fail without touching the database comes first.
  const envText = readEnvFile();
  withLogin(spec, envText, 'placeholder');
  const role = await readRole(spec);
  console.log(`Role ${spec.role} before: ${describeRole(role)}`);

  const password = generatePassword();
  const verifier = buildScramVerifier(password);
  if (!SCRAM_VERIFIER.test(verifier)) {
    throw new ScriptError('Internal error: verifier has an unexpected format. Nothing was changed.');
  }

  // One transaction: the database only keeps the new password if .env was written too.
  await client.query('BEGIN');
  let envWritten = false;
  try {
    // ALTER ROLE takes no bind parameters. The role name is a constant, and the verifier
    // was just checked against a pattern without quotes or backslashes.
    await client.query(`ALTER ROLE ${spec.role} WITH LOGIN PASSWORD '${verifier}'`);
    writeFileAtomically(envPath, withLogin(spec, envText, password));
    envWritten = true;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (envWritten) {
      throw new ScriptError(
        '.env was updated, but the database did not confirm the change. ' +
          `Run "${spec.rotateCommand}" again.`,
      );
    }
    console.error('Rolled back: the database password and .env were not changed.');
    throw error;
  }
  console.log(`Role ${spec.role}: LOGIN enabled, new password set (only a SCRAM verifier was sent).`);
  const hidden = `<${password.length} characters, not shown>`;
  console.log(`.env updated: ${spec.userVar}=${loginUser(spec)}, ${spec.passwordVar}=${hidden}`);

  const loggedIn = await checkLogin(spec, password);
  if (loggedIn && spec.role === 'gateway_app') {
    console.log('Done. Restart any running server so it uses the new password.');
    console.log('Next: npx tsx src/scripts/check-db.ts');
  } else if (loggedIn) {
    console.log('Done. Only the approval process uses this login; the MCP server never reads it.');
    console.log('Restart a running approval process so it uses the new password.');
  } else if (spec.role === 'gateway_app') {
    console.log('The password is set and saved in .env, but the login check did not pass.');
    console.log('Do NOT rotate again right away. Wait 2 minutes, then run: npx tsx src/scripts/check-db.ts');
    process.exitCode = 1;
  } else {
    console.log('The password is set and saved in .env, but the login check did not pass.');
    console.log(`Do NOT rotate again right away. Wait 2 minutes, then run "${spec.rotateCommand}" once more.`);
    process.exitCode = 1;
  }
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const code = (error as Error & { code?: string }).code;
  return code ? `${error.message} (code ${code})` : error.message;
}

async function main(): Promise<void> {
  console.log(`Connecting to ${dbConfig.host}:${dbConfig.port}/${dbConfig.database} as ${admin.DB_ADMIN_USER} (TLS verify-full)`);
  await client.connect();
  try {
    if (mode === 'status') {
      await showStatus();
    } else {
      await rotate(mode === 'rotate' ? ROLES.app : ROLES.approver);
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(`Failed: ${describe(error)}`);
  process.exitCode = 1;
});