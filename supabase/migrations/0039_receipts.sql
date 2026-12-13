-- Receipts: the ones Bagman finds in the user's own Gmail (read-only access, the same sign-in as the Affirm reader)
-- and the ones the user adds (a photo or a PDF). Each is matched to the bank charge it paid for.
--   receipts       one row per receipt. The files themselves sit in Bagman's data folder (receipts/), named by their
--                  SHA-256, never in the database; files lists them as [{file, name, mime, size}].
--   receipt_mail   every email the receipt finder has looked at, so none is read twice. Only the server reads it.
--   gmail_link.receipts_on    the user turned the receipt finder on (it's off until they do)
--   gmail_link.receipts_result  what its last read found
create table if not exists public.receipts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  source text not null check (source in ('email', 'upload')),
  message_id text check (message_id is null or message_id ~ '^[A-Za-z0-9]{6,40}$'),
  merchant text check (merchant is null or length(merchant) <= 120),
  amount numeric check (amount is null or (amount >= 0 and amount < 10000000)),
  -- what reached the card when store credit or a gift card paid part of the total (email receipts only)
  charged numeric check (charged is null or (charged > 0 and charged < 10000000)),
  receipt_date date,
  order_ref text check (order_ref is null or length(order_ref) <= 40),
  files jsonb not null default '[]' check (jsonb_typeof(files) = 'array' and jsonb_array_length(files) <= 10),
  transaction_id uuid references public.transactions(id) on delete set null,
  matched text not null default 'none' check (matched in ('none', 'auto', 'hand')),
  tax boolean not null default false,
  note text check (note is null or length(note) <= 500),
  hidden boolean not null default false,
  created_at timestamptz not null default now(),
  unique (user_id, message_id)
);
create index if not exists receipts_user_date on public.receipts (user_id, receipt_date desc);
create index if not exists receipts_txn on public.receipts (transaction_id) where transaction_id is not null;
alter table public.receipts enable row level security;
drop policy if exists "own receipts" on public.receipts;
create policy "own receipts" on public.receipts for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.receipts from anon, authenticated;
-- Files are written by the server only (it checks what each one is), so the user's own client can read, edit the
-- words and the match, and delete, but not add a row or point one at a file.
grant select, delete on public.receipts to authenticated;
grant update (merchant, amount, charged, receipt_date, transaction_id, matched, tax, note, hidden) on public.receipts to authenticated;

-- A receipt can only be matched to one of the user's own charges.
create or replace function public.receipt_own_txn() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.transaction_id is not null and not exists (
    select 1 from public.transactions t where t.id = new.transaction_id and t.user_id = new.user_id
  ) then
    raise exception 'That charge isn''t yours.';
  end if;
  return new;
end $$;
drop trigger if exists receipts_own_txn on public.receipts;
create trigger receipts_own_txn before insert or update of transaction_id, user_id on public.receipts
  for each row execute function public.receipt_own_txn();

create table if not exists public.receipt_mail (
  user_id uuid not null references auth.users on delete cascade,
  message_id text not null,
  kind text not null check (kind in ('receipt', 'not', 'same_order')),
  created_at timestamptz not null default now(),
  primary key (user_id, message_id)
);
alter table public.receipt_mail enable row level security;
revoke all on public.receipt_mail from anon, authenticated;

alter table public.gmail_link add column if not exists receipts_on boolean not null default false;
alter table public.gmail_link add column if not exists receipts_sync_at timestamptz;
alter table public.gmail_link add column if not exists receipts_error text;
alter table public.gmail_link add column if not exists receipts_result jsonb;
