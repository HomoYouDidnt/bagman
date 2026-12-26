-- 0.5.3: Sync now asks each bank for anything new (Plaid's /transactions/refresh, src/lib/refresh.ts).
-- refresh_asked_at: the last ask, so a bank is asked at most once in 15 minutes however often Sync now is pressed.
-- refresh_blocked: "keys" (the add-on isn't on these Plaid keys), "bank" (this bank doesn't take asks) or "credits"
-- (Plaid's allowance is used up), with when and for which keys (a one-way tag, never the keys): not asked again for a
-- day, or until other keys are in. Only the server's secret key reads these, like access_token: no grant to the app's
-- sign-in.
alter table public.plaid_items add column if not exists refresh_asked_at timestamptz;
alter table public.plaid_items add column if not exists refresh_blocked text;
alter table public.plaid_items add column if not exists refresh_blocked_at timestamptz;
alter table public.plaid_items add column if not exists refresh_blocked_keys text;
alter table public.plaid_items drop constraint if exists plaid_items_refresh_blocked;
alter table public.plaid_items add constraint plaid_items_refresh_blocked check (refresh_blocked is null or refresh_blocked in ('keys', 'bank', 'credits'));
