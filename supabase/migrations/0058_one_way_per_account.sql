-- 0.5.5: one real account brought in two ways counts once. Statement files, then SimpleFIN; SimpleFIN, then Plaid; Plaid,
-- then SimpleFIN: each way made its own accounts row, so the same money counted twice in every total.
--
-- A handover (account_handovers): when a new link's account is one the person already has another way (matched in
-- src/lib/handover-match.ts, made by src/lib/handover.ts or confirmed by the person), the new account takes over from
-- the date of its own first row (starts_on).
--   - The old account's rows from before that date move onto the new one (handover_moves keeps which), so the history
--     is one line, counted once. Pending rows stay: the old way settles or drops them itself.
--   - The old account is switched off (included = false), so its balance and its rows from that date on stop counting.
--     It stays on the Accounts page as switched off.
--   - Undo (undo_handover) moves exactly those rows back and switches the old account on again.
-- It keeps itself right as rows come in (settle_handover, after every insert):
--   - the new way reaches further back later (Plaid's history fills in after the first sync): starts_on moves back, and
--     moved rows from then on go back to the old account, where they no longer count;
--   - the old way sends more rows from before starts_on: they move too.
--   - the old way's sync writes a moved row again: it stays where the handover put it.
-- Never for an account the person switched off themselves, and nothing moves once they switch either side by hand.
--
-- A statement file imported into an account that already gets rows from a link (skip_linked_dupes): a file row with
-- the same amount as a linked row on that account, dated within 3 days, is already there and isn't added. Each linked
-- row stands in for one file row (import_matches), so two $5.00 coffees in the file and one at the bank add one.
-- Pending rows never match: they can still change or go.

create table if not exists public.account_handovers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  -- Removing the old connection keeps what moved (the rows are on the new account); removing the new one undoes it
  -- first (handover_before_delete), so its rows aren't deleted with it.
  from_account uuid not null references public.accounts on delete cascade,
  to_account uuid not null references public.accounts on delete cascade,
  starts_on date, -- the new account's first row; null when declined
  state text not null default 'active' check (state in ('active', 'undone', 'declined')),
  how text not null check (how in ('auto', 'confirmed', 'declined')),
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  check (from_account <> to_account),
  check ((state = 'declined') = (how = 'declined')),
  check (state = 'declined' or starts_on is not null)
);
-- One way per account: an account hands over once, and takes over from one other (two old ways would both move the
-- same history in).
create unique index if not exists account_handovers_from on public.account_handovers (from_account) where state = 'active';
create unique index if not exists account_handovers_to on public.account_handovers (to_account) where state = 'active';
create index if not exists account_handovers_user on public.account_handovers (user_id);

create table if not exists public.handover_moves (
  handover_id uuid not null references public.account_handovers on delete cascade,
  transaction_id uuid not null references public.transactions on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  primary key (handover_id, transaction_id)
);
create index if not exists handover_moves_txn on public.handover_moves (transaction_id);

create table if not exists public.import_matches (
  account_id uuid not null references public.accounts on delete cascade,
  import_key text not null,
  transaction_id uuid not null references public.transactions on delete cascade, -- the linked row the file row is
  user_id uuid not null references auth.users on delete cascade,
  primary key (account_id, import_key)
);
create unique index if not exists import_matches_txn on public.import_matches (transaction_id);

alter table public.account_handovers enable row level security;
alter table public.handover_moves enable row level security;
alter table public.import_matches enable row level security;
drop policy if exists "own" on public.account_handovers;
create policy "own" on public.account_handovers for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "own" on public.handover_moves;
create policy "own" on public.handover_moves for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "own" on public.import_matches;
create policy "own" on public.import_matches for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.account_handovers, public.handover_moves, public.import_matches from anon, authenticated;
grant select on public.account_handovers, public.handover_moves, public.import_matches to authenticated;
grant all on public.account_handovers, public.handover_moves, public.import_matches to service_role;

