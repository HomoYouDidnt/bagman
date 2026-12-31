-- 0.5.5: one charge brought in two ways counts once, pending or not.
--
-- 0058 kept an account to one way and skipped a statement row the link already had, but only for a settled link row
-- with the same amount. Three ways the same money still counted twice:
--   - a statement imported while the link still had the charge pending (a tip, a gas hold): the file row came in, the
--     pending row counted, and the posted row then came in beside the file row;
--   - the link's posted row arriving after the file row (the file was imported first);
--   - a handover's moved history meeting the new way's own rows at the start date, when the two ways date the same
--     charge a day or two apart.
--
-- A copy (transaction_copies) pairs a row that would count twice (copy_id) with the row that counts (of_id):
--   sure       same amount, within 3 days, from another way: the copy is hidden (ignored), nothing deleted
--   pending    a pending row that is the same charge as a settled row from another way (same amount, or the same words
--              in the description at any amount: holds and tips change it): hidden until the bank settles or drops it;
--              the settled row is checked again on its own when it comes
--   review     not sure (amounts a little apart with the same words): both count, and the person is asked
--   confirmed  the person said same charge: hidden
--   declined   the person said both are real, or undid a hide: both count and the pair is never flagged again
-- A settled row stands in for one copy, so two real $5.00 coffees on one day stay two when each way has both.
-- Past 3 days apart (an authorized date can lag), only the same amount at the same shop, and only as review.
-- Hiding uses ignored, so every total already leaves the copy out; releasing a copy (the pair deleted, declined, or
-- either row moved to another account) shows it again. Rows hidden by the person themselves are never touched.

create table if not exists public.transaction_copies (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  copy_id uuid not null references public.transactions on delete cascade,
  of_id uuid not null references public.transactions on delete cascade,
  how text not null check (how in ('sure', 'pending', 'review', 'confirmed', 'declined')),
  created_at timestamptz not null default now(),
  check (copy_id <> of_id)
);
create unique index if not exists transaction_copies_pair on public.transaction_copies (copy_id, of_id);
create unique index if not exists transaction_copies_hidden on public.transaction_copies (copy_id) where how in ('sure', 'pending', 'confirmed');
create unique index if not exists transaction_copies_stands on public.transaction_copies (of_id) where how in ('sure', 'confirmed');
create index if not exists transaction_copies_of on public.transaction_copies (of_id);
create index if not exists transaction_copies_user on public.transaction_copies (user_id);
alter table public.transaction_copies enable row level security;
drop policy if exists "own" on public.transaction_copies;
create policy "own" on public.transaction_copies for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.transaction_copies from anon, authenticated;
grant select on public.transaction_copies to authenticated;
grant all on public.transaction_copies to service_role;

-- "Both are real" said about a pending row: the bank's settled row for it must not be hidden silently afterwards.
-- SimpleFIN gives no tie from a pending row to its settled one, so the answer is kept against the counted row when the
-- pending row goes, and the settled row that looks like it is only asked about.
create table if not exists public.declined_holds (
  of_id uuid not null references public.transactions on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  date date not null,
  amount numeric not null,
  name text,
  created_at timestamptz not null default now()
);
create index if not exists declined_holds_of on public.declined_holds (of_id);
alter table public.declined_holds enable row level security;
revoke all on public.declined_holds from anon, authenticated;
grant all on public.declined_holds to service_role;

-- Words that say what was bought, for matching a bank's description with a statement's: lower case, letters only,
-- 3 letters or more, without the words every card line has.
create or replace function public.charge_words(t text) returns text[]
language sql immutable set search_path = '' as $$
  select coalesce(array_agg(distinct w), '{}') from regexp_split_to_table(lower(regexp_replace(coalesce(t, ''), '[^A-Za-z]+', ' ', 'g')), '\s+') w
   where length(w) >= 3 and w not in ('the', 'and', 'pos', 'debit', 'credit', 'purchase', 'card', 'ach', 'payment', 'pmt',
     'www', 'com', 'inc', 'llc', 'ltd', 'corp', 'recurring', 'online', 'pending', 'visa', 'mastercard', 'checkcard', 'check',
     'transfer', 'withdrawal', 'deposit', 'paypal', 'pay', 'store', 'usa', 'des', 'ind', 'web', 'auth', 'preauth', 'sale')
