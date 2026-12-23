# Database design

Status: schema `001_init.sql` applied on Nov 11, 2026. Since Nov 13, 2026 the server connects
as the restricted role `gateway_app`. Both action tools (`request_refund`, `cancel_order`) and the two operator
scripts (`requests:cancel-pending`, `requests:reconcile`) run on this schema.
Updated Dec 13, 2026: `002_human_approval.sql` applied. It adds the database side of human approval (statuses
`approved` / `denied` / `expired`, a separate role `gateway_approver`, two audit event types) and fixes the
`search_path` of both trigger functions. `npm run db:selftest` passes on the live database (43 checks).
Since Dec 18, 2026 the approval process (`npm run approvals`, Slack, role `gateway_approver`) uses it; it ran live
for the first time on Dec 20, 2026 (one denial, one approved refund on the WooCommerce test store), and on Dec 23, 2026
on a Shopify dev store (the same two cases). Since version 0.3.0 a click must also come from the message
saved with the request.

The gateway stores two things in Postgres (Supabase, Frankfurt):

- `gateway.action_requests`: one row per action request (a refund or a cancel). Holds the state and acts as the lock.
- `gateway.audit_log`: append-only record of every decision, execution, approval and refused call.

The store read tools (`get_order`, `search_orders`) do not touch the database. `get_action_status` reads one request row
by store id and idempotency key, as `gateway_app`, and writes nothing (no audit row).
If the database is down, actions fail closed and reads keep working.

## Decisions

| # | Decision | Why |
|---|---|---|
| 1 | Private schema `gateway`, not `public` | In this project, `postgres` has default privileges in `public` that grant new tables to `anon` and `authenticated`. A new schema has no such defaults. |
| 2 | Plain SQL files in `migrations/` + a small runner (`src/scripts/migrate.ts`), forward-only, tracked in `gateway.schema_migrations` | No extra dependency; every line is reviewable. |
| 3 | Runtime role `gateway_app` (DML only, no DDL). `postgres` only runs admin scripts, and its password is not in `.env` | The running server never holds admin credentials. |
| 4 | RLS enabled explicitly in the migration, with policies only for `gateway_app` | The project's `ensure_rls` trigger only covers `public` (see findings). Grants are the main control; RLS is a second layer. |
| 5 | Two idempotency guards: client key (`UNIQUE (store_id, idempotency_key)`) and one open request per order (partial unique index) | An agent may retry with a new key; the per-order guard is the real protection. |
| 6 | Claim first, then live re-fetch, then policy, then execute | Re-fetching before taking the lock lets a second request act on stale data. |
| 7 | `gateway_app` may update only the result columns (`status`, `decision`, `reason_code`, `policy_version`, `store_refund_id`; since `002` also `expires_at`), and only on open rows | Who, what and how much are fixed at claim time. Finished rows cannot be changed by the app. |
| 8 | Status changes are checked by a trigger | A finished request can never be reopened, not even by the admin by mistake. |
| 9 | The app password is generated and hashed on the admin's machine; the database only receives a SCRAM-SHA-256 verifier (`src/scripts/set-app-password.ts`) | A plain `ALTER ROLE ... PASSWORD` can end up in query history and statistics. This is what `psql \password` does. |
| 10 | The permissions are proven by a self-test that runs as the app and rolls everything back (`src/scripts/selftest-db.ts`) | Least privilege is checked on the live database, not only read from the migration file. |
| 11 | (`002`) A person's decision is a separate role, `gateway_approver`, used only by the approval process. The trigger refuses `approved` / `denied` for every other role, also for `gateway_app` | The server has no approve tool; if its code ever tried, the database would still refuse. |
| 12 | (`002`) Approval rules in the trigger, not only in code: approve or deny only before `expires_at`, expire only after it; `expires_at`, `approver` and the message reference are written once; the decision time comes from the database clock | A second click, a late click or a changed value cannot pass, whatever the process does. |

## Request flow

The same steps for a refund (`src/actions/refundFlow.ts`) and a cancel (`src/actions/cancelFlow.ts`):

