-- A hand-added loan (an Affirm plan) paid from a linked bank account: each matching bank payment lowers what's owed.
-- pay_match: text to look for in the bank payment's name; pay_amount: the amount (blank = the monthly payment);
-- pay_day: the usual day of the month; owed_as_of: the day "Still owed" was last typed in. Only payments after it count,
-- since the typed amount already includes earlier ones.
alter table public.accounts
  add column if not exists pay_match text,
  add column if not exists pay_amount numeric check (pay_amount > 0),
  add column if not exists pay_day smallint check (pay_day between 1 and 31),
  add column if not exists owed_as_of date;
grant update (pay_match, pay_amount, pay_day) on public.accounts to authenticated;

-- Each bank transaction pays at most one loan. account_id null: marked "not a loan payment", so it isn't matched again.
-- Deleting the transaction (Plaid removed it, or a pending one posted under a new id) deletes its link.
create table if not exists public.loan_payments (
  transaction_id uuid primary key references public.transactions(id) on delete cascade,
  account_id uuid references public.accounts(id) on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  by_hand boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists loan_payments_account on public.loan_payments(account_id);
alter table public.loan_payments enable row level security;
drop policy if exists "own loan payments" on public.loan_payments;
create policy "own loan payments" on public.loan_payments for select to authenticated using (user_id = (select auth.uid()));
grant select on public.loan_payments to authenticated;

-- What linked bank payments have paid on a loan since its "Still owed" was typed. A payment stops counting if it's
-- ignored or moved to a category that isn't a transfer (loan payments are filed as transfers).
create or replace function public.loan_paid(public.accounts) returns numeric
language sql stable set search_path = '' as $$
  select coalesce(sum(t.amount), 0)
    from public.loan_payments p
    join public.transactions t on t.id = p.transaction_id
    left join public.categories c on c.id = t.category_id
   where p.account_id = $1.id and not t.ignored and t.amount > 0
     and t.date > coalesce($1.owed_as_of, '-infinity'::date)
     and coalesce(c.kind, 'transfer') = 'transfer'
$$;

create or replace function public.balance(public.accounts) returns numeric
language sql stable set search_path = '' as $$
  select case when $1.manual
    then coalesce($1.current_balance, 0) + case when $1.type in ('credit', 'loan') then 1 else -1 end
      * coalesce((select sum(t.amount) from public.transactions t where t.account_id = $1.id), 0)
      - case when $1.type in ('credit', 'loan') then public.loan_paid($1) else 0 end
    else $1.current_balance end
$$;

-- Typing "Still owed" starts the count over from today.
create or replace function public.set_manual_owed(account uuid, owed numeric) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if owed is null or owed < 0 then raise exception 'owed must be 0 or more'; end if;
  update public.accounts a
     set owed_as_of = current_date,
         current_balance = owed - case when a.type in ('credit', 'loan') then 1 else -1 end
           * coalesce((select sum(t.amount) from public.transactions t where t.account_id = a.id), 0)
   where a.id = account and a.user_id = (select auth.uid()) and a.manual;
  if not found then raise exception 'not a hand-added account of yours'; end if;
end $$;

-- Links new bank payments to loans: same amount, text found in the name, after the loan's "Still owed" date, posted,
-- not ignored. When two loans fit, the one whose usual day is closest wins, and a loan takes one payment per ~month.
create or replace function public.match_loan_payments_for(u uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare r record; n integer := 0;
begin
  for r in
    select t.id as tid, t.date, a.id as aid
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
                           where p.account_id = r.aid and abs(t2.date - r.date) < 20);
    insert into public.loan_payments (transaction_id, account_id, user_id) values (r.tid, r.aid, u);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.match_loan_payments_for(uuid) from public, anon, authenticated;
grant execute on function public.match_loan_payments_for(uuid) to service_role;

create or replace function public.match_loan_payments() returns integer
language sql security definer set search_path = '' as $$ select public.match_loan_payments_for((select auth.uid())) $$;
revoke all on function public.match_loan_payments() from public, anon;
grant execute on function public.match_loan_payments() to authenticated;

-- Link a bank payment to one of your hand-added loans by hand, or (account null) mark it as not a loan payment.
create or replace function public.link_loan_payment(txn uuid, account uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := (select auth.uid());
begin
  if not exists (select 1 from public.transactions t join public.accounts s on s.id = t.account_id
                  where t.id = txn and t.user_id = u and not s.manual) then
    raise exception 'not a bank transaction of yours';
  end if;
  if account is not null and not exists (select 1 from public.accounts a where a.id = account and a.user_id = u and a.manual and a.type in ('loan', 'credit')) then
    raise exception 'not a hand-added loan of yours';
  end if;
  insert into public.loan_payments (transaction_id, account_id, user_id, by_hand) values (txn, account, u, true)
  on conflict (transaction_id) do update set account_id = excluded.account_id, by_hand = true, created_at = now();
end $$;
revoke all on function public.link_loan_payment(uuid, uuid) from public, anon;
grant execute on function public.link_loan_payment(uuid, uuid) to authenticated;

-- Loans added by hand before this: what's owed counts from today. Affirm ones look for "affirm" on the day the
-- same amount last came out of the bank.
update public.accounts set owed_as_of = current_date where manual and owed_as_of is null;
update public.accounts set pay_match = 'affirm'
 where manual and type = 'loan' and pay_match is null and coalesce(custom_name, name) ilike '%affirm%';
update public.accounts a set pay_day = (
  select extract(day from t.date)::smallint
    from public.transactions t join public.accounts s on s.id = t.account_id and not s.manual
   where t.user_id = a.user_id and t.amount > 0 and abs(t.amount - a.debt_payment) < 0.005
     and position(lower(a.pay_match) in lower(coalesce(t.merchant_name, '') || ' ' || t.name)) > 0
   order by t.date desc limit 1)
 where a.manual and a.pay_match is not null and a.pay_day is null and a.debt_payment > 0;
