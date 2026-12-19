-- VogueGarb schema. Run in Supabase: SQL Editor -> New query -> Run.

create extension if not exists "pgcrypto";

-- PRODUCTS ---------------------------------------------------------------
create table if not exists public.products (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  slug        text not null unique,
  description text not null default '',
  price       integer not null check (price >= 0),   -- naira
  category    text not null default 'general',
  image_url   text,
  sizes       text[] not null default '{}',
  in_stock    boolean not null default true,
  created_at  timestamptz not null default now()
);

-- ORDERS -----------------------------------------------------------------
-- Two independent state columns, deliberately not merged:
--   status         = fulfilment. pending -> confirmed -> delivered, or
--                    cancelled. Moved only by /api/admin/orders, through the
--                    service role behind the ADMIN_EMAILS check.
--   payment_status = money. 'unpaid' is the terminal, correct state for a
--                    pay-on-delivery order; only a card order ever reaches
--                    'paid'. Written by the service role only (see grants).
-- A delivered order can still be unpaid: that is a pay-on-delivery order the
-- customer settled in cash, and the two columns are separate precisely so
-- that is representable.
create table if not exists public.orders (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  status         text not null default 'pending'
                 check (status in ('pending','confirmed','delivered','cancelled')),
  total          integer not null check (total >= 0),
  full_name      text not null,
  phone          text not null,
  address        text not null,
  city           text not null,
  state          text not null,
  notes          text not null default '',
  email_sent_at  timestamptz,
  payment_method text not null default 'on_delivery',
  payment_status text not null default 'unpaid',
  -- The provider's transaction reference, which we generate. Null for a
  -- pay-on-delivery order, which is why the unique index below is partial.
  payment_reference text,
  paid_at        timestamptz,
  amount_paid    integer,            -- naira, same unit as total
  created_at     timestamptz not null default now()
);

-- The create table above is a no-op on an existing project, so the payment
-- columns are added separately and the check constraints are dropped before
-- being created. That keeps this whole file re-runnable against the live
-- database rather than only describing a fresh one.
alter table public.orders add column if not exists payment_method    text not null default 'on_delivery';
alter table public.orders add column if not exists payment_status    text not null default 'unpaid';
alter table public.orders add column if not exists payment_reference text;
alter table public.orders add column if not exists paid_at           timestamptz;
alter table public.orders add column if not exists amount_paid       integer;

-- One order per reference, enforced. Partial so the many pay-on-delivery
-- orders with a null reference do not collide with each other.
create unique index if not exists orders_payment_reference_idx
  on public.orders(payment_reference)
  where payment_reference is not null;

alter table public.orders drop constraint if exists orders_payment_method_check;
alter table public.orders add  constraint orders_payment_method_check
  check (payment_method in ('on_delivery','paystack'));

alter table public.orders drop constraint if exists orders_payment_status_check;
alter table public.orders add  constraint orders_payment_status_check
  check (payment_status in ('unpaid','pending','paid','failed'));

alter table public.orders drop constraint if exists orders_amount_paid_check;
alter table public.orders add  constraint orders_amount_paid_check
  check (amount_paid is null or amount_paid >= 0);

create index if not exists orders_user_idx on public.orders(user_id, created_at desc);
-- Lets the admin view separate real orders from abandoned card attempts.
create index if not exists orders_payment_idx on public.orders(payment_status, created_at desc);

-- `create table if not exists` leaves an existing table's check alone, so
-- widen the status check explicitly for projects created before
-- 'delivered' and 'cancelled' existed. Only the admin route moves status,
-- via the service role; customers have no update grant on this column.
alter table public.orders drop constraint if exists orders_status_check;
alter table public.orders add constraint orders_status_check
  check (status in ('pending','confirmed','delivered','cancelled'));

-- ORDER ITEMS ------------------------------------------------------------
create table if not exists public.order_items (
  id         uuid primary key default gen_random_uuid(),
  order_id   uuid not null references public.orders(id) on delete cascade,
  product_id uuid not null references public.products(id),
  name       text not null,                 -- snapshot at purchase time
  unit_price integer not null,              -- snapshot at purchase time
  size       text,
  quantity   integer not null check (quantity between 1 and 20)
);
create index if not exists order_items_order_idx on public.order_items(order_id);

-- CART ITEMS --------------------------------------------------------------
-- One row per (user, product, size); "" means no size was chosen.
create table if not exists public.cart_items (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  size       text not null default '',
  quantity   integer not null check (quantity between 1 and 20),
  created_at timestamptz not null default now(),
  unique (user_id, product_id, size)
);
create index if not exists cart_items_user_idx on public.cart_items(user_id);

-- ROW LEVEL SECURITY -----------------------------------------------------
alter table public.products    enable row level security;
alter table public.orders      enable row level security;
alter table public.order_items enable row level security;
alter table public.cart_items  enable row level security;

-- Every policy is dropped before it is created, so this whole file can be
-- re-run against an existing project without erroring on 42710.
drop policy if exists "products are public" on public.products;
create policy "products are public"
  on public.products for select using (true);

drop policy if exists "users read own orders" on public.orders;
create policy "users read own orders"
  on public.orders for select using (auth.uid() = user_id);

