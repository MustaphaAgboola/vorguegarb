import { createClient as createSupabaseClient } from "@supabase/supabase-js";

/**
 * Service-role client. Bypasses RLS, so every caller needs its own reason to
 * be trusted. Never import this from a client component.
 *
 * There are exactly two kinds of legitimate caller:
 *
 *  1. Admin paths, which have already checked `isAdmin()` — the products and
 *     admin-orders routes.
 *  2. `/api/orders`, writing the payment columns on an order it just created
 *     for the signed-in user. Customers hold no update grant on those columns,
 *     which is what stops a browser marking its own order paid, so the write
 *     has to come from here. It is scoped to that one order id, so it cannot
 *     reach another customer's row.
 *
 * Anything else should be using the anon key plus RLS instead.
 */
export function createAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    throw new Error(
      "Supabase admin client needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY"
    );
  }

  return createSupabaseClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