$$;
-- The shop, not the town: the first two words of each side that aren't card-line words.
create or replace function public.lead_words(t text) returns text[]
language sql immutable set search_path = '' as $$
  select coalesce(array_agg(w order by n), '{}') from (
    select w, n from regexp_split_to_table(lower(regexp_replace(coalesce(t, ''), '[^A-Za-z]+', ' ', 'g')), '\s+') with ordinality s(w, n)
     where w = any(public.charge_words(w)) order by n limit 2) x
$$;
create or replace function public.same_words(a public.transactions, b public.transactions) returns boolean
language sql immutable set search_path = '' as $$
  select public.lead_words(coalesce(nullif(a.merchant_name, ''), a.name)) && public.lead_words(coalesce(nullif(b.merchant_name, ''), b.name))
$$;

-- A row a handover moved onto its account (history from the old way).
create or replace function public.moved_in(t public.transactions) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.handover_moves m join public.account_handovers h on h.id = m.handover_id
                  where m.transaction_id = t.id and h.state = 'active' and h.to_account = t.account_id)
$$;

-- What a new row is a copy of, if anything: a settled row on the same account that came another way (a link's row
-- against a statement's or a handover's moved history; a statement's row against the link's own), money the same way,
-- within 3 days, not already standing in for another copy, never a pair the person declined.
create or replace function public.copy_of(n public.transactions, out of_id uuid, out how text)
language plpgsql stable security definer set search_path = '' as $$
declare f public.transactions; exact boolean; words boolean; ratio numeric; near boolean; taken boolean; typed boolean;
begin
  if n.manual and n.import_key is null then return; end if; -- typed in by hand: theirs, never a copy
  select x.* into f from public.transactions x
   where x.account_id = n.account_id and x.user_id = n.user_id and x.id <> n.id and not x.pending and not x.ignored
     and (x.amount > 0) = (n.amount > 0) and abs(x.date - n.date) <= 7
     -- past 3 days only the same amount and the same shop, and only ever asked about (an authorized date can lag 4+ days)
     and (abs(x.date - n.date) <= 3 or (x.amount = n.amount and public.same_words(x, n)))
     and (case when n.manual then not x.manual and not public.moved_in(x)
               else (x.manual and x.import_key is not null) or public.moved_in(x) end)
     -- a settled row stands in for one copy: one sure or confirmed, or one pending at its own amount
     and not exists (select 1 from public.transaction_copies c join public.transactions y on y.id = c.copy_id
                      where c.of_id = x.id and (c.how in ('sure', 'confirmed') or (c.how = 'pending' and y.amount = x.amount)))
     and (n.manual or not exists (select 1 from public.import_matches m where m.transaction_id = x.id))
     and not exists (select 1 from public.transaction_copies c where c.how = 'declined'
                      and ((c.copy_id = n.id and c.of_id = x.id) or (c.copy_id = x.id and c.of_id = n.id)))
   order by (abs(x.date - n.date) <= 3) desc, (x.amount = n.amount) desc, public.same_words(x, n) desc,
            exists (select 1 from public.import_matches m where m.transaction_id = x.id),
            (x.manual and x.import_key is null),
            abs(x.date - n.date), x.date, x.id
   limit 1;
  -- A settled row whose own pending row was already paired: that pair's row, whatever the gap (a hold over a long weekend).
  if f.id is null and not n.pending then
    select x.* into f from public.transaction_copies c
      join public.transactions p on p.id = c.copy_id
      join public.transactions x on x.id = c.of_id
     where c.how = 'pending' and c.user_id = n.user_id and p.account_id = n.account_id and p.id <> n.id and p.pending
       and p.manual = n.manual and abs(p.date - n.date) <= 3 and (p.amount = n.amount or public.same_words(p, n))
       and x.account_id = n.account_id and not x.ignored and (x.amount > 0) = (n.amount > 0)
       and not exists (select 1 from public.transaction_copies s where s.of_id = x.id and s.how in ('sure', 'confirmed'))
       and not exists (select 1 from public.import_matches m where m.transaction_id = x.id)
       and not exists (select 1 from public.transaction_copies d where d.how = 'declined'
                        and ((d.copy_id = n.id and d.of_id = x.id) or (d.copy_id = x.id and d.of_id = n.id)))
     order by (x.amount = n.amount) desc, abs(p.date - n.date), x.id
     limit 1;
  end if;
  if f.id is null then return; end if;
  exact := f.amount = n.amount;
  words := public.same_words(f, n);
  near := abs(f.date - n.date) <= 3 or exists (select 1 from public.transaction_copies c join public.transactions p on p.id = c.copy_id
                                                 where c.of_id = f.id and c.how = 'pending' and p.pending and abs(p.date - n.date) <= 3);
  ratio := abs(n.amount) / nullif(abs(f.amount), 0);
  taken := exists (select 1 from public.import_matches m where m.transaction_id = f.id);
  typed := f.manual and f.import_key is null;
  of_id := f.id;
  if n.pending and near and (exact or words) then how := 'pending';
  elsif not near then how := 'review';
  elsif exact then how := 'sure';
  elsif words and ratio between 0.7 and 1.43 then how := 'review';
  else of_id := null; return;
  end if;
  -- Not sure enough to hide: the link row already stands in for another statement row (a re-export), or the original
  -- is a row typed by hand in moved history.
  if (taken or typed) and how <> 'review' then how := 'review'; end if;
  -- The person said a pending row of this charge and this row are both real: its settled row is only asked about.
  if how in ('sure', 'pending') and not n.pending and (
       exists (select 1 from public.transaction_copies d join public.transactions h on h.id = d.copy_id
                where d.of_id = f.id and d.how = 'declined' and h.pending and h.id <> n.id and h.manual = n.manual
                  and abs(h.date - n.date) <= 3 and (h.amount = n.amount or public.same_words(h, n)))
    or exists (select 1 from public.declined_holds d
                where d.of_id = f.id and abs(d.date - n.date) <= 3
                  and (d.amount = n.amount or public.lead_words(d.name) && public.lead_words(coalesce(nullif(n.merchant_name, ''), n.name))))) then
    how := 'review';
  end if;
  -- At a handover, the old way still shows the new row's own twin from the start date on: maybe two real charges.
  if how in ('sure', 'pending') and not n.manual and public.moved_in(f) and exists (
       select 1 from public.account_handovers h join public.transactions o on o.account_id = h.from_account
        where h.to_account = n.account_id and h.state = 'active' and o.user_id = n.user_id and not o.pending
          and o.date >= h.starts_on and o.amount = n.amount and abs(o.date - n.date) <= 3) then
    how := 'review';
  end if;