-- A moved row stays moved: the old way's sync writes its rows with their account again (an upsert on its own id).
-- The functions below set bagman.handover to move rows themselves.
create or replace function public.keep_handed_over() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(current_setting('bagman.handover', true), '') <> 'on' and exists (
    select 1 from public.handover_moves m join public.account_handovers h on h.id = m.handover_id
     where m.transaction_id = old.id and h.state = 'active' and h.to_account = old.account_id) then
    new.account_id := old.account_id;
  end if;
  return new;
end $$;
drop trigger if exists transactions_keep_handed_over on public.transactions;
create trigger transactions_keep_handed_over before update of account_id on public.transactions
  for each row when (old.account_id is distinct from new.account_id) execute function public.keep_handed_over();

-- The new account's first row of its own: not one a handover moved in, not one imported from a file.
create or replace function public.own_first_row(acct uuid) returns date
language sql stable security definer set search_path = '' as $$
  select min(x.date) from public.transactions x
   where x.account_id = acct and not x.manual
     and not exists (select 1 from public.handover_moves m join public.account_handovers h on h.id = m.handover_id
                      where m.transaction_id = x.id and h.state = 'active')
$$;

create or replace function public.settle_handover(h_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare h public.account_handovers; first date;
begin
  select * into h from public.account_handovers where id = h_id and state = 'active' for update;
  if not found then return; end if;
  -- Switched back on, or the new one switched off, by the person: theirs to decide, nothing moves.
  if (select a.included from public.accounts a where a.id = h.from_account)
     or not (select a.included from public.accounts a where a.id = h.to_account) then return; end if;
  perform set_config('bagman.handover', 'on', true);
  first := public.own_first_row(h.to_account);
  if first < h.starts_on then
    -- The new way now has these days itself: the moved copies go back to the old account, where they don't count.
    update public.transactions x set account_id = h.from_account
      from public.handover_moves m
     where m.handover_id = h.id and m.transaction_id = x.id and x.account_id = h.to_account and x.date >= first;
    delete from public.handover_moves m using public.transactions x
     where m.handover_id = h.id and x.id = m.transaction_id and x.account_id = h.from_account;
    update public.account_handovers set starts_on = first where id = h.id;
    h.starts_on := first;
  end if;
  -- The old account's settled rows from before the new one starts. A file row already on the new account (the same
  -- import key) stays behind rather than show twice.
  with moved as (
    update public.transactions x set account_id = h.to_account
     where x.account_id = h.from_account and x.user_id = h.user_id and x.date < h.starts_on and not x.pending
       and (x.import_key is null or not exists (
         select 1 from public.transactions y where y.account_id = h.to_account and y.import_key = x.import_key))
    returning x.id)
  insert into public.handover_moves (handover_id, transaction_id, user_id)
  select h.id, moved.id, h.user_id from moved on conflict do nothing;
  perform set_config('bagman.handover', '', true);
end $$;

