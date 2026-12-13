-- Repeat payments go on the calendar only once the user says so. Bagman (or the bank) finding a repeat charge, or
-- the Affirm reader finding a new plan, lists it for review; nothing is added to the calendar, "left this month",
-- Home's "Coming up" or the reminders until the user adds it.
--   recurring.cal_review   'new' found, not looked at yet; 'yes' on the calendar; 'no' the user said it isn't one
--   accounts.cal_review    the same for hand-added loans (only the Affirm reader adds one as 'new')
-- What was already there stays as it was: the user has been seeing it on the calendar.
alter table public.recurring add column if not exists cal_review text not null default 'yes'
  check (cal_review in ('new', 'yes', 'no'));
update public.recurring set cal_review = 'no' where not active and cal_review = 'yes';
alter table public.recurring alter column cal_review set default 'new';

alter table public.accounts add column if not exists cal_review text not null default 'yes'
  check (cal_review in ('new', 'yes', 'no'));

-- A stream found from now on starts hidden, whatever added it (bank sync, Bagman's own finder, anything later).
-- Only an insert: a sync updating a stream the user already reviewed leaves their answer alone.
create or replace function public.recurring_starts_unreviewed() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.cal_review = 'new' then new.active := false; end if;
  return new;
end $$;
drop trigger if exists recurring_starts_unreviewed on public.recurring;
create trigger recurring_starts_unreviewed before insert on public.recurring
  for each row execute function public.recurring_starts_unreviewed();

-- The user answers from their own client: add (yes + shown) or not a bill (no + hidden). Shown and the answer move
-- together, checked here, so a stream can't be shown while still waiting for review.
create or replace function public.recurring_review_consistent() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.cal_review = 'new' and new.active then
    raise exception 'Review it first: add it to the calendar or say it isn''t a bill.';
  end if;
  return new;
end $$;
drop trigger if exists recurring_review_consistent on public.recurring;
create trigger recurring_review_consistent before update of active, cal_review on public.recurring
  for each row execute function public.recurring_review_consistent();

grant update (cal_review) on public.recurring to authenticated;
grant update (cal_review) on public.accounts to authenticated;