1. Validate input (zod, strict: no free text).
2. Claim: insert into `action_requests` with status `in_progress` (autocommit). A unique violation means a duplicate or an already open request -> replay or refuse.
   Refund only: if a person denied a refund for this order within the cooldown (`approval.deniedCooldownDays`, 7 days, database clock), the row ends `rejected` / `PREVIOUSLY_DENIED` with its `decision` row (`detail.step = "denied-check"`), before the store is read. Any amount, no Slack message.
3. Re-fetch the order live from the store (read-only key, no transaction).
4. Evaluate the policy -> update the row with the decision and write a `decision` row to `audit_log`, in one transaction. A failed read is saved the same way (`ORDER_NOT_FOUND` or `STORE_UNAVAILABLE`). `NEEDS_APPROVAL` also sets `expires_at` (database clock, `approval.expiresAfterMinutes`) in the same update.
5. Only for `AUTO_APPROVE`, and only after step 4 is committed: the store call (no DB transaction stays open during HTTP).
6. Update the status from the store's answer -> write an `execution` row to `audit_log`, in one transaction.
7. Build the answer from the stored row only.

Rules for the application code that follow from the schema:

- Unique violation (`23505`) on claim: the row stored under `(store_id, idempotency_key)` decides, not which constraint Postgres reported. Same `request_hash` -> replay the stored result (a `replay` audit row). Other hash -> `IDEMPOTENCY_KEY_REUSED` (also when the key was used for the other action). No row under the key -> another request for this order is open -> `REFUND_PENDING` / `CANCEL_PENDING`. For a refund, `IDEMPOTENCY_KEY_REUSED` and `REFUND_PENDING` write a `refusal` row on the request that blocked the call (neither the new key nor its amount is written); if the blocking request finished in the meantime there is no row to point to and nothing is audited. The cancel refusals are not audited yet.
- Every step is `UPDATE ... WHERE id = $1 AND status = <expected>`. An update that changes 0 rows is an error: the row is finished (hidden by RLS), changed in between, or missing. The cancel steps also require `action = 'cancel'` and the store id, so they can never change a refund row.
- If saving fails after the store has answered, the row stays `in_progress` and the order locked; nothing is retried (one `CRITICAL` stderr line with the request id).
- Audit rows need a request row (foreign key), so input that fails validation before the claim is not audited.

## Tables

### `gateway.action_requests` (mutable state)

| Column | Notes |
|---|---|
| `id uuid` | Our id; also stored with the store refund for reconciliation (WooCommerce: `meta_data`; Shopify: the refund note) |
| `store_id`, `action`, `order_id text` | `order_id` is the store's numeric order id as text (Shopify ids have 14 digits; the tools accept up to 2^53 - 1) |
| `idempotency_key`, `request_hash` | Same key with different parameters -> error |
| `amount_cents integer`, `currency` | `CHECK (amount_cents > 0)`; a refund must have both (`refund_has_amount`). A cancel row has neither |
| `status` | `in_progress`, `rejected`, `pending_approval`, `succeeded`, `failed`, `unknown`, `cancelled`; since `002` also `approved`, `denied`, `expired` (written by the approval process) |
| `decision`, `reason_code`, `policy_version`, `store_refund_id`, `actor` | Policy and execution result. `store_refund_id` is always null for a cancel. `actor` is set at claim time only: `stdio` / `http` |
| `created_at`, `updated_at timestamptz` | Database clock, not app clock |
| `expires_at timestamptz` (`002`) | Set once, when a request starts waiting for a person; must lie in the future. A request without it can be neither approved nor expired (only cancelled by the operator) |
| `approver`, `approval_decided_at` (`002`) | The approver's Slack user ID (an ID, never a name), set only together with `approved` / `denied`. The time is set by the trigger for `approved` / `denied` / `expired` and cannot be written directly |
| `slack_channel`, `slack_message_ts` (`002`) | Where the approval message was posted, so it can be updated later. Set once, as a pair, by the approval process right after posting. A decision only counts if the click came from exactly this message |