-- new_acct takes over from old_acct. Called by the server for a sure match (auto) and by the person to confirm a
-- suggested one. A pair the person undid or declined is never made again on its own. Returns the handover's id.
create or replace function public.hand_over(new_acct uuid, old_acct uuid, auto boolean default false) returns uuid
language plpgsql security definer set search_path = '' as $$
declare n public.accounts; o public.accounts; me uuid := auth.uid(); h uuid;
begin
  select * into n from public.accounts where id = new_acct for update;
  select * into o from public.accounts where id = old_acct for update;
  if n.id is null or o.id is null or n.user_id <> o.user_id or (me is not null and n.user_id <> me) then
    raise exception 'Those accounts aren''t yours.' using errcode = '42501';
  end if;
  auto := auto and me is null;
  select id into h from public.account_handovers where from_account = o.id and to_account = n.id and state = 'active';
  if h is not null then
    perform public.settle_handover(h);
    return h;
  end if;
  if auto and exists (select 1 from public.account_handovers where from_account = o.id and to_account = n.id) then return null; end if;
  if n.id = o.id then raise exception 'That''s the same account.'; end if;
  if n.manual then raise exception 'A hand-added account can''t take over from another.'; end if;
  if not o.manual and o.item_id is not distinct from n.item_id then raise exception 'Those come from the same connection.'; end if;
  if not o.manual and n.type <> o.type then raise exception 'Those are different kinds of account.'; end if;
  if not o.included then raise exception '% is switched off. Switch it on first if it''s the same account.', coalesce(o.custom_name, o.name); end if;
  if not n.included then raise exception '% is switched off.', coalesce(n.custom_name, n.name); end if;
  if exists (select 1 from public.account_handovers where state = 'active' and (from_account in (o.id, n.id) or to_account = n.id)) then
    raise exception 'One of those accounts already took over or handed over.';
  end if;
  insert into public.account_handovers (user_id, from_account, to_account, starts_on, how)
  values (n.user_id, o.id, n.id, coalesce(public.own_first_row(n.id), current_date + 1), case when auto then 'auto' else 'confirmed' end)
  returning id into h;
  update public.accounts set included = false where id = o.id;
  perform public.settle_handover(h);
  return h;
end $$;

