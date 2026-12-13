-- Money you know is coming in or going out each month that no bank shows as a repeating item yet: a relative's share
-- of a bill, rent from a roommate, a cash job. Typed in by hand (or added by the AI chat when asked), on a day of the
-- month. The bills calendar shows them, and "left this month" counts the ones still to come.
create table if not exists public.planned (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 80),
  amount numeric not null check (amount > 0 and amount < 10000000),
  income boolean not null default true,
  day smallint not null check (day between 1 and 31),
  note text check (note is null or length(note) <= 200),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index if not exists planned_user on public.planned (user_id);
alter table public.planned enable row level security;
drop policy if exists "own planned" on public.planned;
create policy "own planned" on public.planned for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select, insert, delete on public.planned to authenticated;
grant update (name, amount, income, day, note, active) on public.planned to authenticated;
