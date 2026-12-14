-- Your own changes to what Bagman found, kept apart from what a sync writes, so no sync or re-detection undoes them.
--   recurring.ended_on        you said you cancelled it on this day: no payments from then on, history kept
--   recurring.my_*            your amount, schedule, next date and category for a repeating charge, over the bank's
--   cal_changes               one payment on the calendar: skipped, moved, paid, hidden, or a one-time item you added
--   action_log                every change made through Bagman's actions, by you or by Ask Bagman on your say, with
--                             what it takes to undo it
-- A sync only ever writes the bank's own columns (upsert of named columns), so none of these is touched by one.
alter table public.recurring add column if not exists ended_on date;
alter table public.recurring add column if not exists my_amount numeric check (my_amount is null or (my_amount > 0 and my_amount < 10000000));
alter table public.recurring add column if not exists my_frequency text
  check (my_frequency is null or my_frequency in ('WEEKLY', 'BIWEEKLY', 'SEMI_MONTHLY', 'MONTHLY', 'ANNUALLY'));
alter table public.recurring add column if not exists my_next date;
-- No foreign key: a second link to categories would make "category:categories(...)" ambiguous for every reader.
-- A category deleted later just falls back to the bank's.
alter table public.recurring add column if not exists my_category_id uuid;
grant update (ended_on, my_amount, my_frequency, my_next, my_category_id) on public.recurring to authenticated;
-- Every page and total reads a stream's amount through home_average, so your amount (already in your currency) wins
-- everywhere at once. A cancel also turns the stream off (active false), which every list of live charges already
-- honors; ended_on keeps the day for the calendar and the "it charged again" check.
create or replace function public.home_average(public.recurring) returns numeric
language sql stable set search_path = '' as $$
  select coalesce($1.my_amount,
    $1.average_amount * public.fx(coalesce((select a.currency from public.accounts a where a.id = $1.account_id), public.home_currency()), public.home_currency(), current_date))
$$;

create table if not exists public.cal_changes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  -- s: a repeating charge, l: a hand-added loan, p: planned money, once: a one-time item (op add)
  item text not null check (item ~ '^(s|l|p):[0-9a-f-]{36}$' or item = 'once'),
  op text not null check (op in ('skip', 'move', 'paid', 'hide', 'add')),
  on_date date,  -- the payment it changes, as the calendar had it
  to_date date,  -- move: where it goes; add: when it's due
  name text check (name is null or length(btrim(name)) between 1 and 80),
  amount numeric check (amount is null or (amount > 0 and amount < 10000000)),
  income boolean not null default false,
  created_at timestamptz not null default now(),
  check ((op = 'add') = (item = 'once')),
  check (op = 'add' or on_date is not null),
  check (op not in ('move', 'add') or to_date is not null),
  check (op <> 'add' or (name is not null and amount is not null))
);
-- One change per payment: a new one replaces the old.
create unique index if not exists cal_changes_one on public.cal_changes (user_id, item, on_date) where op <> 'add';
create index if not exists cal_changes_user on public.cal_changes (user_id);
alter table public.cal_changes enable row level security;
drop policy if exists "own cal_changes" on public.cal_changes;
create policy "own cal_changes" on public.cal_changes for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select, insert, delete on public.cal_changes to authenticated;
grant update (op, to_date, name, amount, income) on public.cal_changes to authenticated;
grant all on public.cal_changes to service_role;

create table if not exists public.action_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  at timestamptz not null default now(),
  action text not null check (length(action) <= 60),
  by text not null check (by in ('you', 'ai')),
  summary text not null check (length(summary) <= 300),
  undo jsonb,           -- the steps that put it back, null when it can't be undone
  undone_at timestamptz
);
create index if not exists action_log_user on public.action_log (user_id, at desc);
alter table public.action_log enable row level security;
drop policy if exists "own action_log" on public.action_log;
create policy "own action_log" on public.action_log for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select, insert on public.action_log to authenticated;
grant update (undone_at) on public.action_log to authenticated;
grant all on public.action_log to service_role;

-- Your schedule, next date and category win over the bank's the same way your amount does: every page and total reads
-- a stream through these (frequency:home_frequency, next_date:home_next, category:home_category(...)), and a test
-- (src/lib/recurring-reads.test.ts) fails if any read goes back to the bank's own columns.
create or replace function public.home_frequency(public.recurring) returns text
language sql stable set search_path = '' as $$ select coalesce($1.my_frequency, $1.frequency) $$;

-- A next date you set is a starting point: once it has passed, the next one follows from it on your schedule, the way a
-- sync moves the bank's next_date forward. Months step from the day you set, so the 31st falls on the 30th in a short
-- month and returns to the 31st after.
create or replace function public.home_next(public.recurring) returns date
language sql stable set search_path = '' as $$
  select case
    when $1.my_next is null then $1.next_date
    when $1.my_next >= current_date then $1.my_next
    else (
      select min(d) from (
        select (case coalesce($1.my_frequency, $1.frequency)
          when 'WEEKLY' then $1.my_next + i * 7
          when 'BIWEEKLY' then $1.my_next + i * 14
          when 'SEMI_MONTHLY' then $1.my_next + i * 15
          when 'QUARTERLY' then ($1.my_next + make_interval(months => i * 3))::date
          when 'ANNUALLY' then ($1.my_next + make_interval(years => i))::date
          else ($1.my_next + make_interval(months => i))::date end) as d
        from generate_series(1, 600) as i
      ) s where d >= current_date)
  end
$$;

-- A computed relationship: category:home_category(key, label) embeds your category if you set one, else the bank's.
create or replace function public.home_category(public.recurring) returns setof public.categories rows 1
language sql stable set search_path = '' as $$
  select c.* from public.categories c where c.id = coalesce($1.my_category_id, $1.category_id)
$$;

grant execute on function public.home_frequency(public.recurring), public.home_next(public.recurring), public.home_category(public.recurring) to authenticated;

-- You set its schedule or next date: you're vouching it still happens, so the bank's last charge (seen on its old
-- rhythm) can't mark it stopped. Pages read it as vouched:home_vouched next to last_date.
create or replace function public.home_vouched(public.recurring) returns boolean
language sql stable set search_path = '' as $$ select $1.my_frequency is not null or $1.my_next is not null $$;
grant execute on function public.home_vouched(public.recurring) to authenticated;
