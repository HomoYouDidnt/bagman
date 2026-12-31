-- 0.5.4: a bill the bank found but couldn't put a schedule on. Plaid calls a stream "UNKNOWN" when its days wander
-- (car insurance on the 6th one month and the 26th the next, or paid twice in a month when one was late); it has no
-- next date, so the calendar never put it on a day and the 60-day forecast counted every one of its charges in the
-- last 8 weeks as everyday spending instead. A sync now reads such a stream's own charges (readRhythm,
-- src/lib/recurring-find.ts) and keeps what they show apart from the bank's columns:
--   seen_frequency  the rhythm its charges keep (monthly when each of the last four months has one or two)
--   seen_next       the next charge on that rhythm, stepped on from the latest (its day is an estimate)
--   seen_amount     the middle of its last three charges (the bank's average carries old prices and part payments)
-- The home_* readers take them only while the bank has no schedule of its own and you haven't set one: yours wins,
-- then the bank's, then Bagman's reading. home_guessed says the day is Bagman's estimate, so pages can say "about".
-- Written only by a sync (the service key); nothing you change is touched.
alter table public.recurring add column if not exists seen_frequency text;
alter table public.recurring add column if not exists seen_next date;
alter table public.recurring add column if not exists seen_amount numeric;
alter table public.recurring drop constraint if exists recurring_seen_frequency_check;
alter table public.recurring add constraint recurring_seen_frequency_check
  check (seen_frequency is null or seen_frequency in ('WEEKLY', 'BIWEEKLY', 'SEMI_MONTHLY', 'MONTHLY', 'QUARTERLY', 'ANNUALLY'));
alter table public.recurring drop constraint if exists recurring_seen_amount_check;
alter table public.recurring add constraint recurring_seen_amount_check check (seen_amount is null or (seen_amount > 0 and seen_amount < 10000000));

-- The bank's schedule when it named one it keeps (the same six Bagman knows, lib/freq.ts), else null.
create or replace function public.bank_frequency(public.recurring) returns text
language sql immutable set search_path = '' as $$
  select case when $1.frequency in ('WEEKLY', 'BIWEEKLY', 'SEMI_MONTHLY', 'MONTHLY', 'QUARTERLY', 'ANNUALLY') then $1.frequency end
$$;

create or replace function public.home_frequency(public.recurring) returns text
language sql stable set search_path = '' as $$ select coalesce($1.my_frequency, public.bank_frequency($1), $1.seen_frequency, $1.frequency) $$;

create or replace function public.home_guessed(public.recurring) returns boolean
language sql stable set search_path = '' as $$
  select $1.my_frequency is null and $1.my_next is null and public.bank_frequency($1) is null and $1.seen_frequency is not null
$$;

create or replace function public.home_average(public.recurring) returns numeric
language sql stable set search_path = '' as $$
  select coalesce($1.my_amount,
    coalesce(case when public.bank_frequency($1) is null then $1.seen_amount end, $1.average_amount)
      * public.fx(coalesce((select a.currency from public.accounts a where a.id = $1.account_id), public.home_currency()), public.home_currency(), current_date))
$$;

-- As 0046, with Bagman's reading as the starting point when neither you nor the bank gave a next date: once it has
-- passed, the next one follows on the stream's schedule, the way a sync moves the bank's next_date forward.
create or replace function public.home_next(public.recurring) returns date
language sql stable set search_path = '' as $$
  with a as (select coalesce($1.my_next, case when $1.next_date is null and public.bank_frequency($1) is null then $1.seen_next end) as d, public.home_frequency($1) as f)
  select case
    when $1.my_next is null and ($1.next_date is not null or $1.seen_next is null or public.bank_frequency($1) is not null) then $1.next_date
    when a.d >= current_date then a.d
    when a.f = 'SEMI_MONTHLY' then (
      select min(x2) from (
        select (date_trunc('month', a.d) + make_interval(months => i))::date
               + least(x, extract(day from (date_trunc('month', a.d) + make_interval(months => i + 1) - interval '1 day'))::int) - 1 as x2
          from generate_series(0, 600) as i,
               unnest(array[extract(day from a.d)::int,
                            case when extract(day from a.d) > 15 then extract(day from a.d)::int - 15 else extract(day from a.d)::int + 15 end]) as x
      ) s where x2 >= current_date)
    else (
      select min(x2) from (
        select (case a.f
          when 'WEEKLY' then a.d + i * 7
          when 'BIWEEKLY' then a.d + i * 14
          when 'QUARTERLY' then (a.d + make_interval(months => i * 3))::date
          when 'ANNUALLY' then (a.d + make_interval(years => i))::date
          else (a.d + make_interval(months => i))::date end) as x2
        from generate_series(1, 600) as i
      ) s where x2 >= current_date)
  end from a
$$;

grant execute on function public.bank_frequency(public.recurring), public.home_frequency(public.recurring), public.home_guessed(public.recurring),
  public.home_average(public.recurring), public.home_next(public.recurring) to authenticated;
