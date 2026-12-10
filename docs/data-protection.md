# Data protection

What personal data Action Gateway reads and stores, why, for how long, and the terms a merchant accepts before
connecting a store. Shopify counts order ids and order totals as personal data (they can be linked to a customer),
so this page treats them that way too.

This page is a plain-language template, not legal advice. A real client agreement should be reviewed by a lawyer.

## What the gateway reads

From the store, with the read-only key (WooCommerce) or the read-only app (Shopify), only for the orders an agent
or an operator script asks about:

| Data | Used for |
|---|---|
| Order id, status, paid or not, currency, order total, amount already refunded | The policy decision |
| Delivery date (one date, no address) | The return window |
| Customer first name (WooCommerce `get_order` / `search_orders` only) | Shown to the agent, never stored |

The gateway never reads or stores last names, email addresses, phone numbers, postal addresses or payment details.
The Shopify apps (Shopify support is in development) are set up with Shopify's "Level 1" protected customer data
access only, without any "Level 2" field (name, email, phone, address), so Shopify does not give them these fields.

## What the gateway stores

In its own Postgres database (Supabase, region eu-central-1), per request: store id, order id, action, amount and
currency (refunds), idempotency key, request hash, decision, reason code, policy version, store refund id, status,
the transport or operator script that wrote it, and timestamps. The audit log also keeps the order as the policy
saw it (the fields in the table above, without the first name). No customer data is written into the store.

## Purpose

The data is used only to decide and record refunds and cancellations under the merchant's own policy, and to keep
an audit trail of those decisions. It is never sold, shared for advertising, used for profiling, or combined with
other data.

## Automated decisions

The policy applies the merchant's written rules (return window, auto-approve limit, order status) to one order. It
does not profile or score customers. Small refunds within the rules are approved automatically; everything else is
rejected with a reason or held for a person in the store, who can always handle the request by hand.

## Retention

- Demo deployment (stores `lumio-demo` and `lumio-shopify`, demo data only): all gateway rows are deleted by the
  database administrator by 31 December 2027 at the latest.
- Any other deployment sets its own retention period in its agreement with the merchant, before the first request.
- The audit log is append-only for the application. Deleting old rows is an administrator task (the database owner
  can do it; the app role cannot).

## Security

- In transit: TLS with full certificate verification to Postgres; HTTPS to Shopify; the local demo WooCommerce store
  is reached over HTTP on the same machine.
- At rest: Supabase encrypts database files and backups (AES-256).
- The app connects as a least-privilege role that cannot change or delete audit rows (proved by `npm run db:selftest`).
- Store keys and app secrets live only in the gitignored `.env`, entered through hidden prompts.

## Data processing terms (accepted by the merchant before a store is connected)

1. Roles: the merchant decides what the gateway may do (the policy file) and is responsible for its customers' data;
   the operator of the gateway processes that data only on the merchant's behalf.
2. Scope: only the data listed under "What the gateway reads", only for the purpose above.
3. Sub-processor: the database host (Supabase, eu-central-1). No other third party receives the data.
4. Retention: as agreed under "Retention"; on request the operator deletes the merchant's rows earlier.
5. Security: as described under "Security". The operator tells the merchant without delay about any incident that
   affects the merchant's data.
6. End: when the merchant disconnects the store, the operator deletes the merchant's rows within 30 days.

For the demo stores, Kamyab Systems is both the merchant and the operator and has accepted these terms.