-- 0.5.3: partner sharing (0009) goes. It let one person share accounts with a partner by invite, but Bagman never had
-- a screen to invite or accept, nothing calls accept_share or reads shares, and its "partner reads shared" policies
-- still ran on every read of accounts, transactions, recurring charges and holdings (a security definer call that
-- read shares, once a query, and once a row under tracked()). Each table's "own" policy stays, so a signed-in person
-- still sees only their own rows (desktop/test/fast-reads.test.cjs checks it, a former partner included).
--
-- No row is deleted. The shares table and accounts.shared stay as they are, with whatever is in them; nothing reads
-- or writes them from the app now, so the app's sign-in loses its access to them.
drop policy if exists "partner reads shared" on public.accounts;
drop policy if exists "partner reads shared" on public.transactions;
drop policy if exists "partner reads shared" on public.recurring;
drop policy if exists "partner reads shared" on public.holdings;

-- owner_label (the owner's email on a shared account) and institution_name (the bank's name for a partner, who
-- couldn't read plaid_items) were computed columns for partners; the app reads neither. accept_share took an invite.
drop function if exists public.owner_label(public.accounts);
drop function if exists public.institution_name(public.accounts);
drop function if exists public.accept_share(text);
drop function if exists public.shared_account_ids();

revoke select, insert, update, delete on public.shares from authenticated, anon;
revoke update (shared) on public.accounts from authenticated;