end $$;

-- Hiding and showing follow the pair: a hiding pair hides its copy; a pair that stops hiding shows it again.
create or replace function public.copies_follow() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r public.transactions;
begin
  if tg_op in ('INSERT', 'UPDATE') and new.how in ('sure', 'pending', 'confirmed')
     and (tg_op = 'INSERT' or old.how not in ('sure', 'pending', 'confirmed')) then
    update public.transactions set ignored = true where id = new.copy_id and not ignored;
  end if;
  if tg_op in ('DELETE', 'UPDATE') and old.how in ('sure', 'pending', 'confirmed')
     and (tg_op = 'DELETE' or new.how not in ('sure', 'pending', 'confirmed')) then
    update public.transactions set ignored = false where id = old.copy_id and ignored;
    -- A pending copy let go (it settled or dropped): a settled row that came in while the pending one held this row
    -- looks again (SimpleFIN writes the settled row before it removes the pending one).
    if old.how = 'pending' then
      select * into r from public.transactions where id = old.of_id;
      if r.id is not null then perform public.recheck_copies(r.account_id, r.date - 7, r.date + 7); end if;
    end if;
  end if;
  return null;
end $$;
drop trigger if exists transaction_copies_follow on public.transaction_copies;
create trigger transaction_copies_follow after insert or update of how or delete on public.transaction_copies
  for each row execute function public.copies_follow();

