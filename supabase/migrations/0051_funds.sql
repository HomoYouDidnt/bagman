-- Named funds: savings goals like "Car repair" or "Health emergency", each with a target and what's put aside so far.
-- No real money moves: saved is a number the user keeps (by hand, or from "Saved so far" on the taper card). A fund can
-- also point at one of the user's own savings accounts, whose balance then counts toward it (src/lib/funds.ts).
--   saved_month, saved_month_amount  how much of that month's "saved so far" went into this fund, so the taper card
--                                    never offers the same money twice
create table if not exists public.funds (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 80),
  target numeric not null check (target > 0 and target < 10000000),
  saved numeric not null default 0 check (saved >= 0 and saved < 10000000),
  account_id uuid references public.accounts(id) on delete set null,
  sort integer not null default 0 check (sort between 0 and 10000),
  saved_month text check (saved_month is null or saved_month ~ '^\d{4}-\d{2}$'),
  saved_month_amount numeric not null default 0 check (saved_month_amount >= 0 and saved_month_amount < 10000000),
  created_at timestamptz not null default now()
);
-- One name per person, so "Car repair" always means one fund (Ask Bagman names funds by name).
create unique index if not exists funds_user_name on public.funds (user_id, lower(btrim(name)));
alter table public.funds enable row level security;
drop policy if exists "own funds" on public.funds;
create policy "own funds" on public.funds for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.funds from anon, authenticated;
grant select, insert, delete on public.funds to authenticated;
grant update (name, target, saved, account_id, sort, saved_month, saved_month_amount) on public.funds to authenticated;

-- A fund can only count one of the user's own accounts.
create or replace function public.fund_own_account() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.account_id is not null and not exists (
    select 1 from public.accounts a where a.id = new.account_id and a.user_id = new.user_id
  ) then
    raise exception 'That account isn''t yours.';
  end if;
  return new;
end $$;
revoke execute on function public.fund_own_account() from public, anon, authenticated;
drop trigger if exists funds_own_account on public.funds;
create trigger funds_own_account before insert or update of account_id, user_id on public.funds
  for each row execute function public.fund_own_account();