Open statuses (`in_progress`, `pending_approval`, `approved`, `unknown`) hold the per-order lock (`approved`: the refund is not sent yet). The lock covers both
actions: an open refund blocks a cancel of the same order, and the reverse.
`unknown` means the store did not confirm the action; it is never retried, and it stays locked until
`npm run requests:reconcile` settles it from what the store shows (at least 15 minutes later).

Allowed status changes (everything else is rejected by the trigger):

| From | To |
|---|---|
| `in_progress` | `rejected`, `pending_approval`, `succeeded`, `failed`, `unknown` (the flows; `succeeded` / `failed` also by `requests:reconcile`) |
| `pending_approval` | `cancelled` (`requests:cancel-pending`); since `002` also `approved`, `denied` (only `gateway_approver`, only before `expires_at`) and `expired` (only after `expires_at`) |
| `approved` (`002`) | `rejected` (the live re-check after approval refuses), `succeeded`, `failed`, `unknown` (the approval process); `succeeded` / `failed` also by `requests:reconcile` |
| `unknown` | `succeeded`, `failed` (`requests:reconcile`) |

The approval process (`src/approvals/`, its SQL in `src/db/approvals.ts`) makes the `002` transitions as `gateway_approver`. A decision is one conditional `UPDATE`: the request is still `pending_approval`, `expires_at` lies in the future, and `slack_channel` / `slack_message_ts` are those of the clicked message. So a click with another request's id, from an older copy, or before the message is saved changes no row. This last condition is in the process's SQL, not in the trigger. After an approval it reads the order again and runs the current policy before the refund is sent; the refund carries the request id, like the flow's (Shopify: also as its idempotency key). If it stops before the result is saved, the row stays `approved` and `requests:reconcile` settles it after 15 minutes.

Status and decision must agree: `rejected` needs `REJECT`, `pending_approval` needs `NEEDS_APPROVAL`,
`succeeded`/`unknown` need `AUTO_APPROVE` or `NEEDS_APPROVAL` (so a request stopped before its decision can
only end as `failed`, reason `INTERRUPTED`). `approved` / `denied` / `expired` need `NEEDS_APPROVAL`, and `approved` /
`denied` need an `approver`. A cancel never uses `NEEDS_APPROVAL` yet.

All of these were measured as `gateway_app` before the code was written (the cancel rows and the
reconcile transitions included); they are covered by the integration tests.

### `gateway.audit_log` (append-only)

| Column | Notes |
|---|---|
| `id bigint identity`, `occurred_at timestamptz` | |
| `request_id uuid` | FK to `action_requests` |
| `event_type` | `decision`, `execution`, `replay`; since `002` also `approval`, `refusal` (see the table below) |
| `tool`, `store_id`, `order_id`, `amount_cents`, `decision`, `reason_code`, `policy_version`, `outcome`, `store_refund_id`, `actor` | Copied from the request row inside the same transaction (`INSERT ... SELECT`), so each row stands on its own. `tool` is `request_refund` or `cancel_order` |
| `detail jsonb` | For a decision: the order snapshot the policy saw (status, paid, currency, total and refunded cents, `deliveredOn`), plus `today` for a refund. No customer PII |

