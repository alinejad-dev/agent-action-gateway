-- 002_human_approval: approve / deny / expire for requests that wait for a person (Phase 3),
-- a separate database role for the approval process, two new audit event types,
-- and a fixed search_path for both trigger functions (Supabase Security Advisor warning).
-- Runs as postgres inside the runner's transaction. Design notes: docs/database.md

-- ============================================================
-- 1. New columns
-- ============================================================

alter table gateway.action_requests
  -- Slack user ID of the person who approved or denied (an ID, never a name).
  add column approver            text check (approver ~ '^[A-Z0-9]{2,32}$'),
  -- Set by the trigger from the database clock when approved / denied / expired.
  add column approval_decided_at timestamptz,
  -- Set once, when the request starts waiting for a person (database clock + policy minutes).
  add column expires_at          timestamptz,
  -- Where the approval message was posted, so it can be updated later.
  add column slack_channel       text check (slack_channel ~ '^[A-Z0-9]{2,32}$'),
  add column slack_message_ts    text check (slack_message_ts ~ '^[0-9]{1,12}\.[0-9]{1,8}$');

-- ============================================================
-- 2. New statuses and the rules around them
-- ============================================================

alter table gateway.action_requests drop constraint action_requests_status_check;
alter table gateway.action_requests add constraint action_requests_status_check check (status in (
  'in_progress', 'rejected', 'pending_approval', 'approved', 'denied', 'expired',
  'succeeded', 'failed', 'unknown', 'cancelled'));

-- Only a request that waited for a person can be approved, denied or expire.
alter table gateway.action_requests add constraint decided_means_needs_approval check (
  status not in ('approved', 'denied', 'expired') or decision is not distinct from 'NEEDS_APPROVAL');
-- A person's decision always names the person.
alter table gateway.action_requests add constraint person_decision_has_approver check (
  status not in ('approved', 'denied') or approver is not null);
-- The message reference is saved as a pair.
alter table gateway.action_requests add constraint slack_message_is_a_pair check (
  (slack_channel is null) = (slack_message_ts is null));

-- "approved" is still open: the refund has not been sent yet, so the order stays locked.
drop index gateway.action_requests_one_open_per_order;
create unique index action_requests_one_open_per_order
  on gateway.action_requests (store_id, order_id)
  where status in ('in_progress', 'pending_approval', 'approved', 'unknown');

-- ============================================================
-- 3. Trigger: allowed status changes + who may decide + fixed values
-- ============================================================

create or replace function gateway.action_requests_before_update() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status is distinct from old.status and not (
       (old.status = 'in_progress'
          and new.status in ('rejected', 'pending_approval', 'succeeded', 'failed', 'unknown'))
    or (old.status = 'pending_approval' and new.status in ('approved', 'denied', 'expired', 'cancelled'))
    or (old.status = 'approved' and new.status in ('rejected', 'succeeded', 'failed', 'unknown'))
    or (old.status = 'unknown' and new.status in ('succeeded', 'failed'))
  ) then
    raise exception 'action_requests: status change % -> % is not allowed', old.status, new.status
      using errcode = 'check_violation';
  end if;

  -- A person's decision: only the approval process, and only before the request expires.
  if new.status in ('approved', 'denied') and old.status = 'pending_approval' then
    if current_user <> 'gateway_approver' then
      raise exception 'action_requests: only gateway_approver can approve or deny (not %)', current_user
        using errcode = 'insufficient_privilege';
    end if;
    if old.expires_at is null or old.expires_at <= now() then
      raise exception 'action_requests: request % has no expiry or is expired', old.id
        using errcode = 'check_violation';
    end if;
  end if;
  -- Expire only after the expiry time.
  if new.status = 'expired' and old.status = 'pending_approval'
     and (old.expires_at is null or old.expires_at > now()) then
    raise exception 'action_requests: request % is not expired yet', old.id
      using errcode = 'check_violation';
  end if;

  -- The expiry is set once, together with "waiting for a person", and lies in the future.
  if new.expires_at is distinct from old.expires_at and not (
       old.expires_at is null and old.status = 'in_progress' and new.status = 'pending_approval'
       and new.expires_at > now()
  ) then
    raise exception 'action_requests: expires_at can only be set once, when the request starts waiting'
      using errcode = 'check_violation';
  end if;

  -- The approver is set only together with the decision.
  if new.approver is distinct from old.approver and not (
       old.approver is null and old.status = 'pending_approval' and new.status in ('approved', 'denied')
  ) then
    raise exception 'action_requests: approver can only be set with the decision'
      using errcode = 'check_violation';
  end if;

  -- The message reference is set once.
  if (old.slack_channel is not null or old.slack_message_ts is not null)
     and (new.slack_channel is distinct from old.slack_channel
          or new.slack_message_ts is distinct from old.slack_message_ts) then
    raise exception 'action_requests: the Slack message reference can only be set once'
      using errcode = 'check_violation';
  end if;

  -- Decision time from the database clock; nobody can write it directly.
  if new.status is distinct from old.status and new.status in ('approved', 'denied', 'expired') then
    new.approval_decided_at := now();
  else
    new.approval_decided_at := old.approval_decided_at;
  end if;

  new.updated_at := now();
  return new;
end;
$$;

-- Security Advisor: "Function Search Path Mutable" (the function body only uses raise).
alter function gateway.audit_log_append_only() set search_path = '';

-- ============================================================
-- 4. Audit log: two new event types
-- ============================================================
-- approval: a person approved or denied, or the request expired (outcome approved / denied / expired).
-- refusal:  a call that got no row of its own (key reused, order busy); request_id = the row that blocked it.

alter table gateway.audit_log drop constraint audit_log_event_type_check;
alter table gateway.audit_log add constraint audit_log_event_type_check check (event_type in (
  'decision', 'execution', 'replay', 'approval', 'refusal'));

-- ============================================================
-- 5. Approval role: decides and executes approved requests, cannot create requests
-- ============================================================

-- Created WITHOUT login, like gateway_app. The password is set outside the repo.
create role gateway_approver nologin connection limit 5;

grant usage on schema gateway to gateway_approver;

grant select on gateway.action_requests to gateway_approver;
grant update (status, decision, reason_code, policy_version, store_refund_id,
              approver, slack_channel, slack_message_ts)
  on gateway.action_requests to gateway_approver;
grant select, insert on gateway.audit_log to gateway_approver;

-- The server sets the expiry when a request starts waiting.
grant update (expires_at) on gateway.action_requests to gateway_app;

create policy approver_select on gateway.action_requests
  for select to gateway_approver using (true);
-- Only rows that wait for a person or were approved and not finished yet.
create policy approver_update_open on gateway.action_requests
  for update to gateway_approver
  using (status in ('pending_approval', 'approved'))
  with check (true);

create policy approver_select on gateway.audit_log
  for select to gateway_approver using (true);
create policy approver_insert on gateway.audit_log
  for insert to gateway_approver with check (true);

-- gateway_app: may also finish an approved row (reconcile after a crash), never write an approval event.
alter policy app_update_open on gateway.action_requests
  using (status in ('in_progress', 'pending_approval', 'approved', 'unknown'));
alter policy app_insert on gateway.audit_log
  with check (event_type <> 'approval');