-- When a bank's permission to share ends (Plaid's consent_expiration_time, given by some OAuth banks). Bagman warns a
-- week ahead, on every page and in the tray (src/lib/link-health.ts). Null when the bank gives no end date.
alter table public.plaid_items add column if not exists consent_expires_at timestamptz;
grant select (consent_expires_at) on public.plaid_items to authenticated;