| Event | `outcome` | `actor` | Written by |
|---|---|---|---|
| `decision` | null | `stdio` / `http` | The flow: the policy's decision, or a failed read (`detail.step = "read"`) |
| `decision` | `cancelled` | `script:cancel-pending` | `requests:cancel-pending` (`detail.step = "cancel-pending"`) |
| `execution` | `created` / `cancelled` / `rejected:<CODE>` / `unknown` | `stdio` / `http` | The flow, after the store call |
| `execution` | `reconciled:found` / `reconciled:absent` / `reconciled:interrupted` | `script:reconcile` | `requests:reconcile` (`detail`: `step`, `from`; `storeAmountCents` for a found refund, `storeStatus` for a cancel) |
| `replay` | the stored status | `stdio` / `http` | A call with the same key and the same values |
| `approval` (`002`) | `approved` / `denied` | `slack:<member ID>` | The approval process, in the same transaction as the decision (`detail`: channel and message) |
| `approval` (`002`) | `expired` | `approvals` | The approval process, after `expires_at` |
| `decision` / `execution` | as above | `approvals` | The approval process after an approval: the fresh check (`detail.step = "approved-recheck"`, or `"approved-read"` when the order could not be read) and the store call |
| `execution` | `reconciled:found` / `reconciled:absent` | `script:reconcile` | `requests:reconcile` for an `approved` row (`detail.from = "approved"`) |
| `refusal` (`002`) | `IDEMPOTENCY_KEY_REUSED` / `REFUND_PENDING` | `stdio` / `http` | The refund flow: a call refused before it got a row of its own; `request_id` is the row that blocked it, `detail.requestedOrderId` the order asked for |
| `refusal` (`002`) | `NOT_APPROVER` | `slack:<member ID>` | The approval process: a click by someone who is not on the approver list. Nothing changes |

`gateway_app` cannot write the `approval` event (RLS).

Append-only in three layers: `gateway_app` gets only `INSERT, SELECT`; RLS has no update/delete policy; a trigger rejects `UPDATE`/`DELETE`, plus a statement-level trigger for `TRUNCATE` (row triggers do not fire on TRUNCATE).

## Roles and credentials

| Role | Used by | Can do | Credentials |
|---|---|---|---|
| `gateway_app` | the server (`.env`: `DB_USER`, `DB_PASSWORD`) | `SELECT`, `INSERT` on both tables; limited `UPDATE` on `action_requests`. No delete, no DDL, no access to `schema_migrations`. Connection limit 10 | Random 256-bit password, written to `.env` by the rotate script. Never shown on screen |
| `gateway_approver` (`002`) | the approval process (`.env`: `DB_APPROVER_USER`, `DB_APPROVER_PASSWORD`) | `SELECT` on both tables, `INSERT` on `audit_log`, limited `UPDATE` on `action_requests` (status, result, approver, message reference) for rows in `pending_approval` / `approved`. Cannot create requests, delete, or run DDL. Connection limit 5; the process uses a pool of at most 4 | Random 256-bit password, written to `.env` by `npm run app-password:rotate-approver` (SCRAM verifier only). The MCP server never uses it |
| `postgres` | admin scripts only (`.env.admin`: `DB_ADMIN_USER`, `DB_ADMIN_PASSWORD`) | Owns the schema, runs migrations, sets the app password | `.env.admin` is gitignored and never loaded by the server |

Through Supabase's shared pooler the user names are `<role>.<project-ref>`.

## Operations

| Command | What it does |
|---|---|
| `npm run migrate:status` | Read-only: applied and pending migrations |
| `npm run migrate:apply` | Applies pending migrations in one transaction (advisory lock, checksums) |
| `npm run app-password:status` | Read-only: state of `gateway_app` and `gateway_approver`, and whether `.env` is ready for each |
| `npm run app-password:rotate` | New password for `gateway_app`. The role change and the `.env` update happen in one transaction: if `.env` cannot be written, the database change is rolled back. Then it logs in with the new password to prove it works |
| `npm run app-password:rotate-approver` | The same for `gateway_approver` (`DB_APPROVER_USER`, `DB_APPROVER_PASSWORD`) |
| `npm run db:selftest` | Runs as `gateway_app`: happy path plus everything that must be rejected (duplicate key, second open request, audit update/delete/truncate, DDL, privilege escalation), `pending_approval -> cancelled`, a reconcile transition, a cancel row, and since `002` that the app cannot approve, set the approver or the message reference, write an `approval` event, change the expiry or expire early. 43 checks, one transaction, always rolled back. The `gateway_approver` side is covered by the integration tests, not by the self-test |
| `npm run requests:cancel-pending` | Runs as `gateway_app`: lists this store's refund requests in `pending_approval`, asks for `yes`, and sets each to `cancelled` with its audit row in one transaction. Sends nothing to the store |
| `npm run approvals` | The approval process, as `gateway_approver`: posts waiting requests to Slack, records approvals, denials and expiries, and sends approved refunds. One process per store (advisory lock) |
| `npm run requests:reconcile` | Runs as `gateway_app`: lists this store's `unknown` and `in_progress` refund and cancel requests and `approved` refunds, each unchanged for 15 minutes (`updated_at`, database clock), checks each in the store with the read-only key (WooCommerce) or the read app (Shopify), asks for `yes`, and finishes each with its audit row in one transaction. Ambiguous cases are left open and named for a person |

