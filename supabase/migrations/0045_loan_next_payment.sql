-- pay_next: the date of the next payment still owed on a hand-added loan, when it's known. Affirm's emails say it
-- ("Your next payment of $X is due on Feb 3"); you can type it for money you owe someone ("starting in February").
-- The calendar, Home's "left this month" and the forecast put no payment before it, so a plan that starts later
-- doesn't show up early. A date that has passed means nothing more: the usual day of the month takes over.
alter table public.accounts add column if not exists pay_next date;
grant update (pay_next) on public.accounts to authenticated;

-- Bring linked Affirm loans up to date from the plans already read, without waiting for the next Gmail read.
update public.accounts a set pay_next = p.next_due
  from public.affirm_plans p
 where p.account_id = a.id and p.user_id = a.user_id and a.manual and p.status = 'open' and p.next_due is not null;
