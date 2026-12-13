-- Affirm plans read from the user's own Gmail (read-only access, Affirm's signed mail only). See src/lib/affirm.ts.
--   gmail_link     the sign-in: the user's own Google client ID and secret and the refresh token, sealed with a key only
--                  the desktop app holds (BAGMAN_VAULT_KEY). No policies: only the server can read it, and only sealed.
--   affirm_events  one row per email read (kind "other" for mail that isn't about a plan), so no email is read twice
--   affirm_plans   each plan as the emails show it now
-- A hand-added loan linked to a plan (affirm_loan_id) takes what's owed from the plan, not from bank payments, so a
-- payment is never counted twice.
create table if not exists public.gmail_link (
  user_id uuid primary key references auth.users on delete cascade,
  box text not null check (length(box) < 8192),
  email text,
  connected_at timestamptz,
  last_sync_at timestamptz,
  last_error text,
  last_result jsonb,
  updated_at timestamptz not null default now()
);
alter table public.gmail_link enable row level security;
revoke all on public.gmail_link from anon, authenticated;

create table if not exists public.affirm_events (
  user_id uuid not null references auth.users on delete cascade,
  message_id text not null,
  kind text not null check (kind in ('plan', 'payment', 'autopay', 'refund', 'payoff', 'other')),
  loan_id text,
  merchant text,
  amount numeric,
  event_date date,
  data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  primary key (user_id, message_id)
);
create index if not exists affirm_events_loan on public.affirm_events (user_id, loan_id);
alter table public.affirm_events enable row level security;
drop policy if exists "own affirm events" on public.affirm_events;
create policy "own affirm events" on public.affirm_events for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.affirm_events from anon, authenticated;
grant select on public.affirm_events to authenticated;

create table if not exists public.affirm_plans (
  user_id uuid not null references auth.users on delete cascade,
  loan_id text not null,
  merchant text,
  amount numeric,
  total numeric,
  finance_charge numeric,
  schedule jsonb not null default '[]',
  status text not null check (status in ('open', 'paid', 'unknown')),
  paid numeric not null default 0,
  remaining numeric,
  next_due date,
  next_amount numeric,
  per_payment numeric,
  account_id uuid references public.accounts(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (user_id, loan_id)
);
alter table public.affirm_plans enable row level security;
drop policy if exists "own affirm plans" on public.affirm_plans;
create policy "own affirm plans" on public.affirm_plans for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.affirm_plans from anon, authenticated;
grant select on public.affirm_plans to authenticated;

alter table public.accounts add column if not exists affirm_loan_id text;
create unique index if not exists accounts_affirm_loan on public.accounts (user_id, affirm_loan_id) where affirm_loan_id is not null;

create or replace function public.balance(public.accounts) returns numeric
language sql stable set search_path = '' as $$
  select case
    when $1.manual and $1.affirm_loan_id is not null then coalesce($1.current_balance, 0)
    when $1.manual
    then coalesce($1.current_balance, 0) + case when $1.type in ('credit', 'loan') then 1 else -1 end
      * coalesce((select sum(t.amount) from public.transactions t where t.account_id = $1.id), 0)
      - case when $1.type in ('credit', 'loan') then public.loan_paid($1) else 0 end
    else $1.current_balance end
$$;
