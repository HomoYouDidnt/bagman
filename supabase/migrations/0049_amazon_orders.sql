-- Amazon orders, split into the charges they really made (lib/amazon.ts). One order can reach the bank as several
-- charges (one per box), and one box can hold two orders (one charge each), so a single receipt can't be matched.
--   amazon_mail   every Amazon order, shipping and refund mail the receipt finder has read: what it said (each order's
--                 total, each box's total and orders, each refund), never the mail itself. Only the server reads it.
-- What the matcher finds becomes ordinary receipts (source 'email'), one per charge, with a note that says which
-- order and box it was. Their message_id starts with "amz", so the matcher knows which ones are its own.
create table if not exists public.amazon_mail (
  user_id uuid not null references auth.users on delete cascade,
  message_id text not null check (message_id ~ '^[A-Za-z0-9]{6,40}$'),
  kind text not null check (kind in ('order', 'ship', 'refund', 'other')),
  day date,
  data jsonb not null default '{}' check (jsonb_typeof(data) = 'object'),
  files jsonb not null default '[]' check (jsonb_typeof(files) = 'array' and jsonb_array_length(files) <= 2),
  created_at timestamptz not null default now(),
  primary key (user_id, message_id)
);
create index if not exists amazon_mail_day on public.amazon_mail (user_id, day desc);
alter table public.amazon_mail enable row level security;
revoke all on public.amazon_mail from anon, authenticated;