Applied migration files are never edited (the runner compares checksums). A change is a new file (next: `003_*.sql`).
After a rotation, restart the running server. Run the self-test after every migration.

## Findings from the live database (Nov 11-13, 2026)

- Postgres 17.11. `postgres` is not a superuser, but has `CREATEROLE` and `BYPASSRLS`. RLS never applies to `postgres`, so it only matters for `gateway_app`.
- `postgres` default privileges exist for `public` and `storage` only, not for all schemas.
- Event trigger `ensure_rls` (function `public.rls_auto_enable`, owner `postgres`) enables RLS only for tables in `public`. Errors inside it are logged, not raised. We do not rely on it.
- `pg_net` and `pg_cron` are not installed.
- A SCRAM verifier built on the client is stored as-is and works through the shared pooler (login check passed on the first attempt).
- `gateway_app` cannot create tables in `gateway` or `public`, cannot read `schema_migrations`, cannot `SET ROLE postgres` (self-test).
- Dec 13: `002` applied in one transaction; self-test 43/43 afterwards; Supabase Security Advisor shows 0 errors and 0 warnings (the two "Function Search Path Mutable" warnings on the trigger functions are gone).

## Known limits

- The table owner (`postgres`) can disable triggers and change rows. The audit log is protected against the app and against mistakes, not against the database admin. No hash chain.
- `actor` is the transport (`stdio` / `http`) or a script name, not a verified identity (single bearer token).
- A role can always change its own password in Postgres. A compromised app could lock itself out (not gain privileges); `npm run app-password:rotate` fixes it.
- Both passwords are on the developer's disk in gitignored files (`.env`, `.env.admin`). There is no secret manager yet.
- The app verifies the pooler's certificate (verify-full). The hop from the pooler to Postgres is inside Supabase and not under our control.
- Shared pooler: after rotating the `gateway_app` password, connections may fail briefly until the pooler refreshes its cached credentials. The rotate script retries the login check a few times for this reason.
- CI has no database, so the self-test is run manually. The SQL avoids Supabase-only features so it can later run in CI against a Postgres container.
- Migrations are forward-only; there are no down migrations.
- `gateway_app` has a connection limit of 10, and each server process uses a pool of at most 5: two processes (stdio and HTTP) at once use all of it.
- A held request (`pending_approval`) locks its order until a person decides in Slack, it expires (24 hours), or an operator cancels it (`npm run requests:cancel-pending`). Requests held before `002` have no `expires_at`, so they can never be approved or expire; they can only be cancelled.
- An `unknown` or interrupted request stays open and locks its order until an operator runs `npm run requests:reconcile`. Requests it cannot settle (two store refunds with one request id, an order that is gone, other `ALERT` cases) stay open; there is no operator tool for them yet, only SQL as the admin.
- A `failed` request can only be tried again with a new idempotency key. A key that got `REFUND_PENDING` / `CANCEL_PENDING` saved nothing, so the same key can later run as a new request.
- For `cancel_order`, a reused key and a request refused because its order is locked leave no audit row yet (a reused key leaves one stderr line). Refunds write a `refusal` row for both.
- An agent that keeps sending new keys can get further automatic refunds on the same order only while the order's total refunds stay within the auto-approve limit, because the limit counts every earlier refund.
- The policy's `timeZone` must be kept equal to the store's time zone by hand; the decision audit stores `today` and `deliveredOn`, not a day count.