-- Checks one row and records what it finds. Returns the pair's kind, or null.
create or replace function public.check_copy(t_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare n public.transactions; c record; r record; whole numeric;
begin
  select * into n from public.transactions where id = t_id;
  if n.id is null or n.ignored then return null; end if;
  if exists (select 1 from public.transaction_copies x where x.copy_id = n.id and x.how <> 'declined') then return null; end if;
  select * into c from public.copy_of(n);
  if c.of_id is null then return null; end if;
  insert into public.transaction_copies (user_id, copy_id, of_id, how) values (n.user_id, n.id, c.of_id, c.how)
  on conflict do nothing;
  -- An exact pending copy explains the settled row: pending rows matched on words alone (another visit, or a hold the
  -- exact one replaces) let go of it and look again.
  select amount into whole from public.transactions where id = c.of_id;
  if c.how = 'pending' and n.amount = whole then
    for r in select x.id, x.copy_id from public.transaction_copies x join public.transactions y on y.id = x.copy_id
              where x.of_id = c.of_id and x.how = 'pending' and y.amount <> whole loop
      delete from public.transaction_copies where id = r.id;
      perform public.check_copy(r.copy_id);
    end loop;
  end if;
  return c.how;
end $$;

-- A new row: is it a copy? A new statement row: is a pending link row a copy of it?
create or replace function public.flag_copies() returns trigger
language plpgsql security definer set search_path = '' as $$
declare p record; twin uuid; base text := regexp_replace(coalesce(new.import_key, ''), '\|\d+$', '');
begin
  if new.ignored or (new.manual and new.import_key is null) or new.user_id is null then return null; end if;
  if new.manual then
    -- A statement into a hand-added account has no other way to meet.
    if exists (select 1 from public.accounts a where a.id = new.account_id and a.manual) then return null; end if;
    -- The link's pending rows for this charge: the one at its amount if there is one, otherwise every hold with the
    -- same shop's words ($1 and $150 holds for one fill-up). 4 to 7 days apart: only asked about.
    for p in select x.id, abs(x.date - new.date) <= 3 as near, x.amount = new.amount as exact,
                    bool_or(x.amount = new.amount and abs(x.date - new.date) <= 3) over () as any_exact
               from public.transactions x
              where x.account_id = new.account_id and x.user_id = new.user_id and not x.manual and x.pending and not x.ignored
                and (x.amount > 0) = (new.amount > 0)
                and ((abs(x.date - new.date) <= 3 and (x.amount = new.amount or public.same_words(x, new)))
                     or (abs(x.date - new.date) <= 7 and x.amount = new.amount and public.same_words(x, new)))
                and not exists (select 1 from public.transaction_copies c where c.copy_id = x.id)
              order by (x.amount = new.amount) desc, abs(x.date - new.date), x.id loop
      if p.any_exact and not p.exact then continue; end if;
      insert into public.transaction_copies (user_id, copy_id, of_id, how)
      values (new.user_id, p.id, new.id, case when p.near then 'pending' else 'review' end) on conflict do nothing;
      exit when p.any_exact;
    end loop;
    -- The same row from another export of the statement (other keys): not sure, so the person is asked.
    if public.check_copy(new.id) is null then
      select x.id into twin from public.transactions x
       where x.account_id = new.account_id and x.user_id = new.user_id and x.id <> new.id and x.manual and x.import_key is not null
         and not x.ignored and x.amount = new.amount and abs(x.date - new.date) <= 3 and public.same_words(x, new)
         and regexp_replace(x.import_key, '\|\d+$', '') <> base
         and not (x.import_key like 'id:%' and new.import_key like 'id:%')
         and not exists (select 1 from public.transaction_copies c where c.copy_id = x.id and c.how <> 'declined')
       order by abs(x.date - new.date), x.id limit 1;
      if twin is not null then
        insert into public.transaction_copies (user_id, copy_id, of_id, how) values (new.user_id, new.id, twin, 'review') on conflict do nothing;
      end if;
    end if;
    return null;
  elsif not exists (select 1 from public.transactions f where f.account_id = new.account_id and f.import_key is not null)
        and not exists (select 1 from public.account_handovers h where h.to_account = new.account_id and h.state = 'active') then
    return null; -- one way only on this account: nothing to meet
  end if;
  perform public.check_copy(new.id);
  return null;
end $$;
drop trigger if exists transactions_flag_copies on public.transactions;
create trigger transactions_flag_copies after insert on public.transactions
  for each row execute function public.flag_copies();

-- A pending row going away keeps the person's "both are real" answer on the row it was paired with.
create or replace function public.keep_declined_holds() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.declined_holds (of_id, user_id, date, amount, name)
  select c.of_id, old.user_id, old.date, old.amount, coalesce(nullif(old.merchant_name, ''), old.name)
    from public.transaction_copies c where c.copy_id = old.id and c.how = 'declined';
  return old;
end $$;
drop trigger if exists transactions_keep_declined_holds on public.transactions;
create trigger transactions_keep_declined_holds before delete on public.transactions
  for each row when (old.pending) execute function public.keep_declined_holds();

-- A row that leaves its account (a handover moving it, or its undo) leaves its pairs: what it hid shows again.
create or replace function public.copies_leave() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.transaction_copies where how <> 'declined' and (copy_id = new.id or of_id = new.id);
  return null;
end $$;
drop trigger if exists transactions_copies_leave on public.transactions;
create trigger transactions_copies_leave after update of account_id on public.transactions
  for each row when (old.account_id is distinct from new.account_id) execute function public.copies_leave();

-- Checks an account's rows in a date window: where a handover's moved history meets the new way's own rows.
create or replace function public.recheck_copies(acct uuid, from_d date, to_d date) returns integer
language plpgsql security definer set search_path = '' as $$
declare r record; n integer := 0;
begin
  for r in select x.id from public.transactions x
            where x.account_id = acct and x.date between from_d and to_d and not x.manual and not x.ignored
              and not public.moved_in(x)
            order by x.pending, x.date, x.id loop
    if public.check_copy(r.id) is not null then n := n + 1; end if;
  end loop;
  return n;
end $$;

-- 0058's settle_handover, then the meeting point checked: the old way's moved rows just before the start date and
-- the new way's own rows just after it can be one charge dated a day or two apart.
create or replace function public.settle_handover(h_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare h public.account_handovers; first date;
begin
  select * into h from public.account_handovers where id = h_id and state = 'active' for update;
  if not found then return; end if;
  if (select a.included from public.accounts a where a.id = h.from_account)
     or not (select a.included from public.accounts a where a.id = h.to_account) then return; end if;
  perform set_config('bagman.handover', 'on', true);
  first := public.own_first_row(h.to_account);
  if first < h.starts_on then
    update public.transactions x set account_id = h.from_account
      from public.handover_moves m
     where m.handover_id = h.id and m.transaction_id = x.id and x.account_id = h.to_account and x.date >= first;
    delete from public.handover_moves m using public.transactions x
     where m.handover_id = h.id and x.id = m.transaction_id and x.account_id = h.from_account;
    update public.account_handovers set starts_on = first where id = h.id;
    h.starts_on := first;
  end if;
  with moved as (
    update public.transactions x set account_id = h.to_account
     where x.account_id = h.from_account and x.user_id = h.user_id and x.date < h.starts_on and not x.pending
       and (x.import_key is null or not exists (
         select 1 from public.transactions y where y.account_id = h.to_account and y.import_key = x.import_key))
    returning x.id)
  insert into public.handover_moves (handover_id, transaction_id, user_id)
  select h.id, moved.id, h.user_id from moved on conflict do nothing;
  perform set_config('bagman.handover', '', true);
  perform public.recheck_copies(h.to_account, h.starts_on - 3, h.starts_on + 3);
end $$;

-- The person's answer on a pair: same charge (hide the copy) or both real (show both, never ask again). Also undoes a
-- hide Bagman made on its own.
create or replace function public.answer_copy(pair uuid, same boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare c public.transaction_copies; me uuid := auth.uid();
begin
  select * into c from public.transaction_copies where id = pair for update;
  if c.id is null or (me is not null and c.user_id <> me) then raise exception 'I couldn''t find that.' using errcode = '42501'; end if;
  if same then
    if exists (select 1 from public.transaction_copies x where x.of_id = c.of_id and x.id <> c.id and x.how in ('sure', 'confirmed')) then
      raise exception 'That charge already stands in for another copy.';
    end if;
    update public.transaction_copies set how = 'confirmed' where id = c.id;
  else
    update public.transaction_copies set how = 'declined' where id = c.id;
  end if;
end $$;

-- 0058's carry_pending, plus pairs: a pending row's pair goes with the pending row (the settled row is checked on its
-- own when it comes in); a pair on the settled side (never pending today) moves like the rest.
create or replace function public.carry_pending(u uuid, pairs jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare p record; moved integer := 0;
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
    update public.handover_moves m set transaction_id = p.to_id where m.transaction_id = p.from_id
      and not exists (select 1 from public.handover_moves x where x.handover_id = m.handover_id and x.transaction_id = p.to_id);
    update public.import_matches set transaction_id = p.to_id where transaction_id = p.from_id
      and not exists (select 1 from public.import_matches x where x.transaction_id = p.to_id);
    -- Pairs: the person's own answer goes with the charge; Bagman's own hide doesn't (the app copies the pending row's
    -- ignored onto the settled row, so that is undone here and the settled row is checked on its own).
    if exists (select 1 from public.transaction_copies c where c.copy_id = p.from_id and c.how in ('confirmed', 'declined')) then
      delete from public.transaction_copies x where x.copy_id = p.to_id and x.how <> 'declined';
      update public.transaction_copies set copy_id = p.to_id where copy_id = p.from_id and how in ('confirmed', 'declined')
        and not exists (select 1 from public.transaction_copies x where x.copy_id = p.to_id);
      update public.transactions t set ignored = exists (select 1 from public.transaction_copies c where c.copy_id = p.to_id and c.how = 'confirmed')
       where t.id = p.to_id;
    elsif exists (select 1 from public.transaction_copies c where c.copy_id = p.from_id and c.how in ('sure', 'pending')) then
      update public.transactions set ignored = false where id = p.to_id and ignored
        and not exists (select 1 from public.transaction_copies c where c.copy_id = p.to_id and c.how in ('sure', 'pending', 'confirmed'));
      perform public.check_copy(p.to_id);
    end if;
    delete from public.transaction_copies where copy_id = p.from_id and how <> 'declined';
    update public.transaction_copies set of_id = p.to_id where of_id = p.from_id
      and not exists (select 1 from public.transaction_copies x where x.of_id = p.to_id and x.how in ('sure', 'confirmed'));
    update public.declined_holds set of_id = p.to_id where of_id = p.from_id;
    moved := moved + 1;
  end loop;
  return moved;
end $$;
revoke all on function public.carry_pending(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.carry_pending(uuid, jsonb) to service_role;

revoke execute on function public.copy_of(public.transactions), public.check_copy(uuid), public.flag_copies(),
  public.copies_follow(), public.copies_leave(), public.keep_declined_holds(), public.recheck_copies(uuid, date, date), public.moved_in(public.transactions),
  public.settle_handover(uuid) from public, anon, authenticated;
grant execute on function public.settle_handover(uuid), public.recheck_copies(uuid, date, date), public.check_copy(uuid) to service_role;
revoke execute on function public.answer_copy(uuid, boolean) from public, anon;
grant execute on function public.answer_copy(uuid, boolean) to authenticated, service_role;
