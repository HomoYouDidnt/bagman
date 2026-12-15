-- 0.4.8: an account you switch off ("Include in totals", accounts.included) is out of every total, forecast, calendar
-- and question, not only the ones that remembered to check. Before this, money_rows checked it but the Transactions
-- totals, the calendar's repeat charges, the taper, the Home questions and the AI's lists did not, so a charge on an
-- account you switched off still showed up as yours.
--
-- One rule, read the same way everywhere:
--   account_tracked(id)        the account is switched on (no account, or one you can't see: counts).
--   tracked(transactions)      a row's account is tracked. Pages read it as .eq("tracked", true).
--   home_tracked(recurring)    a repeating charge's account is tracked; home_active includes it, so every reader that
--                              asks for running charges (.eq("home_active", true)) drops a switched-off account's.
-- The Transactions list, rules and the CSV still show every row, so you can see what a switched-off account did.
-- A guard test (src/lib/tracked-reads.test.ts) fails if a page reads transactions without the rule or a reason.
create or replace function public.account_tracked(uuid) returns boolean
language sql stable set search_path = '' as $$
  select coalesce((select a.included from public.accounts a where a.id = $1), true)
$$;
create or replace function public.tracked(public.transactions) returns boolean
language sql stable set search_path = '' as $$
  select public.account_tracked($1.account_id)
$$;
create or replace function public.home_tracked(public.recurring) returns boolean
language sql stable set search_path = '' as $$
  select public.account_tracked($1.account_id)
$$;
create or replace function public.home_active(public.recurring) returns boolean
language sql stable set search_path = '' as $$
  select $1.active and coalesce($1.status, '') <> 'TOMBSTONED' and ($1.ended_on is null or $1.ended_on > current_date)
    and public.account_tracked($1.account_id)
$$;
revoke execute on function public.account_tracked(uuid), public.tracked(public.transactions), public.home_tracked(public.recurring) from public, anon;
grant execute on function public.account_tracked(uuid), public.tracked(public.transactions), public.home_tracked(public.recurring),
  public.home_active(public.recurring) to authenticated, service_role;

-- The Transactions totals ("$X out · $Y in"): a switched-off account's rows are out, unless you filtered to that
-- account (then its own totals are what you asked for, as with a loan).
create or replace function public.txn_totals(q text default null, cat uuid default null, acct uuid default null, tag text default null, start_date date default null, end_date date default null)
returns table (money_out numeric, money_in numeric)
language sql stable set search_path = '' as $$
  select coalesce(sum(p.amount) filter (where p.amount > 0), 0), coalesce(-sum(p.amount) filter (where p.amount < 0), 0)
  from public.transactions t
  join public.accounts a on a.id = t.account_id
  cross join lateral (
    select sign(t.amount) * greatest(abs(t.amount) - coalesce((select sum(s.amount) from public.transaction_splits s where s.transaction_id = t.id), 0), 0) as amount,
      t.category_id
    union all
    select sign(t.amount) * s.amount, s.category_id from public.transaction_splits s where s.transaction_id = t.id
  ) p
  left join public.categories c on c.id = p.category_id
  where t.user_id = (select auth.uid()) and not t.ignored and c.kind is distinct from 'transfer'
    and (a.type is distinct from 'loan' or acct = t.account_id)
    and (a.included or acct = t.account_id)
    and (q is null or t.name ilike '%' || q || '%' or t.merchant_name ilike '%' || q || '%' or t.custom_name ilike '%' || q || '%')
    and (cat is null or p.category_id = cat)
    and (acct is null or t.account_id = acct)
    and (tag is null or t.tags @> array[tag])
    and (start_date is null or t.date >= start_date)
    and (end_date is null or t.date <= end_date)
$$;

-- "Totals leave out money in X": only for money the totals would count.
create or replace function public.fx_missing() returns setof text
language sql stable set search_path = '' as $$
  with h as (select public.home_currency() as home), c as (
    select a.currency as cur from public.accounts a where a.user_id = (select auth.uid()) and a.currency is not null and a.included
    union
    select distinct t.currency from public.transactions t where t.user_id = (select auth.uid()) and t.currency is not null and public.tracked(t)
  )
  select c.cur from c cross join h where c.cur <> h.home and public.fx(c.cur, h.home, current_date) is null
$$;
