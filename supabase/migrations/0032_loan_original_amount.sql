-- What a loan started at, so the Debt page can show how much is paid off. Bank feeds on the transactions product
-- don't send it, so the user types it on the Debt page.
alter table public.accounts add column if not exists original_amount numeric check (original_amount >= 0);
grant update (original_amount) on public.accounts to authenticated;

-- What a hand-added account owes now, typed in, whatever its transactions add up to. Own manual accounts only:
-- a linked account's balance comes from the bank on every sync.
create or replace function public.set_manual_owed(account uuid, owed numeric) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if owed is null or owed < 0 then raise exception 'owed must be 0 or more'; end if;
  update public.accounts a
     set current_balance = owed - case when a.type in ('credit', 'loan') then 1 else -1 end
       * coalesce((select sum(t.amount) from public.transactions t where t.account_id = a.id), 0)
   where a.id = account and a.user_id = (select auth.uid()) and a.manual;
  if not found then raise exception 'not a hand-added account of yours'; end if;
end $$;
revoke all on function public.set_manual_owed(uuid, numeric) from public, anon;
grant execute on function public.set_manual_owed(uuid, numeric) to authenticated;
