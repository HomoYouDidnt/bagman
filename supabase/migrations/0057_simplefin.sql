-- 0.5.5: SimpleFIN, a way in without a Plaid developer account (src/lib/providers/simplefin.ts). Its connection is a
-- plaid_items row with provider 'simplefin'; access_token holds its access URL sealed with the desktop app's key.
-- feed_calls: when Bagman asked SimpleFIN, so the Bridge's 24-a-day line is never crossed however often Sync now is
-- pressed (past it the Bridge turns the token off, and the person needs a new one). Only the server's secret key reads
-- it, like access_token: no grant to the app's sign-in.
alter table public.plaid_items add column if not exists feed_calls timestamptz[] not null default '{}';
alter table public.plaid_items drop constraint if exists plaid_items_provider;
alter table public.plaid_items add constraint plaid_items_provider check (provider in ('plaid', 'akahu', 'enablebanking', 'basiq', 'belvo', 'simplefin'));
