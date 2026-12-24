-- Refunds count against spending in their own category. Before this, money_rows counted only money out on a spend
-- category, so a $60 return to a store left the $60 purchase in Spending, Budgets and the typical month, while Home
-- ("Left this month") and the taper took it off. Now:
--   money_rows.spend      is signed: a charge on a spend category is positive, money back on one is negative.
--   money_by_month.spend  sums that per month and category and never goes below 0: a refund larger than the month's
--                         spending in that category (a return of something bought last month) is not negative spend,
--                         and it is never income either.
--   spend_by_day.spend    the same floor per day.
-- Everything else is as in 0042 (splits, home currency, loan rows, ignored rows, accounts switched off).
-- isSpendRow and netSpend (src/lib/spend-rule.ts) are the same rule in JS; change them together.
create or replace function public.money_rows(start_date date, end_date date default null)
returns table (date date, category_id uuid, spend numeric, income numeric)
language sql stable set search_path = '' as $$
  with b as (
    select (select id from public.categories where user_id is null and key = 'OTHER') as other,
           (select id from public.categories where user_id is null and key = 'INCOME') as income,
           public.home_currency() as home
  ), r as (
    select t.date, p.amount * public.fx(coalesce(t.currency, a.currency, b.home), b.home, t.date) as amount,
      coalesce(p.category_id, case when t.amount > 0 then b.other else b.income end) as category_id,
      not t.ignored and a.included and a.type is distinct from 'loan' as counted,
      coalesce(c.kind, case when t.amount > 0 then 'spend' else 'income' end) as kind
    from public.transactions t
    join public.accounts a on a.id = t.account_id
    cross join b
    cross join lateral (
      select sign(t.amount) * greatest(abs(t.amount) - coalesce((select sum(s.amount) from public.transaction_splits s where s.transaction_id = t.id), 0), 0) as amount,
        t.category_id
      union all
      select sign(t.amount) * s.amount, s.category_id from public.transaction_splits s where s.transaction_id = t.id
    ) p
    left join public.categories c on c.id = p.category_id
    where t.user_id = (select auth.uid()) and t.date >= start_date and (end_date is null or t.date <= end_date)
  )
  select date, category_id,
    case when counted and kind = 'spend' and amount is not null then amount else 0 end,
    case when counted and kind = 'income' and amount is not null then -amount else 0 end
  from r
$$;

-- By month and category. n counts every own row in the group, counted or not (pages use it for "months of data").
create or replace function public.money_by_month(start_date date, end_date date default null)
returns table (month date, category_id uuid, spend numeric, income numeric, n bigint)
language sql stable set search_path = '' as $$
  select date_trunc('month', date)::date, category_id, greatest(sum(spend), 0), sum(income), count(*)
  from public.money_rows(start_date, end_date) group by 1, 2
$$;

-- Spend per day, refunds taken off, never below 0.
create or replace function public.spend_by_day(start_date date, end_date date default null)
returns table (day date, spend numeric)
language sql stable set search_path = '' as $$
  select date, greatest(sum(spend), 0) from public.money_rows(start_date, end_date) group by 1
$$;
