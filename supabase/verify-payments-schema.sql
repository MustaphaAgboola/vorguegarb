-- Verification for the payment schema change in schema.sql (step 0 of the plan).
-- Read-only. Run it in the Supabase SQL Editor BEFORE applying schema.sql to
-- see the hole, and again AFTER to confirm it closed. See docs/payments-plan.md.
--
-- Note: auth.uid() is null in the SQL Editor, so create_order cannot be called
-- from here — it will correctly raise 'not authenticated'. The only way to
-- smoke-test order creation is through the app while signed in.

-- 1. CAN A BROWSER CLIENT WRITE ORDERS DIRECTLY? -------------------------
-- BEFORE: expect INSERT (and probably UPDATE/DELETE) for authenticated.
--         Any INSERT row here is the hole: the RLS insert policy only checked
--         ownership, so a customer could insert an order with total = 0.
-- AFTER:  expect SELECT rows only. No INSERT, UPDATE or DELETE for either
--         role on either table.
--         SELECT for authenticated is required — customers read their own
--         orders. SELECT for anon may also appear and is harmless: RLS has no
--         policy that matches a signed-out caller, so it returns nothing.
--         The email_sent_at grant is column-level and shows up in 1b, not
--         here; this view reports table-level privileges only.
select grantee, table_name, privilege_type
from information_schema.role_table_grants
where table_schema = 'public'
  and table_name in ('orders', 'order_items')
  and grantee in ('anon', 'authenticated')
order by table_name, grantee, privilege_type;

-- 1b. Which columns a browser client may still UPDATE on orders.
-- AFTER: expect exactly one row — authenticated / email_sent_at.
--        A payment column appearing here is a bug: those are service-role
--        only. Filtered to UPDATE on purpose, because table-level SELECT
--        expands to one row per column in this view and would bury the answer.
select grantee, column_name, privilege_type
from information_schema.column_privileges
where table_schema = 'public'
  and table_name = 'orders'
  and grantee in ('anon', 'authenticated')
  and privilege_type = 'UPDATE'
order by grantee, column_name;

-- 2. IS create_order THE ONLY WAY IN? -----------------------------------
-- AFTER: prosecdef = true, and config shows search_path=public,pg_temp.
select p.proname,
       p.prosecdef as security_definer,
       p.proconfig as config
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname = 'create_order';

-- 2b. OWNERSHIP ----------------------------------------------------------
-- A SECURITY DEFINER function runs with its OWNER's rights, so the owner must
-- be able to write orders and order_items. If create_order starts failing with
-- "permission denied for table orders" after the migration, this is why: the
-- function owner is not the table owner. Expect all three rows to name the
-- same role (normally postgres).
--
-- Fix: alter function public.create_order(text,text,text,text,text,text,jsonb)
--        owner to postgres;
select 'function' as kind, p.proname as name, pg_get_userbyid(p.proowner) as owner
from pg_proc p
where p.pronamespace = 'public'::regnamespace and p.proname = 'create_order'
union all
select 'table', c.relname, pg_get_userbyid(c.relowner)
from pg_class c
where c.relnamespace = 'public'::regnamespace
  and c.relname in ('orders','order_items')
order by kind, name;

-- 3. POLICIES ------------------------------------------------------------
-- AFTER: orders and order_items have SELECT policies (and orders an UPDATE
--        one), but NO policy with cmd = 'INSERT'.
select tablename, policyname, cmd
from pg_policies
where schemaname = 'public'
order by tablename, cmd, policyname;

-- 3b. RLS must be enabled on every customer-data table.
-- AFTER: rowsecurity = true for all four.
select relname, relrowsecurity as rls_enabled
from pg_class
where relnamespace = 'public'::regnamespace
  and relname in ('products','orders','order_items','cart_items')
order by relname;

-- 4. NEW COLUMNS AND DEFAULTS -------------------------------------------
-- AFTER: payment_method defaults to 'on_delivery', payment_status to 'unpaid',
--        both not-null; payment_reference, paid_at and amount_paid nullable.
--        Existing orders inherit those defaults, which is historically
--        accurate for them.
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public'
  and table_name = 'orders'
  and column_name in ('payment_method','payment_status','payment_reference','paid_at','amount_paid')
order by column_name;

-- 4b. No pre-existing order was mislabelled by the migration.
-- AFTER: one row — on_delivery / unpaid / <count of all existing orders>.
select payment_method, payment_status, count(*)
from public.orders
group by 1, 2
order by 1, 2;

-- 5. ROLLBACK ------------------------------------------------------------
-- Only the grant change is risky, and this puts it back. It restores the hole
-- described in section 1, so use it to unblock checkout, then fix forward.
--
--   alter table public.orders alter column payment_method drop not null;  -- if needed
--   create policy "users insert own orders" on public.orders
--     for insert with check (auth.uid() = user_id);
--   create policy "users insert own order items" on public.order_items
--     for insert with check (exists (
--       select 1 from public.orders o where o.id = order_id and o.user_id = auth.uid()));
--   grant insert on public.orders, public.order_items to authenticated;
--   create or replace function public.create_order(...) ... security invoker ...;
--
-- The added columns are additive and need no rollback; leaving them in place
-- breaks nothing.
