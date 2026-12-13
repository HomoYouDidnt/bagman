-- Splits: one charge, several categories. An Amazon or Costco order is groceries, household and a gift in one card
-- charge. Each part has its own amount and category; what the parts don't cover keeps the charge's own category.
-- Parts are positive amounts in the charge's own currency and direction, and add up to no more than the charge.
-- money_rows and txn_totals count each part in its own category; src/lib/splits.ts does the same for the pages that
-- add up rows in JS (expandSplits in src/lib/data.ts). Change them together.
create table if not exists public.transaction_splits (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  transaction_id uuid not null references public.transactions(id) on delete cascade,
  amount numeric not null check (amount > 0 and amount < 10000000),
  category_id uuid references public.categories(id) on delete set null,
  note text check (note is null or length(note) <= 200),
  created_at timestamptz not null default now()
);
create index if not exists transaction_splits_txn on public.transaction_splits (transaction_id);
alter table public.transaction_splits enable row level security;
drop policy if exists "own splits" on public.transaction_splits;
create policy "own splits" on public.transaction_splits for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.transaction_splits from anon, authenticated;
grant select, insert, update (amount, category_id, note), delete on public.transaction_splits to authenticated;

drop trigger if exists category_owner on public.transaction_splits;
create trigger category_owner before insert or update of category_id, user_id on public.transaction_splits
  for each row execute function public.check_category_owner();

-- A part belongs to one of the user's own charges, and the parts never add up to more than the charge.
create or replace function public.split_fits() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  whole numeric;
  parts numeric;
begin
  select abs(t.amount) into whole from public.transactions t where t.id = new.transaction_id and t.user_id = new.user_id;
  if whole is null then
    raise exception 'That charge isn''t yours.';
  end if;
  select coalesce(sum(s.amount), 0) into parts from public.transaction_splits s
    where s.transaction_id = new.transaction_id and s.id <> new.id;
  if parts + new.amount > whole + 0.005 then
    raise exception 'The parts add up to more than the charge.' using errcode = '23514';
  end if;
  return new;
end $$;
revoke execute on function public.split_fits() from public, anon, authenticated;
drop trigger if exists split_fits on public.transaction_splits;
create trigger split_fits before insert or update of amount, transaction_id, user_id on public.transaction_splits
  for each row execute function public.split_fits();

-- Each charge as pieces: the part its own category keeps, then one piece per split part, signed like the charge.
-- A charge with no splits is one piece, the whole amount. If the bank later shrinks the charge below its parts (a
-- pending amount that posts lower), the charge's own piece is 0, never negative.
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
    case when counted and kind = 'spend' and amount > 0 then amount else 0 end,
    case when counted and kind = 'income' and amount is not null then -amount else 0 end
  from r
$$;

-- Transactions page totals, by piece: a part filed as a transfer drops out, and picking a category counts only the
-- pieces in it.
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
    and (q is null or t.name ilike '%' || q || '%' or t.merchant_name ilike '%' || q || '%' or t.custom_name ilike '%' || q || '%')
    and (cat is null or p.category_id = cat)
    and (acct is null or t.account_id = acct)
    and (tag is null or t.tags @> array[tag])
    and (start_date is null or t.date >= start_date)
    and (end_date is null or t.date <= end_date)
$$;