-- There is deliberately NO insert policy on orders or order_items, and the
-- insert privilege is revoked below. An "insert your own rows" policy can only
-- check ownership, never the money: it would let a signed-in customer insert
-- an order with any total they liked, or order_items with any unit_price,
-- straight from the browser with the anon key. create_order is now the only
-- way in, and it recomputes the total from the products table.
drop policy if exists "users insert own orders" on public.orders;

-- Only email_sent_at may be updated by a user (see column grants below)
drop policy if exists "users update own orders" on public.orders;
create policy "users update own orders"
  on public.orders for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Supabase grants anon and authenticated full table privileges by default and
-- leaves RLS as the only gate, so these privileges have to be taken away
-- explicitly. Revoke first, then hand back the single column the app writes:
-- /api/orders stamps email_sent_at with the customer's own client. Payment
-- columns are never granted to anybody — only the service role writes those.
revoke insert, update, delete on public.orders      from anon, authenticated;
revoke insert, update, delete on public.order_items from anon, authenticated;
grant  update (email_sent_at) on public.orders to authenticated;

drop policy if exists "users read own order items" on public.order_items;
create policy "users read own order items"
  on public.order_items for select
  using (exists (select 1 from public.orders o where o.id = order_id and o.user_id = auth.uid()));

-- Dropped for the same reason as the orders insert policy: it could only check
-- which order a row belonged to, not that unit_price matched the catalogue.
drop policy if exists "users insert own order items" on public.order_items;

-- Cart rows are private to their owner.
drop policy if exists "users read own cart" on public.cart_items;
create policy "users read own cart"
  on public.cart_items for select using (auth.uid() = user_id);

drop policy if exists "users insert own cart" on public.cart_items;
create policy "users insert own cart"
  on public.cart_items for insert with check (auth.uid() = user_id);

drop policy if exists "users update own cart" on public.cart_items;
create policy "users update own cart"
  on public.cart_items for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "users delete own cart" on public.cart_items;
create policy "users delete own cart"
  on public.cart_items for delete using (auth.uid() = user_id);

-- ATOMIC ORDER CREATION --------------------------------------------------
-- Prices come from the products table, never from the client.
--
-- SECURITY DEFINER, not INVOKER: the insert privilege on orders and
-- order_items is revoked above, so the caller has no way to write those tables
-- and this function needs its owner's rights to do it for them. That makes
-- this the single, enforced path into an order.
--
-- Two things hold it safe, and both must stay:
--   1. The auth.uid() is null guard. Running as the owner means RLS no longer
--      backstops anything in here, so this check is the only thing standing
--      between a caller and somebody else's user_id.
--   2. user_id is set from auth.uid() and is not a parameter, so a caller
--      cannot name the account an order lands in.
-- search_path is pinned so a caller cannot shadow a table or function name
-- with something in their own schema. auth.uid() is schema-qualified already,
-- which is why pinning the path does not break it.
create or replace function public.create_order(
  p_full_name text,
  p_phone     text,
  p_address   text,
  p_city      text,
  p_state     text,
  p_notes     text,
  p_items     jsonb   -- [{ "product_id": uuid, "size": text, "quantity": int }]
) returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order_id uuid;
  v_total    integer;
  v_expected integer;
  v_matched  integer;
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;

  select count(*) into v_expected from jsonb_array_elements(p_items);

  select count(*), coalesce(sum(p.price * (i->>'quantity')::int), 0)
    into v_matched, v_total
  from jsonb_array_elements(p_items) i
  join public.products p
    on p.id = (i->>'product_id')::uuid and p.in_stock;

  if v_expected = 0 or v_matched <> v_expected then
    raise exception 'invalid or out-of-stock items';
  end if;

  insert into public.orders (user_id, total, full_name, phone, address, city, state, notes)
  values (auth.uid(), v_total, p_full_name, p_phone, p_address, p_city, p_state, coalesce(p_notes, ''))
  returning id into v_order_id;

  insert into public.order_items (order_id, product_id, name, unit_price, size, quantity)
  select v_order_id, p.id, p.name, p.price, i->>'size', (i->>'quantity')::int
  from jsonb_array_elements(p_items) i
  join public.products p on p.id = (i->>'product_id')::uuid;

  return v_order_id;
end;
$$;

grant execute on function public.create_order(text,text,text,text,text,text,jsonb) to authenticated;

-- PRODUCT IMAGE STORAGE ---------------------------------------------------
-- Public read so <Image> can load photos; no insert/update/delete policy, so
-- only the service role can write. The admin routes hold that key server-side
-- behind the ADMIN_EMAILS check.
insert into storage.buckets (id, name, public)
values ('product-images', 'product-images', true)
on conflict (id) do update set public = true;

drop policy if exists "product images are public" on storage.objects;
create policy "product images are public"
  on storage.objects for select
  using (bucket_id = 'product-images');

-- REALTIME ----------------------------------------------------------------
-- Lets CartContext keep every tab/device in sync via postgres_changes.
do $$
begin
  alter publication supabase_realtime add table public.cart_items;
exception
  when duplicate_object then null;
end $$;
