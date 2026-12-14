-- Every Plaid bank link ever made, kept after the bank is removed. On Plaid's free Trial plan each link uses one of 10
-- for good: removing a bank never gives it back, and linking the same bank twice uses two. Bagman counts from this to
-- show "3 of 10 free bank links used" and to warn before a link is wasted (src/lib/link-guard.ts).
-- plaid_client: a short hash of the Plaid client ID the link was made with, so new Plaid keys start a new count.
-- Null for links made before this table existed; they count toward the keys in use now.
create table if not exists public.plaid_link_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  plaid_item_id text not null unique,
  institution_id text,
  institution_name text,
  env text not null,
  plaid_client text,
  created_at timestamptz not null default now()
);
alter table public.plaid_link_log enable row level security;
create policy "own link log" on public.plaid_link_log for select to authenticated using (user_id = auth.uid());
grant select on public.plaid_link_log to authenticated;

insert into public.plaid_link_log (user_id, plaid_item_id, institution_id, institution_name, env, created_at)
select user_id, plaid_item_id, institution_id, institution_name,
       case when access_token like 'access-production-%' then 'production'
            when access_token like 'access-sandbox-%' then 'sandbox' else 'other' end,
       created_at
from public.plaid_items
where provider = 'plaid'
on conflict (plaid_item_id) do nothing;
