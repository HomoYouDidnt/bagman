-- A loan account's own rows are the loan's record, not money in or out. A car loan linked through the bank shows the
-- payment arriving and then its split into principal and interest, all as money in; they counted as income. The cash
-- moved on the account that paid it, where it is a loan payment (a transfer, migration 0022). Same rule as isSpend /
-- isIncome in src/lib/data.ts. The loan's rows still show on Transactions and feed the Debt page (paid, interest).

create or replace function public.money_rows(start_date date, end_date date default null)
returns table (date date, category_id uuid, spend numeric, income numeric)
language sql stable set search_path = '' as $$
  with b as (
    select (select id from public.categories where user_id is null and key = 'OTHER') as other,
           (select id from public.categories where user_id is null and key = 'INCOME') as income,
           public.home_currency() as home
  ), r as (
    select t.date, t.amount * public.fx(coalesce(t.currency, a.currency, b.home), b.home, t.date) as amount,
      coalesce(t.category_id, case when t.amount > 0 then b.other else b.income end) as category_id,
      not t.ignored and a.included and a.type is distinct from 'loan' as counted,
      coalesce(c.kind, case when t.amount > 0 then 'spend' else 'income' end) as kind
    from public.transactions t
    join public.accounts a on a.id = t.account_id
    left join public.categories c on c.id = t.category_id
    cross join b
    where t.user_id = (select auth.uid()) and t.date >= start_date and (end_date is null or t.date <= end_date)
  )
  select date, category_id,
    case when counted and kind = 'spend' and amount > 0 then amount else 0 end,
    case when counted and kind = 'income' and amount is not null then -amount else 0 end
  from r
$$;


-- Transactions page totals: a loan's rows count only when that loan is the account picked.
create or replace function public.txn_totals(q text default null, cat uuid default null, acct uuid default null, tag text default null, start_date date default null, end_date date default null)
returns table (money_out numeric, money_in numeric)
language sql stable set search_path = '' as $$
  select coalesce(sum(t.amount) filter (where t.amount > 0), 0), coalesce(-sum(t.amount) filter (where t.amount < 0), 0)
  from public.transactions t
  join public.accounts a on a.id = t.account_id
  left join public.categories c on c.id = t.category_id
  where t.user_id = (select auth.uid()) and not t.ignored and c.kind is distinct from 'transfer'
    and (a.type is distinct from 'loan' or acct = t.account_id)
    and (q is null or t.name ilike '%' || q || '%' or t.merchant_name ilike '%' || q || '%' or t.custom_name ilike '%' || q || '%')
    and (cat is null or t.category_id = cat)
    and (acct is null or t.account_id = acct)
    and (tag is null or t.tags @> array[tag])
    and (start_date is null or t.date >= start_date)
    and (end_date is null or t.date <= end_date)
$$;

-- Recurring "income" on a loan or a card: the payment landing on the debt (a car loan's PRINCIPAL and INTEREST, a card's
-- payment), which made a $4,000 "paycheck" out of a loan's opening balance. The paying account keeps the bill. Sync no
-- longer saves these (src/lib/sync.ts, recurring-save.ts); these rows are rebuilt from the bank, never edited by hand.
delete from public.recurring r using public.accounts a
where a.id = r.account_id and r.is_income and a.type in ('loan', 'credit');
