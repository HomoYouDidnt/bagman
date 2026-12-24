-- 0.5.2: an account you switch off ("Include in totals", accounts.included) is nobody's money in Bagman, in the places
-- 0048 didn't reach. The review found:
--   - a hand-added loan matched, and counted, payments out of a switched-off account (someone else's checking paying
--     their own loan with the same name and amount), so what you owe read low;
--   - a fund could count a switched-off account's balance;
--   - Ask Bagman listed a switched-off account's holdings.
--
-- Loans. A payment counts toward a loan only while the account it came out of is switched on (loan_paid). Nothing is
-- changed or deleted: a link an older Bagman made from a switched-off account stays in loan_payments, the Debt page
-- shows it as "from <account>, which is switched off" with a way to take it off (link_loan_payment(txn, null), the
-- same "Not this loan" as before), and it counts again if you switch that account back on. The matcher no longer links
-- a switched-off account's payments, and such a link no longer keeps one of your own payments from matching near it.
-- Linking one by hand is refused.
create or replace function public.loan_paid(public.accounts) returns numeric
language sql stable set search_path = '' as $$
  select coalesce(sum(t.amount), 0)
    from public.loan_payments p
    join public.transactions t on t.id = p.transaction_id
    left join public.categories c on c.id = t.category_id
   where p.account_id = $1.id and not t.ignored and t.amount > 0
     and t.date > coalesce($1.owed_as_of, '-infinity'::date)
     and coalesce(c.kind, 'transfer') = 'transfer'
     and public.account_tracked(t.account_id)
$$;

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
      join public.accounts src on src.id = t.account_id and not src.manual and src.included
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
                           where p.account_id = r.aid and abs(t2.date - r.date) < greatest(r.gap, 5)
                             and public.account_tracked(t2.account_id));
    insert into public.loan_payments (transaction_id, account_id, user_id) values (r.tid, r.aid, u);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.match_loan_payments_for(uuid) from public, anon, authenticated;
grant execute on function public.match_loan_payments_for(uuid) to service_role;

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
  -- Taking a link off (account null) always works; tying a switched-off account's payment to a loan doesn't.
  if account is not null and not exists (select 1 from public.transactions t join public.accounts s on s.id = t.account_id
                                          where t.id = txn and s.included) then
    raise exception 'That payment is on an account you switched off, so it can''t pay a loan here. Switch the account on first.';
  end if;
  insert into public.loan_payments (transaction_id, account_id, user_id, by_hand) values (txn, account, u, true)
  on conflict (transaction_id) do update set account_id = excluded.account_id, by_hand = true, created_at = now();
end $$;
revoke all on function public.link_loan_payment(uuid, uuid) from public, anon;
grant execute on function public.link_loan_payment(uuid, uuid) to authenticated;

-- Funds. A new fund, or a fund changed to another account, can't count a switched-off one. A fund already pointing at an
-- account that's since been switched off is left as it is: it counts $0 from it and says why (src/lib/funds.ts).
create or replace function public.fund_own_account() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.account_id is not null and not exists (
    select 1 from public.accounts a where a.id = new.account_id and a.user_id = new.user_id
  ) then
    raise exception 'That account isn''t yours.';
  end if;
  if new.account_id is not null and (tg_op = 'INSERT' or new.account_id is distinct from old.account_id)
     and not public.account_tracked(new.account_id) then
    raise exception 'That account is switched off, so a fund can''t count it.';
  end if;
  return new;
end $$;
revoke execute on function public.fund_own_account() from public, anon, authenticated;

-- Holdings. tracked(holdings): its account is switched on. Readers ask .eq("tracked", true), as with transactions.
create or replace function public.tracked(public.holdings) returns boolean
language sql stable set search_path = '' as $$
  select public.account_tracked($1.account_id)
$$;
revoke execute on function public.tracked(public.holdings) from public, anon;
grant execute on function public.tracked(public.holdings) to authenticated, service_role;
