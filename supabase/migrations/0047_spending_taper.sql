-- 0.4.6: the spending taper. Bagman learns what you spend on optional things and, at the speed you pick, lowers a
-- monthly allowance for them. Two columns and a setting (user_metadata.taper); no new tables.

-- 1. Essential or optional, per category. Built-in defaults below; your own categories start optional (null).
-- A category is only the fallback: rules (2) decide per store, and the setting can flip a category for you.
alter table public.categories add column if not exists essential boolean;
update public.categories set essential = true
 where user_id is null and essential is null
   and key in ('GROCERIES', 'RENT_AND_UTILITIES', 'MEDICAL', 'TRANSPORTATION', 'LOAN_PAYMENTS', 'BANK_FEES',
               'GOVERNMENT_AND_NON_PROFIT', 'HOME_IMPROVEMENT', 'GENERAL_SERVICES');
update public.categories set essential = false
 where user_id is null and essential is null
   and key in ('FOOD_AND_DRINK', 'ENTERTAINMENT', 'GENERAL_MERCHANDISE', 'PERSONAL_CARE', 'TRAVEL', 'SUBSCRIPTION', 'OTHER');

-- 2. A rule can mark what it finds essential or optional ("Dominion Energy is essential, wherever Plaid files it").
-- Read when the taper adds things up; it changes nothing on the transaction itself.
alter table public.rules add column if not exists essential boolean;
-- A rule must still do something; marking essential or optional now counts. The 0010 check let a rule that did
-- nothing through when it had no tags: cardinality(null) is null, and a check that comes out null passes. coalesce
-- closes that. "not valid" so a do-nothing rule already saved can't stop this update; new and edited rules are checked.
do $$
declare c text;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.rules'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ilike '%rename%' and pg_get_constraintdef(oid) ilike '%add_tags%'
  loop
    execute format('alter table public.rules drop constraint %I', c);
  end loop;
end $$;
alter table public.rules add constraint rules_does_something
  check (category_id is not null or rename is not null or ignore is not null or coalesce(cardinality(add_tags), 0) > 0 or essential is not null) not valid;
