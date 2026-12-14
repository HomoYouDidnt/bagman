-- 0.4.5: fixes from an outside review of Bagman's math. Each piece names what went wrong.

-- 1. A cancel dated ahead ("I cancelled, it ends on the 20th") left the charge active for ever in every list that
-- only checked active. home_active is the one test: on, not stopped, and not past the day you said it ended.
-- Pages read it as .eq("home_active", true); a test (recurring-reads.test.ts) fails if one checks active alone.
create or replace function public.home_active(public.recurring) returns boolean
language sql stable set search_path = '' as $$
  select $1.active and coalesce($1.status, '') <> 'TOMBSTONED' and ($1.ended_on is null or $1.ended_on > current_date)
$$;
grant execute on function public.home_active(public.recurring) to authenticated;

-- 2. Every three months is a schedule Bagman finds and the calendar shows, but you couldn't set it.
do $$
declare c text;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.recurring'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%my_frequency%'
  loop
    execute format('alter table public.recurring drop constraint %I', c);
  end loop;
end $$;
alter table public.recurring add constraint recurring_my_frequency_check
  check (my_frequency is null or my_frequency in ('WEEKLY', 'BIWEEKLY', 'SEMI_MONTHLY', 'MONTHLY', 'QUARTERLY', 'ANNUALLY'));

-- 3. Twice a month stepped on 15 days at a time from your date, so the 1st and 16th drifted to the 31st and the 15th
-- within a few months. Now it's the same two days every month (your day and 15 from it), the calendar's own rule;
-- the 31st is the month's last day in a short month.
create or replace function public.home_next(public.recurring) returns date
language sql stable set search_path = '' as $$
  select case
    when $1.my_next is null then $1.next_date
    when $1.my_next >= current_date then $1.my_next
    when coalesce($1.my_frequency, $1.frequency) = 'SEMI_MONTHLY' then (
      select min(d) from (
        select (date_trunc('month', $1.my_next) + make_interval(months => i))::date
               + least(x, extract(day from (date_trunc('month', $1.my_next) + make_interval(months => i + 1) - interval '1 day'))::int) - 1 as d
          from generate_series(0, 600) as i,
               unnest(array[extract(day from $1.my_next)::int,
                            case when extract(day from $1.my_next) > 15 then extract(day from $1.my_next)::int - 15 else extract(day from $1.my_next)::int + 15 end]) as x
      ) s where d >= current_date)
    else (
      select min(d) from (
        select (case coalesce($1.my_frequency, $1.frequency)
          when 'WEEKLY' then $1.my_next + i * 7
          when 'BIWEEKLY' then $1.my_next + i * 14
          when 'QUARTERLY' then ($1.my_next + make_interval(months => i * 3))::date
          when 'ANNUALLY' then ($1.my_next + make_interval(years => i))::date
          else ($1.my_next + make_interval(months => i))::date end) as d
        from generate_series(1, 600) as i
      ) s where d >= current_date)
  end
$$;

-- 4. A payment you changed by hand on an Affirm loan was put back by the next Gmail read. pay_by_hand marks a loan
-- whose payment, day or next date you set: Affirm's mail still updates what's owed, never those. Set by any edit you
-- make (a page or Ask Bagman), not by a sync; an edit that sets pay_by_hand itself (undo) is left as it says.
alter table public.accounts add column if not exists pay_by_hand boolean not null default false;
grant update (pay_by_hand) on public.accounts to authenticated;
create or replace function public.mark_pay_by_hand() returns trigger
language plpgsql set search_path = '' as $$
begin
  if current_user = 'authenticated' and new.pay_by_hand is not distinct from old.pay_by_hand
     and (new.pay_amount is distinct from old.pay_amount or new.pay_day is distinct from old.pay_day
          or new.pay_next is distinct from old.pay_next or new.debt_payment is distinct from old.debt_payment) then
    new.pay_by_hand := true;
  end if;
  return new;
end $$;
drop trigger if exists accounts_pay_by_hand on public.accounts;
create trigger accounts_pay_by_hand before update on public.accounts for each row execute function public.mark_pay_by_hand();

