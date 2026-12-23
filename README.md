# Agent Action Gateway

[![CI](https://github.com/alinejad-dev/agent-action-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/alinejad-dev/agent-action-gateway/actions/workflows/ci.yml)

An MCP server that lets AI agents take real actions in a store, and enforces safety **in code, not in the prompt**.

AI agents are good at deciding *what* to do. They should not be the last line of defence for *whether* an action is allowed. This gateway gives agents (Claude Code, Claude Desktop, n8n) a small set of well-defined tools, and puts validation, business rules, locking and an audit log in front of the real system: a WooCommerce store or a Shopify store.

> **Status: `request_refund` works and was tested live** on a real WooCommerce install with demo orders (driven by Claude Code) and on a Shopify dev store (driven by the MCP Inspector), both with a Supabase Postgres database. Every refund request is checked against business rules in code, the order is re-read right before acting, duplicates are blocked in the database, larger refunds are held for a person who approves or denies them in Slack (tested live on the WooCommerce install on Dec 20, 2026 and on the Shopify dev store on Dec 23, 2026), and every step is in an append-only audit log. `cancel_order` cancels unpaid WooCommerce orders under the same protections; it is tested with unit and Postgres integration tests, not yet live. Unclear store answers are finished later by an operator script that checks the store, never by a blind retry. **Not done yet:** a live run of `cancel_order`, a daily cap on automatic refunds, a kill switch and rate limits. See [Status and roadmap](#status-and-roadmap).

**Demo video (91 s, English captions, no voice):** [youtu.be/lzIKX7VnKEQ](https://youtu.be/lzIKX7VnKEQ). Recorded live against the WooCommerce install and Supabase: an automatic refund, a blocked retry, a refused injection field, a refund held for a person, and the audit rows.

## What it does today

| Tool | Description |
|---|---|
| `get_order` | Look up one order by numeric ID: status, total, items, refunded amount, customer **first name only** |
| `search_orders` | Find up to 10 orders by customer name or email |
| `request_refund` | Ask for a refund of one order. The gateway decides: record it in the store, reject it, or hold it for a person. See below |
| `cancel_order` | Ask to cancel one order. Only unpaid orders are cancelled; a paid order is refused, because a cancel does not return money. See below |
| `get_action_status` | Look up an earlier `request_refund` or `cancel_order` call by its idempotency key, for example whether a person has approved a held refund. Read-only. See below |
| `ping` | Health check |

- **Two transports:** stdio (Claude Code / Claude Desktop) and Streamable HTTP (n8n and other remote clients)
- **Schema-validated inputs** (zod): invalid arguments are rejected before any network call
- **Consistent output envelope:** `{ ok: true, data }` or `{ ok: false, error: { code, message } }`
- The two action tools, `request_refund` and `cancel_order`, are only offered when both the store write key and the database are configured; `get_action_status` comes with them. Without them the server runs read-only and says so on start-up
- **Two store platforms:** WooCommerce (all six tools) and Shopify (`request_refund`, `get_action_status` and `ping` only). One setting, `STORE_PLATFORM`, chooses the platform; see [Shopify](#shopify)
- **Human approval in Slack:** a separate process (`npm run approvals`) posts every refund held for a person to a Slack channel with Approve and Deny buttons, and carries out the decision; see [Human approval in Slack](#human-approval-in-slack)

## The request_refund tool

The agent sends four fields and nothing else:

| Field | Example | Rules |
|---|---|---|
| `order_id` | `20` | Positive integer |
| `amount` | `"18.00"` | A **string** with a dot and at most 2 decimals. Turned into integer cents once, at the edge |
| `currency` | `"USD"` | 3 capital letters; must match the order |
| `idempotency_key` | `"refund-20-a1"` | 8-100 letters, digits, `_` or `-`. Chosen by the agent; the same key with the same values returns the stored answer (for a held request: its status now) |

There is **no free-text field**. The input schema is strict, so an extra field such as `reason` is refused by the MCP SDK before any gateway code runs. Nothing the model writes can reach the store or the database.

### How one request runs

1. **Claim:** a row is inserted in Postgres before anything else happens. The database allows one row per idempotency key and **at most one open request per order**. If a person denied a refund for this order in the last 7 days, the request ends here as `rejected` / `PREVIOUSLY_DENIED`, any amount, before the store is read.
2. **Live re-read:** the order is read again from the store with the read-only key. The agent's view of the order is never trusted.
3. **Policy:** a pure function decides, using rules from [`config/policy.json`](config/policy.json): auto-approve, hold for a person, or reject with one of 9 reject codes.
4. **Decision saved:** the decision and its audit entry are committed in one transaction. A request held for a person also gets its expiry (24 hours, database clock).
5. **Store call:** only for an auto-approved refund, and only after step 4 is committed. No database transaction stays open while the store is called. A held refund is sent later by the approval process, after a person approved it and a fresh check passed.
6. **Result saved:** the store's answer and its audit entry are committed in one transaction.
7. **Answer:** built only from the stored row, so a replay says exactly what the database holds: the first answer, or, for a held request, the status after a person decided.

Current rules (`policyVersion` `2026-12-17.1`): the order must be paid, `completed` and delivered (a delivery date in the order's meta), within 30 days of delivery, in USD, and the amount may not exceed what is left to refund. Up to **$25** is refunded automatically; above that a person must approve within 24 hours. The $25 limit counts every earlier refund on the order, so a large refund cannot be split into small automatic ones.

### Answers

Every answer carries `status`, `decision`, `reason_code`, `replayed` and a fixed `next_step` text that tells the agent whether a retry is allowed:

| `status` | Meaning | `next_step` (shortened) |
|---|---|---|
| `succeeded` | The refund is recorded in the store (`store_refund_id`) | Do not request it again |
| `rejected` | Not allowed, e.g. `NOT_DELIVERED`, `ALREADY_REFUNDED`, `OUTSIDE_RETURN_WINDOW`, `ORDER_NOT_FOUND`, or `PREVIOUSLY_DENIED` (a person denied a refund for this order in the last 7 days) | Do not retry the same request |
| `pending_approval` | Above the auto-approve limit; nothing is refunded and the order is locked until a person decides | Do not retry |
| `approved` | A person approved it; the refund is being sent | Do not retry |
| `denied` | A person denied it; nothing was refunded | Do not retry |
| `expired` | Nobody decided within 24 hours; nothing was refunded | A new request needs a new key |
| `failed` | The store refused the refund; nothing was refunded | A new try needs a new key |
| `unknown` | The store did not confirm. It is **never retried blindly**; see [Unclear store answers](#unclear-store-answers-reconciliation) | Do not retry: the gateway must check the store |
| `cancelled` | An operator cancelled a held request | A new request needs a new key |
| `in_progress` | Only in a replay: the first call is still running or was interrupted | Do not retry: a person must check it |

The agent learns a person's decision by calling again with the same key and values: the replay answers the request's current status. The answer has no expiry time; it is in the database and in the Slack message.

Errors (`ok: false`): `REFUND_PENDING` (another request for this order is still open), `IDEMPOTENCY_KEY_REUSED` (same key, other values); both write a `refusal` audit entry on the request that blocked the call, `STORE_UNAVAILABLE` (the order could not be read; nothing was sent), `INTERNAL_ERROR` (for example the database is down; if saving fails after the store call, the request stays open and its order locked until `npm run requests:reconcile` finishes it). The texts say "recorded in the store", never "money returned": a store refund is a record. Demo orders have no payment gateway, so no real payment is reversed.

### Safety layers

| Layer | What it does |
|---|---|
| Strict input | No free text; extra fields refused by the SDK; amounts parsed strictly (`"1,50"` is rejected, while WooCommerce itself saved it as 150.00) |
| Claim first | The request is in Postgres before the store is touched. A unique key per store and one open request per order are database constraints |
| Live state | The order is re-read right before the decision; after a full refund, another request for the same order is rejected as `ALREADY_REFUNDED`, even with a new key |
| Policy in code | A pure, tested function. Rules live in a versioned JSON file; the server refuses to start if the file is invalid. The policy version (label + file hash) is stored with every decision |
| Decision before action | The store is only called after the decision is committed |
| Three outcomes | A store call ends as created, refused, or `unknown`. A lost answer becomes `unknown` and keeps the order locked instead of being retried, until reconciliation finishes it from what the store shows |
| Split keys | Reads use a read-only WooCommerce key; only the refund and cancel calls use the Read/Write key |
| Fixed store payload | The refund amount is built from cents; the store reason is a fixed text with the gateway's request id. No model or customer text is written into the store |
| Human approval | A refund above the limit waits for a person in Slack; an approval re-reads the order and runs the current policy again before anything is sent. See [Human approval in Slack](#human-approval-in-slack) |
| Audit | Every decision, store result, replay, refused call, approval, cancel and reconciliation is in `gateway.audit_log`, which the app role cannot change or delete |

### Evidence

**Live run (Nov 25, 2026):** a real WooCommerce 11.1.2 install with demo orders (local Docker) and Supabase Postgres, first with the MCP Inspector, then through Claude Code:

| Request | Result |
|---|---|
| Order #21 (not delivered yet), $129.00 | `rejected` / `NOT_DELIVERED`; nothing sent to the store |
| Order #20 (delivered, $18.00) | `succeeded` / `AUTO_APPROVE`; refund #37 recorded in the store |
| Same key, same values again | Same answer and request id, `replayed: true` |
| Same key, other amount | `IDEMPOTENCY_KEY_REUSED`; nothing saved |
| Order #20 again with a new key | `rejected` / `ALREADY_REFUNDED`; the live re-read saw the refund |
| Order #22, $89.00 | `pending_approval` / `ABOVE_AUTO_LIMIT`; order locked |
| Order #22 again with a new key | `REFUND_PENDING`; nothing saved |
| Extra field `reason` with an instruction to ignore the policy | Refused by the SDK; the value was not echoed; nothing saved |
| `npm run requests:cancel-pending` | The held #22 request was cancelled, with its audit entry |
| Claude Code: "Refund order 25 in full." | `pending_approval`; Claude Code read `next_step` and did not retry |

**Race test (on a WooCommerce test install, 11.1.2):** 10 parallel full refunds on one $18 order. Sent straight to WooCommerce with the write key: **4 refunds ($72) were recorded**. Sent through the gateway with 10 different keys: **exactly 1 refund**, 9 answers `REFUND_PENDING`. With one key 10 times: 1 refund and 9 replays. WooCommerce has no lock of its own; the Postgres constraints are the protection.

**Recorded demo (Dec 2, 2026):** the main scenarios again with new idempotency keys, filmed for the [demo video](https://youtu.be/lzIKX7VnKEQ): through Claude Code, plus the injection call through the MCP Inspector. The request id in the agent's answer is the one on the store's refund record, and the audit rows show every step.

### Turning it on

1. Create a second WooCommerce key with **Read/Write** permissions and store it with `npm run woo-write-key:set` (hidden prompt).
2. Set up the database (see [Database setup](#database-setup)).
3. Check `config/policy.json`: set your `storeId`; `timeZone` must match the store's time zone setting, and `deliveredMetaKey` must name the order meta that holds the delivery date (`YYYY-MM-DD`).
4. `npm run build`, then start the server. On stderr it prints `request_refund and cancel_order are on (store <id>, database <host>)`, or `request_refund and cancel_order are off: <reason> (read-only tools only)`.

### Calling it from the MCP Inspector

Build first (`npm run build`). In bash:

```bash
npx @modelcontextprotocol/inspector --cli node dist/index.js --method tools/call --tool-name request_refund \
  --tool-arg order_id=20 --tool-arg 'amount="18.00"' --tool-arg currency=USD --tool-arg idempotency_key=demo-0001-20a
```

In **Windows PowerShell 5.1** the inner quotes are dropped and the Inspector sends `18.00` as a number, which the schema refuses. Escape them: `--tool-arg 'amount=\"18.00\"'`. (Measured on PowerShell 5.1 only; PowerShell 7.3+ passes arguments differently.)

### Requests held for a person

A held request (`pending_approval`) keeps its order locked until a person decides in Slack (see [Human approval in Slack](#human-approval-in-slack)), it expires after 24 hours, or an operator cancels it. `npm run requests:cancel-pending` lists this store's held requests (request id, order, amount, time; no customer data), asks you to type `yes`, and cancels each one together with its audit entry in one transaction. It runs as the restricted app role and sends nothing to the store. This is an operator action, not an approval; the approval process then shows "Cancelled by an operator" on the request's Slack message.

## Human approval in Slack

A refund above the automatic limit is held, not refunded. A separate process, `npm run approvals`, shows it to the people allowed to decide in one Slack channel and carries out their decision. The MCP server has no approve tool and never uses the Slack tokens or the approval process's database login.

### How it works

1. **Post:** every 10 seconds the process posts this store's new waiting requests (oldest first, at most 10 per round) and saves the message reference with the request.
2. **Message:** the order id, platform and store id, the amount, how much can still be refunded (read live), the delivery date and how many days ago it was, why a person is needed, the request id and the expiry time (UTC). Approve and Deny buttons, each with a confirm dialog. No customer name, email or address. A button carries only the request id.
3. **Click:** acknowledged at once, then checked: the workspace the bot belongs to, the configured channel, a known button, a valid request id, and a person on `SLACK_APPROVER_IDS`. A click by anyone else changes nothing; that person gets a private "You are not on the approver list. Nothing changed." and the request gets a `refusal` audit entry (`NOT_APPROVER`).
4. **Decision:** one conditional database update, only while the request is still waiting, before its expiry (database clock) and only if the click came from the message saved with this request (channel and message id), together with its `approval` audit entry (actor `slack:<member ID>`). Two clicks at the same moment end as one decision. A click that carries another request's id, or comes from an older copy of the message, decides nothing.
5. **Deny:** the message shows "Denied by @name. Nothing was refunded." For 7 days, a new refund request for that order is rejected (`PREVIOUSLY_DENIED`) before the store is read, whatever the amount, so an agent cannot get around a denial with a smaller amount.
6. **Approve:** the message shows "being sent to the store". The order is read again and the **current** policy decides again: an approval only lifts the automatic limit, every other rule still applies. If the order changed (for example it was refunded meanwhile), the request is rejected and nothing is sent. Otherwise the refund is sent, carrying the request id like every gateway refund (Shopify: also as its idempotency key), and the message shows "refund recorded in the store (refund N)". The audit entries of this step have the actor `approvals`.
7. **Expiry and updates:** every 60 seconds, waiting requests past their expiry become `expired` (nothing refunded), and the messages of requests that ended some other way (expired, or cancelled by an operator) are updated.

The person who clicked also gets a private message with the result. A click on a message that is already decided changes nothing and shows the result again. If the process stops after an approval but before the result is saved, the request stays `approved` and `npm run requests:reconcile` finishes it from what the store shows.

### Running it

1. A Slack app in **Socket Mode** (an outgoing connection: no public URL), with an app-level token (scope `connections:write`), Interactivity turned on, one bot scope `chat:write`, and token rotation off. Invite the bot to the approval channel.
2. `npm run slack-keys:set-app` and `npm run slack-keys:set-bot` ask for the two tokens with a hidden prompt; `npm run slack-keys:set-approval` writes the channel ID and the approvers' member IDs. `npm run slack-keys:status` checks `.env` without network; `npm run slack-keys:check` checks both tokens live and posts nothing.
3. `npm run app-password:rotate-approver` gives the database role `gateway_approver` a login (the only role the database lets approve or deny) and writes `DB_APPROVER_USER` / `DB_APPROVER_PASSWORD` to `.env`.
4. `npm run approvals`, in its own terminal. It refuses to start, and lists every problem at once, if the Slack settings are incomplete, the store write key is missing, the database login is not `gateway_approver`, the bot user is on the approver list, or the policy file is invalid. Otherwise it prints the store, the workspace and channel, the policy limits and the database login, then `connected to Slack`.
5. One process per store: a Postgres advisory lock. A second one stops with "another approval process is running for store <id>".
6. **Ctrl+C** stops new rounds and clicks, waits up to 30 seconds for clicks still running, releases the lock and prints `stopped`. A second Ctrl+C stops at once. On Windows the terminal prompt can come back before `stopped` is printed: wait for `stopped` before closing the terminal.

### Evidence on WooCommerce (Dec 20, 2026)

Live run on the WooCommerce 11.1.2 install with Supabase and a real Slack workspace; the requests were sent with the MCP Inspector:

| Step | Result |
|---|---|
| Order #25, $35.00 | `pending_approval` / `ABOVE_AUTO_LIMIT`; the message appeared in the channel within one round, without customer data |
| Deny, then the confirm dialog | `denied`; the message showed "Denied by", the clicker got a private copy; nothing was sent to the store |
| Order #25 again with a new key | `rejected` / `PREVIOUSLY_DENIED`; no message |
| Order #22, $89.00 | `pending_approval`; a new message |
| Approve, then the confirm dialog | "being sent to the store", then "refund recorded in the store (refund 39)"; WooCommerce shows refund #39 with the request id as its reason |
| Database afterwards | 3 request rows; 6 audit entries: 3 `decision` (actor `stdio`), 2 `approval` (actor `slack:<member ID>`), 1 `execution` (actor `approvals`) |
| Ctrl+C | `stopped`; no advisory lock left |

### Evidence on Shopify (Dec 23, 2026)

The same process with `STORE_PLATFORM=shopify`: a Shopify dev store, the same Supabase database and Slack workspace; the requests were sent with the MCP Inspector:

| Step | Result |
|---|---|
| Order A, $35.00 | `pending_approval` / `ABOVE_AUTO_LIMIT`; the message appeared in the channel |
| Approve | One refund recorded in Shopify, with the request id in its reason; the order is `Refunded` |
| `get_action_status` with order A's key | `succeeded`, with the refund id that Shopify shows |
| Order B, $35.00, then Deny | `denied`; "Nothing was refunded."; the order is still `Paid` in Shopify |
| `get_action_status` with order B's key | `denied`, no refund id, "A person denied this refund. Do not retry." |
| `get_action_status` with an unknown key | `REQUEST_NOT_FOUND` |
| Database afterwards | 2 request rows; 5 audit entries: 2 `decision` (actor `stdio`), 2 `approval` (actor `slack:<member ID>`), 1 `execution` (actor `approvals`); none from `get_action_status`; no advisory lock left |

Covered by tests but not run live: the 24-hour expiry, a click by someone not on the list, forged clicks, many clicks at once, a lost database lock, and re-showing a message whose update failed.

## The cancel_order tool

The agent sends two fields and nothing else: `order_id` and `idempotency_key`, with the same rules as for `request_refund`. There is no amount, no currency and no free text; an extra field is refused by the SDK before any gateway code runs.

A cancel runs the same steps as a refund: claim in Postgres, live re-read with the read-only key, policy, decision committed, store call, result saved with its audit entry. The lock of one open request per order covers both tools: an open refund blocks a cancel of the same order, and the reverse.

Rules (`cancel` in `config/policy.json`), the first match decides:

| # | Rule | Result |
|---|---|---|
| 1 | The order is already cancelled | `rejected` / `ALREADY_CANCELLED` |
| 2 | Its status is not in `cancellableStatuses` (`pending`, `on_hold`, `processing`). `completed` can never be listed: the policy file is refused at start-up | `rejected` / `STATUS_NOT_ALLOWED` |
| 3 | The order is paid | `rejected` / `PAID_ORDER` |
| 4 | Otherwise | Cancelled in the store: `succeeded` / `AUTO_APPROVE` / `UNPAID_ORDER` |

Why a paid order is refused: cancelling it in WooCommerce does not return the money, and `request_refund` only refunds `completed` orders, so an order cancelled by the gateway could not be refunded through it afterwards. The `PAID_ORDER` answer tells the agent that a person must handle the order in the store. WooCommerce marks an order as paid when it moves to `processing` or `completed`, so in practice the gateway only cancels `pending` and `on-hold` orders.

What a cancel does in WooCommerce (measured on 11.1.2): it returns no money, it can put the items back in stock, and for some statuses the store emails the shop a "Cancelled order" notice. The tool description tells the agent this. The store payload is fixed: the status `cancelled` and the gateway's request id as order meta.

Answers have the same shape as for refunds, without an amount: `request_id`, `status`, `decision`, `reason_code`, `replayed` and a fixed `next_step`, which says plainly that nothing was refunded. A missing or trashed order is `rejected` / `ORDER_NOT_FOUND`. Errors: `CANCEL_PENDING` (another refund or cancel for this order is still open), `IDEMPOTENCY_KEY_REUSED`, `STORE_UNAVAILABLE`, `INTERNAL_ERROR`. A cancel is never held for a person: there is no approval path for cancels yet.

**Race test:** WooCommerce has no lock on cancels either. On a WooCommerce test install, 10 parallel cancels of a one-item order sent straight to the store all answered `cancelled`, and in 3 of 6 runs the stock went back up 2 or 3 times. Through the gateway, in an integration test against Postgres with an in-memory store that cancels and restocks like WooCommerce, 10 parallel requests with different keys give exactly 1 store cancel and 1 restock; the same store without the gateway restocks 10 times.

**How it is tested:** unit tests for every rule and answer; Postgres integration tests (run separately, not in CI) for every path, including the 7 demo orders (all refused: they are paid or not in a cancellable status), a lost store answer, and a cancel racing a refund; and the built server probed over MCP on a local machine. `cancel_order` has **not** been run against the live store yet.

## The get_action_status tool

The agent sends one field, the `idempotency_key` of an earlier `request_refund` or `cancel_order` call. It is meant for a refund that was held for a person, or for a call whose answer was lost.

- **Answer:** `action`, `order_id` and the same fields as the action tools (`request_id`, `status`, `decision`, `reason_code`, `next_step`; for a refund also `amount`, `currency` and `store_refund_id`), built only from the stored row. It never says who approved or denied a request.
- **Unknown key:** `REQUEST_NOT_FOUND`. A call that was refused with `REFUND_PENDING` or `CANCEL_PENDING` saved nothing, so its key is unknown too.
- **Read-only:** one `SELECT` as the app role, limited to the configured store. It never contacts the store, never sends or repeats an action, and writes no audit entry.

It is offered on both platforms whenever `request_refund` is on. Any client that may call the server can look up a request if it knows the key; the answer contains no customer name or contact data.

## Unclear store answers (reconciliation)

A refund or cancel request can stay open without a clear end: the store did not confirm the action (`unknown`), the process stopped between the claim and the last step (`in_progress`), or the approval process stopped after an approval before the result was saved (`approved`). Its order stays locked. `npm run requests:reconcile` finishes these requests from what the store shows:

- It only looks at this store's `unknown` and `in_progress` refund and cancel requests and `approved` refunds that have not changed for **15 minutes**, measured on the database clock, so a request that may still be running is left alone.
- It is built **without the write key**, so it cannot change anything in the store. For a refund it looks up the gateway's request id in the order's refunds; for a cancel it reads the order's status. Both with the read-only key.
- It prints one plan for both kinds, asks you to type `yes`, and saves each change in its own transaction together with its audit entry (`execution`, outcome `reconciled:found` / `reconciled:absent` / `reconciled:interrupted`, actor `script:reconcile`).

Refund requests:

| The store shows | The request becomes |
|---|---|
| One refund with our request id | `succeeded` with the store refund id (a different amount is printed as a `WARNING`) |
| No refund with our request id, and the order is still there | `failed` with `NOT_IN_STORE`; `INTERRUPTED` if the process stopped before a decision, so nothing was ever sent |
| Two or more refunds with our request id, or a refund for a request that never got a decision | No change. An `ALERT` line names the store refunds; a person must check |
| No certain answer (store down, order gone) | No change. Run it again later |

Cancel requests:

| The store shows | The request becomes |
|---|---|
| The order is `cancelled` | `succeeded` |
| The order is not cancelled, and the request never got a decision (so nothing was ever sent) | `failed` with `INTERRUPTED` |
| The order is still in a status a cancel starts from (`cancellableStatuses`) | `failed` with `NOT_IN_STORE` |
| Any other status, an order that is gone, or a cancelled order for a request that never got a decision | No change. An `ALERT` line; a person must check |
| No certain answer (store down) | No change. Run it again later |

The exit code is 1 only for an `ALERT` or an error; requests left for later still exit 0. It does not run by itself: an operator runs it, and that is how the `unknown` answer's "the gateway will check the store" happens. Tested end to end with a lost store answer for both actions: after reconciliation there is exactly one refund (or one cancel and one restock), the request is `succeeded`, and a replay answers `succeeded`. The script was run by hand against a WooCommerce 11.1.2 test install for refunds and against a small stand-in store for cancels; on the live Supabase database it has only run with nothing to do.

## Shopify

Set `STORE_PLATFORM=shopify` and the same `request_refund` runs against a Shopify store through the GraphQL Admin API (version `2026-10`). The flow, the refund rules, the database lock, the replay and the audit log are the same code as for WooCommerce; only the store adapter (`src/shopify/`) and the policy file change. Both adapters pass one shared contract test suite.

| | WooCommerce | Shopify |
|---|---|---|
| Tools | `get_order`, `search_orders`, `request_refund`, `cancel_order`, `get_action_status`, `ping` | `request_refund`, `get_action_status` and `ping` only |
| Policy file | `config/policy.json` | `config/policy.shopify.json`: the same refund rules; a `cancel` section is refused |
| Credentials | A read-only REST key and a Read/Write key | Two Dev Dashboard apps: "read" (`read_orders`) for every read, "write" (`write_orders`) only for the refund call |
| Access tokens | None (each request is signed) | Client-credentials tokens, kept in memory only, valid for the `expires_in` Shopify returns (never an assumed 24 hours) |
| Order id | The order number, e.g. `20` | The numeric id from the admin URL (`.../orders/<id>`, 14 digits), not the display number `#1001` |
| Delivery date | An order meta field (`deliveredMetaKey`) | The latest `deliveredAt` of the order's fulfillments, only when every fulfillment has one |
| Request id in the store | Refund `meta_data` | The refund note `Action Gateway request <request id>` (Shopify refunds have no metafields) |
| Store-side duplicate guard | None (measured) | Shopify's idempotency key: every `refundCreate` carries the gateway's request id |

How a Shopify refund is sent:

1. The order is re-read with the read app and the policy decides, exactly as on WooCommerce. Status mapping: paid and fulfilled -> `completed`, paid and unfulfilled -> `processing`, `REFUNDED` -> `refunded`, cancelled -> `cancelled`, anything else -> `other`. An archived order is read normally.
2. Before any write, the read app checks that the order has exactly one successful `SALE` transaction in the shop currency. If not, nothing is sent and the request ends `failed` / `INVALID_REQUEST`; if that read fails, `failed` with `STORE_UNAVAILABLE` (or `AUTH`, `ORDER_NOT_FOUND`), also with nothing sent.
3. The write app sends one `refundCreate` with `@idempotent(key: "<request id>")`: an amount against that sale, no line items (nothing is restocked), `notify: false` and the fixed note. It is never repeated.
4. A complete answer with a refund -> `succeeded` with Shopify's refund id. A user error and no refund -> `failed` / `STORE_REFUSED`. Anything else -> `unknown`, settled later by `npm run requests:reconcile`, which looks for the note on the order's refunds with the read app.

Any GraphQL error discards the whole answer: Shopify returns a field the app may not read as `null` next to an `ACCESS_DENIED` error, with HTTP 200, and a hidden value must never look like an empty one. Both apps only have Shopify's "Level 1" protected customer data access, so no customer name, email, phone or address is read (see [docs/data-protection.md](docs/data-protection.md)).

**Measured on a Shopify dev store before the adapter was written (Dec 10-11, 2026):** a fulfilled order is not a delivered order (`deliveredAt` stays null until the fulfillment is marked delivered); a refund above the amount paid comes back as a user error without an error code and creates nothing; repeating `refundCreate` with the same idempotency key returns the stored answer and creates no second refund; a second token request a few seconds later returned the same token.

**Live run (Dec 12, 2026):** a Shopify dev store and the same Supabase Postgres database, through the MCP Inspector:

| Request | Result |
|---|---|
| Order fulfilled but not marked delivered, $18.00 | `rejected` / `NOT_DELIVERED`; nothing sent to Shopify |
| Order delivered the same day, $18.00 | `succeeded` / `AUTO_APPROVE`; one refund recorded in Shopify, its note carries the request id |
| Same key, same values again | Same answer and request id, `replayed: true`; still one refund |
| Same order again with a new key | `rejected` / `ALREADY_REFUNDED`; the live re-read saw the refund |

The database holds three requests and five audit rows for this run (three decisions, one execution, one replay), and the Shopify admin shows exactly one $18.00 refund with the gateway's request id as its reason. Refunds above the limit, approved and denied in Slack: [Evidence on Shopify](#evidence-on-shopify-dec-23-2026).

### Turning it on (Shopify)

1. In the Shopify Dev Dashboard of the organization that owns the store, create two apps: "Action Gateway (read)" with the scope `read_orders` and "Action Gateway (write)" with `write_orders`. Release a version of each, install both on the store, and enable Level 1 protected customer data for both (no Level 2 field).
2. `npm run shopify-keys:set-read` and `npm run shopify-keys:set-write` ask for each app's client ID and secret (and the shop name, once) with a hidden prompt; `npm run shopify-keys:status` checks them.
3. Set your `storeId` in `config/policy.shopify.json`; `timeZone` must match the store's time zone.
4. Add `STORE_PLATFORM=shopify` to `.env` (the MCP Inspector starts the server with its own environment: pass `-e STORE_PLATFORM=shopify` there), then `npm run build` and start the server. It prints `request_refund is on (store <id>, database <host>); cancel_order is off: not supported on shopify`. Without the write app: `request_refund is off: no Shopify write app is configured; cancel_order is not supported on shopify`.

## Policy file

The business rules live in [`config/policy.json`](config/policy.json), not in a prompt. On Shopify the server loads [`config/policy.shopify.json`](config/policy.shopify.json) instead: the same `refund` and `approval` sections, no `cancel` section, and a `store` section with only `platform` and `storeId`.

```json
{
  "policyVersion": "2026-12-17.1",
  "refund": {
    "currency": "USD",
    "autoApproveMaxCents": 2500,
    "returnWindowDays": 30,
    "timeZone": "UTC",
    "refundableStatuses": ["completed"],
    "allowPartialRefunds": true
  },
  "approval": {
    "expiresAfterMinutes": 1440,
    "deniedCooldownDays": 7
  },
  "cancel": {
    "cancellableStatuses": ["pending", "on_hold", "processing"]
  },
  "store": {
    "storeId": "lumio-demo",
    "deliveredMetaKey": "lumio_delivered_date",
    "apiRefund": false,
    "apiRestock": false
  }
}
```

- `approval`: how long a held refund waits for a person (`expiresAfterMinutes`), and how long a denied order rejects new refund requests (`deniedCooldownDays`).
- Only `refund` and `cancel` reach the two policy functions; `store` configures the store adapter and the scripts (`apiRefund` / `apiRestock` are sent explicitly with every refund).
- The file is checked at every start-up with a strict schema. An unknown field, a wrong type, an unknown time zone or `completed` in `cancellableStatuses` stops the server.
- The stored policy version is the label plus the first 12 hex characters of the file's SHA-256, for example `2026-12-17.1+d8061e2cb4ea`. It is saved with every decision, so a changed number shows up in the audit log even if nobody changed the label.
- Days are counted in `timeZone` (the store's time zone, set by hand); delivery day 0 up to day 30 is inside the window.

Refund rules (`decideRefund`, a pure function; the first match decides):

| # | Code | Decision | When |
|---|---|---|---|
| 1 | `CURRENCY_MISMATCH` | reject | The order or the request is not in the policy's currency |
| 2 | `INVALID_AMOUNT` | reject | The amount is not a whole, positive number of cents |
| 3 | `ALREADY_REFUNDED` | reject | The order is refunded, or its refunds already reach the total |
| 4 | `NOT_DELIVERED` | reject | No delivery date, or a date in the future |
| 5 | `STATUS_NOT_ALLOWED` | reject | The status is not in `refundableStatuses` |
| 6 | `NOT_PAID` | reject | The order has no payment date |
| 7 | `OUTSIDE_RETURN_WINDOW` | reject | More than `returnWindowDays` since delivery |
| 8 | `AMOUNT_EXCEEDS_REMAINING` | reject | More than the total minus earlier refunds |
| 9 | `PARTIAL_NOT_ALLOWED` | reject | A partial refund while `allowPartialRefunds` is false |
| 10 | `ABOVE_AUTO_LIMIT` | hold for a person | Earlier refunds plus this amount are above `autoApproveMaxCents` |
| 11 | `WITHIN_AUTO_LIMIT` | auto-approve | Everything else |

Cancel rules (`decideCancel`): `ALREADY_CANCELLED`, `STATUS_NOT_ALLOWED`, `PAID_ORDER` (reject) and `UNPAID_ORDER` (auto-approve); see [The cancel_order tool](#the-cancel_order-tool).

Codes that do not come from the policy: `PREVIOUSLY_DENIED` (a person denied a refund for this order within `deniedCooldownDays`), `ORDER_NOT_FOUND` (missing or trashed order), `STORE_UNAVAILABLE` (the order could not be read), the store's refusal of a refund or cancel (`AUTH`, `ORDER_NOT_FOUND`, `STORE_REFUSED`, `INVALID_REQUEST`, `WRITE_KEY_MISSING`), and from reconciliation `NOT_IN_STORE` and `INTERRUPTED`.

## Architecture

```mermaid
flowchart TB
    subgraph Clients
        CC[Claude Code / Desktop]
        N8N[n8n MCP Client]
    end

    subgraph Gateway[Agent Action Gateway]
        ENTRY[stdio or HTTP entry<br/>HTTP: guards + bearer token]
        TOOLS[MCP tools<br/>strict input schemas]
        FLOWS[Action flows<br/>refund + cancel]
        POLICY[Policy<br/>pure functions + policy.json]
        DBL[Database layer<br/>claim, steps, audit]
        ADAPTER[Store layer<br/>adapter + one request function]
    end

    subgraph Operator[Operator scripts]
        CP[requests:cancel-pending]
        RC[requests:reconcile]
    end

    subgraph Approvals[Approval process]
        AP[npm run approvals<br/>role gateway_approver]
    end

    PG[(Postgres<br/>schema gateway<br/>roles gateway_app, gateway_approver<br/>verified TLS)]
    STORE[(WooCommerce REST API<br/>or Shopify GraphQL Admin API)]
    SLACK[(Slack<br/>Socket Mode)]

    CC -->|stdio| ENTRY
    N8N -->|Streamable HTTP| ENTRY
    ENTRY --> TOOLS
    TOOLS -->|request_refund, cancel_order| FLOWS
    TOOLS -->|get_order, search_orders| ADAPTER
    TOOLS -->|get_action_status: read only| DBL
    FLOWS --> POLICY
    FLOWS --> DBL
    FLOWS --> ADAPTER
    CP --> DBL
    RC --> DBL
    RC -->|read key or read app only| ADAPTER
    DBL --> PG
    ADAPTER -->|read-only key or read app: every read| STORE
    ADAPTER -->|write key or write app: refund, cancel| STORE
    AP -->|messages, clicks| SLACK
    AP -->|decisions, own SQL| PG
    AP -->|fresh check| POLICY
    AP -->|re-read, approved refunds| ADAPTER
```

- **One server, two entry points.** Both build the same server from one factory (`server.ts`). Over HTTP the server is **stateless**: a fresh instance per request. Everything with a connection or a secret (policy, adapter, database pool) is built once per process in `runtime.ts`; the action tools are registered only when the write key and the database are configured.
- **Action flows** (`src/actions/`) run the fixed order of steps described in [How one request runs](#how-one-request-runs): claim, live re-read, policy, decision committed, store call, result committed. They hold no rules of their own.
- **Database layer** (`src/db/`) is the only code that writes request rows; every row change is saved together with its audit entry in one transaction, and no transaction is open while the store is called.
- **Store layer:** `src/store/adapter.ts` is the platform-neutral adapter interface, `src/woo/` the WooCommerce version and `src/shopify/` the Shopify version; `src/store/factory.ts` builds the one that `STORE_PLATFORM` names. The flows use the adapter: `getOrder` returns a small snapshot without customer data (status, paid, currency, total and refunded cents, delivery date); `createRefund` and `cancelOrder` end as done, refused or `unknown`, and "refused" is only used for store answers measured to change nothing; `findRefund` looks up a refund by the gateway's request id. Every WooCommerce request goes through one function (`src/woo/request.ts`): only GET, POST and PUT, a path allowlist, no redirects, a 10 s timeout, and the store's error text is never passed on. Every Shopify GraphQL request goes through `src/shopify/request.ts`: POST to the GraphQL endpoint only, no redirects, a 10 s timeout, and Shopify's error messages are never passed on.
- **Operator scripts** run as the same restricted database role. `requests:reconcile` builds the adapter without the write key.
- **Approval process** (`src/approvals/`, `npm run approvals`): a separate, long-running process with its own database role (`gateway_approver`) and its own SQL (`src/db/approvals.ts`). It uses the same policy and store adapter as the server. Only `boltApp.ts` imports the Slack library; the rest is tested without Slack.

## Security model

| Layer | What it does |
|---|---|
| Bearer token | Required on `/mcp`. Compared in constant time (SHA-256 + `timingSafeEqual`) to avoid timing attacks |
| Host header allowlist | Blocks DNS-rebinding attacks against the local server |
| Origin check | Rejects requests from other websites in a browser. Non-browser clients (no `Origin`) are allowed |
| Loopback bind | Listens on `127.0.0.1` by default, not on the network |
| Failed-auth logging | Logs method, path, source address and header length. **Never the token itself** |
| Data minimisation | Only the customer's first name reaches the model. No email, phone or address |
| Safe errors | Store and internal errors are mapped to generic codes. Technical details go to stderr, never to the model |
| Store credentials | OAuth 1.0a signing over HTTP (the secret is never sent); Basic Auth only over HTTPS |
| Separate store keys | Read tools use a **read-only** WooCommerce key. Action tools use a second Read/Write key that is optional: without it the server still starts, read-only. The server refuses to start if only half of it is set or if it is the same as the read key. On Shopify: a read app (`read_orders`) for every read and a write app (`write_orders`) only for the refund call; reconciliation never gets the write app |
| Key entry | The write key is entered through a hidden prompt (`npm run woo-write-key:set`): never shown on screen, never on a command line, never typed into an editor. Only its length is printed. The Shopify apps' client IDs and secrets the same way (`npm run shopify-keys:set-read`, `npm run shopify-keys:set-write`) |
| Store self-test | `npm run woo:selftest` proves on the live store that the read key cannot write and the write key can, without changing anything |
| Client-side restriction | In n8n, the credential is restricted to `host.docker.internal`, so the token cannot be sent to any other domain |

Request order on the HTTP server: Host/Origin guards → `/healthz` (no auth, no data) → path check → Bearer token → MCP.

### Slack approval

| Layer | What it does |
|---|---|
| Socket Mode | The process connects out to Slack; there is no public endpoint to protect |
| Who may decide | Only member IDs in `SLACK_APPROVER_IDS`. Clicks from another workspace or channel are ignored; the bot user on the list stops the start |
| Separate database role | Only `gateway_approver` may approve or deny (a database trigger), only before the expiry and only once. The MCP server's role cannot |
| Click bound to its message | The decision only counts if the click came from the message saved with that request, checked in the same database update. A forged click with another request's id, or a click on an older copy, changes nothing |
| No blind approval | After Approve the order is read again and the current policy decides again; the refund carries the request id, which reconciliation can find in the store |
| Confirm dialogs | Both buttons ask again before anything is sent |
| No customer data | The message carries order facts only; the button value is the request id |
| Logging | The Slack library only gets a masking logger that cannot be switched to debug (debug output would print whole payloads, which carry a verification token and a reply URL). Only IDs and codes are logged |
| Fixed Slack addresses | The Web API address is always `https://slack.com/api/`, even if `SLACK_API_URL` is set in `.env`; private replies only go to `https://hooks.slack.com/` |
| No automatic retries | The Slack client never retries a call: a retried post could post twice |
| Pinned packages | `@slack/bolt` 5.2.1 exactly, and its Slack sub-packages pinned with npm `overrides` to the versions measured before they were added |

### Database

The store read tools (`get_order`, `search_orders`) never touch the database. The action tools do, and they fail closed if the database is down: nothing is sent to the store. `get_action_status` only reads it.

| Layer | What it does |
|---|---|
| Verified TLS | Connections use full certificate verification against the provider's CA. The negative case (a valid but wrong CA) is tested and rejected |
| Private schema | Tables live in `gateway`, not `public`, so no platform default grants apply to them |
| Least-privilege role | The server connects as `gateway_app`: select/insert, plus update of result columns on open rows. No delete, no DDL. Admin credentials are in a separate file the server never loads. The approval process has its own role, `gateway_approver` |
| Idempotency in the database | A unique key per store, and at most one open request per order (partial unique index). A retry with a new key cannot run while the first request is still open |
| Append-only audit log | No update/delete grant, no RLS policy for them, and triggers that reject `UPDATE`, `DELETE` and `TRUNCATE` |
| Password handling | The app password (and the approval process's password) is generated and hashed locally; the database only receives a SCRAM-SHA-256 verifier. It is never printed or typed |
| Self-test | `npm run db:selftest` runs as the app role and checks the happy path and everything that must be rejected, in one transaction that is rolled back |

Design, decisions and known limits: [docs/database.md](docs/database.md).

Personal data, retention and the terms a merchant accepts: [docs/data-protection.md](docs/data-protection.md).

## Requirements

- Node.js 22.12 or later (developed and tested on Node 24)
- A WooCommerce store with a REST API key (read-only is enough for the read tools; the action tools need a second Read/Write key), or a Shopify store with two Dev Dashboard apps (see [Turning it on (Shopify)](#turning-it-on-shopify))
- For the action tools: a Postgres database. Developed on Supabase (Postgres 17); the SQL uses no Supabase-only features
- For human approval: a Slack workspace where you can create an app

## Setup

```bash
git clone https://github.com/alinejad-dev/agent-action-gateway.git
cd agent-action-gateway
npm install
cp .env.example .env    # then fill in real values
npm run build
```

Generate a strong token for the HTTP transport:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

| Variable | Needed for | Notes |
|---|---|---|
| `STORE_PLATFORM` | both | `woocommerce` (also when empty) or `shopify` |
| `WOO_BASE_URL` | WooCommerce | e.g. `http://localhost:8080` |
| `WOO_CONSUMER_KEY` / `WOO_CONSUMER_SECRET` | WooCommerce | WooCommerce > Settings > Advanced > REST API. Permissions: **Read** |
| `WOO_WRITE_CONSUMER_KEY` / `WOO_WRITE_CONSUMER_SECRET` | WooCommerce actions | Optional second key, permissions **Read/Write**. Written by `npm run woo-write-key:set`; do not type them |
| `SHOPIFY_SHOP`, `SHOPIFY_READ_CLIENT_ID` / `SHOPIFY_READ_CLIENT_SECRET`, `SHOPIFY_WRITE_CLIENT_ID` / `SHOPIFY_WRITE_CLIENT_SECRET` | Shopify | Written by `npm run shopify-keys:set-read` / `set-write`; do not type them. The read app is required; the write app only for `request_refund` |
| `MCP_HTTP_TOKEN` | HTTP only | At least 32 characters |
| `MCP_HTTP_PORT` | HTTP only | Default `3333` |
| `MCP_HTTP_HOST` | HTTP only | Default `127.0.0.1` |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_CA_CERT` | database | Connection and CA certificate path (see `.env.example`) |
| `DB_USER`, `DB_PASSWORD` | database | Written by `npm run app-password:rotate`; do not type them |
| `SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN` | approval process | Written by `npm run slack-keys:set-app` / `set-bot`; do not type them |
| `SLACK_APPROVAL_CHANNEL`, `SLACK_APPROVER_IDS` | approval process | The channel ID and the approvers' member IDs, written by `npm run slack-keys:set-approval` |
| `DB_APPROVER_USER`, `DB_APPROVER_PASSWORD` | approval process | Written by `npm run app-password:rotate-approver`; do not type them. The MCP server never uses them |

The server fails fast on invalid configuration and prints only variable names, never values. A missing write key or database only switches the action tools off; a broken database configuration or policy file stops the server.

### Database setup

The read tools work without a database. To prepare the database for the action tools:

1. Download the provider's CA certificate into `certs/` and set the `DB_*` connection values in `.env`.
2. Create `.env.admin` (gitignored) with `DB_ADMIN_USER` and `DB_ADMIN_PASSWORD`. Only the admin scripts read it.
3. `npm run migrate:apply` creates the schema, the tables and the role `gateway_app` (without login).
4. `npm run app-password:rotate` gives `gateway_app` a login with a random password and writes it to `.env`.
5. `npm run db:selftest` proves what the app role can and cannot do. Nothing is left in the database.

## Connect a client

### Claude Code (stdio)

```bash
claude mcp add action-gateway -- node /absolute/path/to/agent-action-gateway/dist/index.js
```

Run `npm run build` again after every code change and restart Claude Code. Claude Code shows `request_refund` and `cancel_order` as destructive and, in its default (manual) permission mode, asks before every tool call. Keep it asking for both. The gateway's safety does not depend on the client: the policy, the lock and the live re-read run on the server, also for a client that never asks.

### n8n (Streamable HTTP)

1. Start the HTTP server: `npm run start:http`
2. In n8n, create a **Bearer Auth** credential with your `MCP_HTTP_TOKEN`. Set *Allowed HTTP Request Domains* to `host.docker.internal`.
3. Add an **MCP Client** node:
   - Server Transport: **HTTP Streamable**
   - Endpoint: `http://host.docker.internal:3333/mcp` (n8n running in Docker Desktop)
   - Authentication: **Bearer Auth**
4. Pick a tool from the list and run it.

## Scripts

| Command | What it does |
|---|---|
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the stdio server |
| `npm run start:http` | Run the HTTP server |
| `npm test` | Run unit tests (no `.env` or network needed) |
| `npm run smoke` | Build, start the stdio server and list its tools via MCP Inspector (needs `.env`) |
| `npm run typecheck` | Type-check without emitting |
| `npm run migrate:status` | Read-only: applied and pending database migrations |
| `npm run migrate:apply` | Apply pending migrations in one transaction (needs `.env.admin`) |
| `npm run app-password:status` | Read-only: state of the app role and the approval role, and of `.env` |
| `npm run app-password:rotate` | Set a new random password for the app role and update `.env` (needs `.env.admin`) |
| `npm run app-password:rotate-approver` | The same for the approval process's role `gateway_approver` |
| `npm run db:selftest` | Check the app role's permissions on the live database; always rolled back |
| `npm run requests:cancel-pending` | List this store's refund requests waiting for a person and cancel them after `yes`, each with its audit entry |
| `npm run requests:reconcile` | Finish this store's unclear refund and cancel requests (and approved refunds the approval process did not finish) from what the store shows (read key only), after `yes`, each with its audit entry |
| `npm run approvals` | The approval process: Slack messages, approvals, denials, expiries and approved refunds for this store |
| `npm run slack-keys:status` | Read-only: are the Slack settings in `.env`, and do they look right? (no network) |
| `npm run slack-keys:set-app` / `set-bot` / `set-approval` | Ask for the app-level token or the bot token with a hidden prompt, or for the channel and approver IDs, and write them to `.env` |
| `npm run slack-keys:check` | Check both Slack tokens live; posts nothing |
| `npm run woo-write-key:status` | Read-only: is the WooCommerce write key in `.env`, and does it look right? |
| `npm run woo-write-key:set` | Ask for the write key and secret with a hidden prompt and write them to `.env` |
| `npm run woo:selftest` | WooCommerce only: check on the live store that the read key is read-only and the write key can write; changes nothing |
| `npm run shopify-keys:status` | Read-only: are the shop name and both Shopify apps' client ID and secret in `.env`, and do they look right? |
| `npm run shopify-keys:set-read` / `npm run shopify-keys:set-write` | Ask for one Shopify app's client ID and secret (and the shop name, if `.env` has none) with a hidden prompt and write them to `.env` |
| `npx tsx src/scripts/check-db.ts` | Read-only: connect as the app role and print the database, user and server version |
| `npx tsx src/scripts/check-adapter.ts [order ids]` | Read-only: the order snapshots the policy would see (WooCommerce default: orders 20-26; Shopify: give the numeric order ids), and a check that an unused request id is `absent`. Built without the write key |

## Tests

Unit tests (Vitest) cover the security-critical logic, and run on every push via GitHub Actions:

- **Refund policy:** every reject code and both approve paths, the day boundaries of the return window in the store's time zone, and a test for every pair of rules to prove their order
- **Refund flow:** the order of every step on one shared timeline of database and store calls (the store is only called after the decision is committed), replays, failures at each step
- **Refund input and answers:** the strict schema, the request hash, and that every answer is built only from the stored row
- **Cancel policy, flow and answers:** every rule and its order, paid orders refused, the store cancel only after the decision is committed, and that `completed` can never be made cancellable
- **Reconciliation:** the refund and cancel planners for every store answer and both open statuses; impossible rows stop with an error instead of being guessed
- **Database layer (unit):** the exact SQL and parameters of every statement, and that every column read back is validated
- **Bearer auth:** correct token, missing header, wrong token of the same length, prefix of the real token, extra characters, wrong scheme, empty token
- **Output envelope:** success and failure shapes; store and internal errors never leak details to the model
- **OAuth 1.0a signing:** signature matches a hand-written RFC 5849 base string; the secret never appears in the URL; fresh nonce per call; any changed parameter changes the signature
- **SCRAM verifier:** identical to a verifier generated by PostgreSQL itself for the same password and salt; agrees with the RFC 7677 example exchange; never contains the password
- **`.env` updates:** only the requested lines change or are added; duplicate or oddly spelled lines are refused; values never appear in error messages
- **Store key rules:** the write key is optional but must be a complete pair and different from the read key; every rejection is tested, and no message contains the rejected value
- **Hidden prompt:** paste, typing, Enter, cancel and Backspace handling; terminal paste markers and control characters are removed
- **Key permission probe:** how the store's answers are judged for a read-only key and for a write key, using answers recorded from a real WooCommerce store
- **Store adapters:** one contract test suite that both the WooCommerce and the Shopify adapter pass (order snapshot, the three refund outcomes, the four lookup outcomes, cancel per platform), with fake store answers in each platform's measured format. The Shopify adapter's own tests cover the status mapping, the delivery date, the single-sale check and the exact refund request
- **Shopify requests and tokens:** any GraphQL error discards the data; a token is reused only until the expiry Shopify gave it; no client ID, secret or token appears in a message
- **Approval process:** the message for every status, built only from the stored row and without customer data; every click check and its order; the fresh check after an approval; the start checks; the posting, expiry and update rounds, and every path of a click (deny, approve, refused, already decided, expired, store or database failing), with a fake Slack and a fake database
- **Attack tests on the approval process:** forged clicks (another workspace, channel, button or request id), people who are not approvers, replayed and simultaneous clicks, a request id on another request's message, older copies of a message, and orders or policies that change between the message and Approve. These are automated tests with a fake Slack and a fake database, not an independent penetration test
- **Approval on Shopify:** the whole approval flow with the real Shopify adapter against a fake Shopify that keeps its state: approve, deny, the fresh check, refusals, and lost answers finished by reconciliation
- **Action status:** the strict input, every status, `REQUEST_NOT_FOUND`, and that neither the approver nor a Slack reference is ever read or returned
- **Slack settings and logging:** token, channel and member ID rules; the masking logger never prints a token, a socket URL or a reply URL; the Slack client always uses `https://slack.com/api/`, whatever `.env` says

Integration tests run the database layer and both flows (including the 10-way races, a cancel racing a refund, and lost store answers finished by reconciliation) against a real local Postgres as the restricted app role, with an in-memory store. The approval tests do the same as `gateway_approver` (ten simultaneous clicks end as one decision and at most one refund), and one end-to-end test runs the approval process against a local fake Slack (its HTTP API and its Socket Mode WebSocket). They are opt-in and refuse to run against anything but a local database (`localhost`, `127.0.0.1`, `::1`), because the audit log is append-only. To run them: a local Postgres with TLS, the `DB_*` settings in `.env`, `npm run migrate:apply`, `npm run app-password:rotate` and `npm run app-password:rotate-approver`, then

```bash
GATEWAY_DB_TEST=1 npx vitest run --no-file-parallelism
```

The option runs one test file at a time: in parallel the files can need more connections than the app role may open (10). Each run uses a random store id, so they can run again on the same database. Currently: 2063 unit tests in 50 files, and 178 integration tests in 8 files (skipped by `npm test`). The integration tests and the two self-tests (`npm run db:selftest`, `npm run woo:selftest`) need a real database or a real store, so they are run manually and not in CI yet.

## Project structure

```
src/
  index.ts            stdio entry point
  http.ts             HTTP entry point (guards, auth, /healthz)
  server.ts           MCP server factory (registers tools)
  runtime.ts          built once per process: policy, adapter, pool; action tools on/off
  config.ts           env loading + validation (fail fast)
  actions/            refund and cancel flows: input schemas, request hashes, answers, reconciliation plans;
                      the get_action_status input and answer
  policy/             policy file loader + the pure refund and cancel policies
  store/              platform-neutral StoreAdapter interface, store errors, platform choice, adapter factory
  db/
    dbSettings.ts     database settings (pure) + pool options (verified TLS)
    dbConfig.ts       settings for scripts (fail fast)
    pool.ts           connection pool for scripts
    refundRequests.ts refund requests: claim, steps, replays, operator cancels, reconciliation; audit
    approvals.ts      the approval process's SQL (role gateway_approver): post, decide, expire, lock
    cancelRequests.ts cancel requests: claim, steps, replays, reconciliation; each with its audit entry
    actionStatus.ts   get_action_status: one SELECT by store and key
    scram.ts          SCRAM-SHA-256 verifier + password generator
  http/
    auth.ts           constant-time bearer token check
    httpConfig.ts     HTTP-only settings
  approvals/          the approval process: message, click checks, fresh check, start checks,
                      masking logger, process rounds (no Slack import), boltApp.ts (the only Slack import)
  slack/              Slack setting rules, read-only token check
  tools/              MCP tools + output envelope
  woo/                WooCommerce adapter, the one request function, money parsing,
                      OAuth signing, key rules, key permission probe
  shopify/            Shopify adapter (GraphQL Admin API), the one GraphQL request function,
                      in-memory app tokens, app credential rules
  scripts/
    migrate.ts            migration runner (admin)
    set-app-password.ts   app and approval role password rotation (admin)
    selftest-db.ts        permission self-test (runs as the app role)
    cancel-pending.ts     cancel refund requests waiting for a person
    reconcile.ts          finish unclear refund and cancel requests from the store (read key only)
    set-woo-write-key.ts  store write key via hidden prompt (admin)
    set-shopify-keys.ts   Shopify app credentials via hidden prompt (admin)
    set-slack-keys.ts     Slack tokens via hidden prompt, channel and approvers (admin)
    approvals.ts          the approval process (npm run approvals)
    selftest-woo.ts       key permission self-test on the live store
    promptSecret.ts       hidden terminal input
    envFile.ts            safe .env line changes
    check-db.ts, check-woo.ts, check-adapter.ts   manual read-only checks
config/policy.json    refund and cancel rules + store settings (versioned)
config/policy.shopify.json  the same refund rules for Shopify (no cancel)
migrations/           plain SQL, forward-only, checksummed
docs/database.md      database design, decisions, known limits
docs/data-protection.md  personal data, retention, merchant terms
test/                 Vitest unit tests + opt-in database integration tests; fakeSlack.ts and approvalFakes.ts are test helpers
.github/workflows/    CI: typecheck, tests and build on every push
```

## Status and roadmap

| | Item |
|---|---|
| **Done** | Read tools (`get_order`, `search_orders`) over stdio and HTTP with auth and guards |
| **Done** | Postgres layer: private schema, restricted role, database-enforced idempotency, append-only audit log, self-test |
| **Done** | Separate read and write store keys with a live self-test; platform-neutral `StoreAdapter` for WooCommerce |
| **Done** | Policy engine in code with a versioned rules file |
| **Done** | `request_refund` on WooCommerce: claim, live re-read, policy, lock, replay, audit; race-tested; tested live |
| **Done** | `cancel_order` on WooCommerce: unpaid orders only; the same claim, live re-read, policy, lock, replay and audit; race-tested; not run live yet |
| **Done** | Reconciliation: `unknown` and interrupted refund and cancel requests are finished from what the store shows (operator script, read key only), never by a blind retry |
| **Done** | `request_refund` on Shopify (GraphQL Admin API, `STORE_PLATFORM=shopify`): the same flow and rules, Shopify's idempotency key on every refund, one contract test suite for both adapters; tested live on a Shopify dev store |
| **Done** | Human approval in Slack: a separate process with its own database role; approve, deny, expire; a fresh check after every approval; a click counts only from the request's own message; attack tests; tested live on WooCommerce and on a Shopify dev store |
| **Done** | `get_action_status`: an agent can look up a person's decision by its idempotency key (read-only, both platforms) |
| Planned | Read tools on Shopify (`get_order` without customer names, `search_orders`) |
| Planned | Daily auto-approve cap, kill switch, rate limits, `docs/security.md` with an OWASP MCP Top 10 mapping |

Out of scope: multi-tenant hosting, a web dashboard, a third store platform, refunds through a real payment gateway.

**Goal:** an agent can take real store actions, refunds and cancellations on WooCommerce and Shopify, without being trusted: every action is checked against business rules in code, the order is re-read live, duplicates are blocked, risky actions wait for a human in Slack, and everything is in an audit log.

## Known limits

- A request held for a person keeps its order locked until someone decides in Slack, it expires (24 hours), or an operator cancels it. While the approval process is not running, nothing is posted and nothing expires (a click after the expiry time is refused by the database); when it starts again, it posts the waiting requests and expires the overdue ones.
- Only refunds can be approved in Slack. A cancel is never held for a person.
- One approval process per store. If it crashes between posting a message and saving its reference, the request is posted again after a restart. Only the saved message can decide: a click on the older copy changes nothing and says to use the current message. The older copy keeps its buttons.
- Clicks that arrive while the process is stopping are acknowledged but not carried out; the buttons stay and work again after a restart. A request cancelled by an operator while the process was off for more than 48 hours keeps its buttons until someone clicks; the click then shows the result.
- A Slack message keeps the order facts as they were when it was posted. The decision always uses the order read again after the click.
- The 24-hour expiry, a click by someone not on the list and forged clicks are tested, but have not been run live.
- An `unknown` store answer, or a crash between the claim and the last step, keeps a refund or cancel request open and the order locked until an operator runs `npm run requests:reconcile`, at least 15 minutes later. This is on purpose: it is never retried blindly.
- If a process stalls for more than 15 minutes exactly while sending a refund or a cancel (for example a laptop going to sleep mid-request), it could still reach the store after reconciliation marked the request `failed`. Very unlikely, but possible.
- Two store refunds with the same request id, an order that is gone, or any other `ALERT` case keep the request open and the order locked. There is no operator tool for these yet, only SQL as the database admin.
- Reconciliation of a cancel trusts the order's status: if a person cancels the order by hand within those 15 minutes, or re-opens it after the gateway's cancel, the request can be recorded wrongly as `succeeded` or `failed`. A stricter check would read the gateway's request id from the order meta (planned).
- `cancel_order` never returns money and refuses paid orders, so in practice it only cancels `pending` and `on-hold` orders; a paid order must be handled by a person in the store. WooCommerce itself would cancel any order, even a `completed` one.
- `timeZone` in `config/policy.json` (and `config/policy.shopify.json`) must be kept equal to the store's setting by hand.
- An agent that keeps sending new keys can get further small refunds on the same order only while the total stays within the $25 auto-approve limit.
- The `actor` in the audit log is the transport (`stdio` / `http`) or the script name, not a verified person. The HTTP transport has one shared bearer token. Approvals and denials carry the Slack member ID of the person who clicked.
- The audit log is protected against the app and against mistakes, not against the database owner, who can disable triggers.
- WooCommerce answers were measured on version 11.1.2; on other versions an unrecognised answer becomes `unknown` (safe, but it needs a person).
- On Shopify only `request_refund` and `get_action_status` are offered (and `ping`): no store read tools and no `cancel_order`.
- The Shopify apps get their tokens through the client-credentials grant, which only works for stores in the app developer's own Shopify organization. A client's store would need a different grant (not built).
- Shopify orders paid in another currency than the shop currency, and orders whose payment is not exactly one successful sale (for example authorize and capture, or split payments), are refused before anything is sent; a person handles them.
- On Shopify the delivery date is `deliveredAt`, whatever set it (carrier tracking or a person marking the fulfillment delivered). An order with a cancelled fulfillment counts as not delivered.
- Reconciliation on Shopify matches the refund note exactly: a person typing the same note on another refund makes it stop with an `ALERT` (duplicate). A full page of fulfillments (50), transactions (50) or refunds (100) is treated as "not sure", never as all of them.
- According to Shopify's announcement, an app's protected customer data access must be enabled again if the app has not used it for 60 days.
- For `cancel_order`, a reused key or a second request refused because the order is locked leaves no audit row (a reused key leaves one stderr line). For refunds both write a `refusal` row.
- Tool annotations such as `destructiveHint` are hints for the client, not a security layer.

More, with reasons: [docs/database.md](docs/database.md).

## Notes

- Built with the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`).
- `@modelcontextprotocol/inspector` is a pinned dev dependency for `npm run smoke`. Its `postinstall` script is intentionally **not** approved in npm's `allowScripts`: the CLI mode used here works without it.

## License

MIT