-- "Not the same account": the pair is never suggested or made again on its own.
create or replace function public.decline_handover(new_acct uuid, old_acct uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare n public.accounts; o public.accounts; me uuid := auth.uid();
begin
  select * into n from public.accounts where id = new_acct;
  select * into o from public.accounts where id = old_acct;
  if n.id is null or o.id is null or n.user_id <> o.user_id or (me is not null and n.user_id <> me) then
    raise exception 'Those accounts aren''t yours.' using errcode = '42501';
  end if;
  if n.id = o.id then raise exception 'That''s the same account.'; end if;
  insert into public.account_handovers (user_id, from_account, to_account, state, how)
  select n.user_id, o.id, n.id, 'declined', 'declined'
   where not exists (select 1 from public.account_handovers where from_account = o.id and to_account = n.id and state = 'declined');
end $$;

-- Puts one back exactly: the moved rows to the old account, the old account switched on.
create or replace function public.undo_handover_rows(h public.account_handovers) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform set_config('bagman.handover', 'on', true);
  update public.transactions x set account_id = h.from_account
    from public.handover_moves m
   where m.handover_id = h.id and m.transaction_id = x.id and x.account_id = h.to_account;
  delete from public.handover_moves where handover_id = h.id;
  update public.account_handovers set state = 'undone', ended_at = now() where id = h.id;
  update public.accounts set included = true where id = h.from_account;
  perform set_config('bagman.handover', '', true);
end $$;

create or replace function public.undo_handover(handover uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare h public.account_handovers; me uuid := auth.uid();
begin
  select * into h from public.account_handovers where id = handover for update;
  if h.id is null or (me is not null and h.user_id <> me) then raise exception 'I couldn''t find that.' using errcode = '42501'; end if;
  if h.state <> 'active' then raise exception 'That''s already undone.'; end if;
  -- Its rows moved on again with a later handover: that one first, or they'd come back to the wrong account.
  if exists (select 1 from public.account_handovers where from_account = h.to_account and state = 'active') then
    raise exception 'Undo the newer handover of that account first.';
  end if;
  perform public.undo_handover_rows(h);
end $$;

-- Removing the new connection deletes its accounts and their rows: undo first, so the moved history goes home and the
-- old account counts again. Left to go with it: when the new account had already handed over itself (its moved rows
-- live on the newer account), when the old account is going in the same delete, and when the person's whole login is.
create or replace function public.handover_before_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
declare h public.account_handovers;
begin
  if exists (select 1 from public.account_handovers where from_account = old.id and state = 'active')
     or not exists (select 1 from auth.users where id = old.user_id) then return old; end if;
  for h in select * from public.account_handovers where to_account = old.id and state = 'active' loop
    if exists (select 1 from public.accounts where id = h.from_account) then perform public.undo_handover_rows(h); end if;
  end loop;
  return old;
end $$;
drop trigger if exists accounts_handover_before_delete on public.accounts;
create trigger accounts_handover_before_delete before delete on public.accounts
  for each row execute function public.handover_before_delete();

-- After rows come in: settle any handover they touch (the new way's older history, the old way's late rows).
create or replace function public.settle_after_insert() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  for r in
    select distinct h.id from new_rows n join public.account_handovers h on h.state = 'active' and n.date < h.starts_on
      and ((h.to_account = n.account_id and not n.manual) or (h.from_account = n.account_id and not n.pending))
  loop
    perform public.settle_handover(r.id);
  end loop;
  return null;
end $$;
drop trigger if exists transactions_settle_handovers on public.transactions;
create trigger transactions_settle_handovers after insert on public.transactions
  referencing new table as new_rows for each statement execute function public.settle_after_insert();

-- A statement file into a linked account: rows the link already has aren't added. Only the person's own account
-- (otherwise row security refuses the insert as before), only file rows (manual, with an import key).
create or replace function public.skip_linked_dupes() returns trigger
language plpgsql security definer set search_path = '' as $$
declare hit uuid;
begin
  if not new.manual or new.import_key is null or new.user_id is null then return new; end if;
  if not exists (select 1 from public.accounts a where a.id = new.account_id and a.user_id = new.user_id and not a.manual)
     or (auth.uid() is not null and new.user_id <> auth.uid()) then return new; end if;
  -- The same file row again: it matched last time.
  if exists (select 1 from public.import_matches m where m.account_id = new.account_id and m.import_key = new.import_key) then return null; end if;
  select t.id into hit from public.transactions t
   where t.account_id = new.account_id and t.user_id = new.user_id and t.import_key is null and not t.pending
     and t.amount = new.amount and abs(t.date - new.date) <= 3
     and not exists (select 1 from public.import_matches m where m.transaction_id = t.id)
   order by abs(t.date - new.date), t.date, t.id
   limit 1;
  if hit is null then return new; end if;
  insert into public.import_matches (account_id, import_key, transaction_id, user_id) values (new.account_id, new.import_key, hit, new.user_id);
  return null;
end $$;
drop trigger if exists transactions_skip_linked_dupes on public.transactions;
create trigger transactions_skip_linked_dupes before insert on public.transactions
  for each row execute function public.skip_linked_dupes();

revoke execute on function public.keep_handed_over(), public.own_first_row(uuid), public.settle_handover(uuid),
  public.undo_handover_rows(public.account_handovers), public.handover_before_delete(), public.settle_after_insert(),
  public.skip_linked_dupes() from public, anon, authenticated;
grant execute on function public.settle_handover(uuid) to service_role;
revoke execute on function public.hand_over(uuid, uuid, boolean), public.decline_handover(uuid, uuid), public.undo_handover(uuid) from public, anon;
grant execute on function public.hand_over(uuid, uuid, boolean), public.decline_handover(uuid, uuid), public.undo_handover(uuid) to authenticated, service_role;

-- A pending row that gives way to its posted one (carry_pending, 0046) takes everything that points at it along. Only
-- settled rows move in a handover or stand in for a file row, so these two never point at a pending row today; they're
-- carried anyway, so a guard test (every table pointing at transactions is in carry_pending) stays true.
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
    update public.handover_moves m set transaction_id = p.to_id where m.transaction_id = p.from_id
      and not exists (select 1 from public.handover_moves x where x.handover_id = m.handover_id and x.transaction_id = p.to_id);
    update public.import_matches set transaction_id = p.to_id where transaction_id = p.from_id
      and not exists (select 1 from public.import_matches x where x.transaction_id = p.to_id);
    moved := moved + 1;
  end loop;
  return moved;
end $$;
revoke all on function public.carry_pending(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.carry_pending(uuid, jsonb) to service_role;