-- 5. Pay-in-4 plans are paid every two weeks, but a bank payment within 20 days of the last one was never counted,
-- so every other payment was missed. The gap allowed now follows the plan's own schedule (two weeks: 11 days).
create or replace function public.match_loan_payments_for(u uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare r record; n integer := 0;
begin
  for r in
    select t.id as tid, t.date, a.id as aid,
           least(20, coalesce((select min(g.d2 - g.d1) - 3 from (
             select (e->>'date')::date as d1, lead((e->>'date')::date) over (order by (e->>'date')::date) as d2
               from public.affirm_plans ap, jsonb_array_elements(ap.schedule) e
              where ap.account_id = a.id and ap.user_id = a.user_id and jsonb_typeof(ap.schedule) = 'array') g
             where g.d2 is not null), 20)) as gap
      from public.accounts a
      join public.transactions t on t.user_id = a.user_id
      join public.accounts src on src.id = t.account_id and not src.manual
      left join public.categories c on c.id = t.category_id
     where a.user_id = u and a.manual and a.type in ('loan', 'credit')
       and coalesce(a.pay_match, '') <> '' and coalesce(a.pay_amount, a.debt_payment) > 0
       and abs(t.amount - coalesce(a.pay_amount, a.debt_payment)) < 0.005
       and t.amount > 0 and not t.pending and not t.ignored and coalesce(c.kind, 'transfer') = 'transfer'
       and t.date > coalesce(a.owed_as_of, '-infinity'::date)
       and position(lower(a.pay_match) in lower(coalesce(t.merchant_name, '') || ' ' || t.name || ' ' || coalesce(t.custom_name, ''))) > 0
       and not exists (select 1 from public.loan_payments p where p.transaction_id = t.id)
     order by case when a.pay_day is null then 0
                   else least(abs(extract(day from t.date)::int - a.pay_day), 31 - abs(extract(day from t.date)::int - a.pay_day)) end,
              t.date
  loop
    continue when exists (select 1 from public.loan_payments p where p.transaction_id = r.tid);
    continue when exists (select 1 from public.loan_payments p join public.transactions t2 on t2.id = p.transaction_id
                           where p.account_id = r.aid and abs(t2.date - r.date) < greatest(r.gap, 5));
    insert into public.loan_payments (transaction_id, account_id, user_id) values (r.tid, r.aid, u);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.match_loan_payments_for(uuid) from public, anon, authenticated;
grant execute on function public.match_loan_payments_for(uuid) to service_role;

-- 6. A pending charge that posts comes back under a new id, and the pending row is deleted. Whatever the user hung on
--    the pending row moves to the posted one first: its splits, its receipt, and a loan payment they marked by hand.
--    Every table that points at transactions is handled here; test/e2e-postgrest.test.cjs fails when a new one isn't.
--    Splits move only while they still fit the posted amount (a tip can change it); otherwise the charge keeps its own
--    category, as it would with no splits.
create or replace function public.carry_pending(u uuid, pairs jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  p record;
  moved integer := 0;
begin
  for p in
    select old.id as from_id, new.id as to_id, abs(new.amount) as whole
      from jsonb_array_elements(pairs) j
      join public.transactions old on old.user_id = u and old.plaid_transaction_id = j->>'pending'
      join public.transactions new on new.user_id = u and new.plaid_transaction_id = j->>'posted'
     where old.id <> new.id
  loop
    if (select coalesce(sum(s.amount), 0) from public.transaction_splits s where s.transaction_id = p.from_id) <= p.whole + 0.005
       and not exists (select 1 from public.transaction_splits s where s.transaction_id = p.to_id) then
      update public.transaction_splits set transaction_id = p.to_id where transaction_id = p.from_id;
    end if;
    update public.receipts set transaction_id = p.to_id where transaction_id = p.from_id;
    insert into public.loan_payments (transaction_id, account_id, user_id, by_hand, created_at)
      select p.to_id, lp.account_id, lp.user_id, lp.by_hand, lp.created_at from public.loan_payments lp
       where lp.transaction_id = p.from_id and lp.by_hand
    on conflict (transaction_id) do nothing;
    moved := moved + 1;
  end loop;
  return moved;
end $$;
revoke all on function public.carry_pending(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.carry_pending(uuid, jsonb) to service_role;
