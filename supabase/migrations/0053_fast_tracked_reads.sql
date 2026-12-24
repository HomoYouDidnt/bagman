-- 0.5.3: every read that asks for tracked rows (.eq("tracked", true), home_active) was 7 to 23 times slower than it
-- needed to be. 0048's functions carried "set search_path", and Postgres never inlines a function with a SET clause:
-- tracked(t) ran as its own function call for every row, each one switching search_path and back, and the
-- account_tracked() inside it read accounts through every accounts policy, the old partner one included.
--
-- Same rule, same answers (desktop/test/fast-reads.test.cjs compares every main read before and after):
--   account_tracked(id)   the account is switched on (no account, or one you can't see: counts).
--   tracked(...)          its account is tracked; home_tracked and home_active read it the same way.
--
-- The bodies are SQL-standard (RETURN ...), not text in quotes. Postgres parses them here, once, and binds every
-- table, function and operator now, with search_path empty: a caller's search_path can't change what they mean, so
-- they need no SET clause, and with none, tracked, home_tracked and home_active inline into the query that calls
-- them. They stay security invoker: they read with the caller's own rights and row security, as before.
-- account_tracked itself still runs once a row (a scalar subquery can't inline), but now as a plain call.
set local search_path = '';

create or replace function public.account_tracked(uuid) returns boolean
language sql stable
return coalesce((select a.included from public.accounts a where a.id = $1), true);

create or replace function public.tracked(public.transactions) returns boolean
language sql stable
return public.account_tracked($1.account_id);

create or replace function public.tracked(public.holdings) returns boolean
language sql stable
return public.account_tracked($1.account_id);

create or replace function public.home_tracked(public.recurring) returns boolean
language sql stable
return public.account_tracked($1.account_id);

create or replace function public.home_active(public.recurring) returns boolean
language sql stable
return $1.active and coalesce($1.status, '') <> 'TOMBSTONED' and ($1.ended_on is null or $1.ended_on > current_date)
  and public.account_tracked($1.account_id);

-- create or replace keeps each function's grants; said again so this file reads whole.
revoke execute on function public.account_tracked(uuid), public.tracked(public.transactions), public.tracked(public.holdings),
  public.home_tracked(public.recurring) from public, anon;
grant execute on function public.account_tracked(uuid), public.tracked(public.transactions), public.tracked(public.holdings),
  public.home_tracked(public.recurring), public.home_active(public.recurring) to authenticated, service_role;
