-- A built-in "Subscriptions" category (2026-12-13), for streaming, apps and memberships you pay on repeat.
-- Plaid has no subscription category, so nothing lands here by itself: you pick it, or a rule does.
-- Spending, so budgets, the spending chart and the Recurring page's Subscriptions list count it like any other.
insert into public.categories (key, label, icon, color, kind)
select 'SUBSCRIPTION', 'Subscriptions', 'subscription', '#30B0C7', 'spend'
where not exists (select 1 from public.categories where user_id is null and key = 'SUBSCRIPTION');
