-- Bagman: the last of the old app name in the data. The built-in sign-in moves to me@bagman.local (same user id, so
-- every row stays theirs), and the recurring charges Bagman found itself get its own prefix. The old values appear
-- here only to find the rows; nothing reads them after this.

update auth.users
   set email = 'me@bagman.local', updated_at = now()
 where lower(email) = 'me@broke.local'
   and not exists (select 1 from auth.users where lower(email) = 'me@bagman.local');

-- GoTrue keeps the sign-in email in identities too, where the table exists.
do $$
begin
  if to_regclass('auth.identities') is not null then
    update auth.identities i
       set identity_data = jsonb_set(coalesce(i.identity_data, '{}'::jsonb), '{email}', to_jsonb(u.email))
      from auth.users u
     where i.user_id = u.id and u.email = 'me@bagman.local' and i.identity_data ->> 'email' is distinct from u.email;
  end if;
end $$;

update public.recurring r
   set plaid_stream_id = 'bagman:' || substr(r.plaid_stream_id, 7)
 where r.plaid_stream_id like 'broke:%'
   and not exists (select 1 from public.recurring o where o.plaid_stream_id = 'bagman:' || substr(r.plaid_stream_id, 7));
-- Any that would clash (a newer run already saved the same charge under the new prefix) are the stale copy.
delete from public.recurring where plaid_stream_id like 'broke:%';
