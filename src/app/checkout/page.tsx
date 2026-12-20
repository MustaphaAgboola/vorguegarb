import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { paystackEnabled } from "@/lib/paystack";
import { CheckoutForm } from "@/components/CheckoutForm";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Checkout" };

export default async function CheckoutPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Middleware also guards this, but never render checkout without a session.
  if (!user) redirect("/login?next=/checkout");

  const meta = user.user_metadata ?? {};
  const name = (meta.full_name || meta.name || "") as string;

  // Resolved here, in a Server Component, so the secret key and the flag stay
  // server-side and the browser only learns whether the option exists.
  const cardEnabled = paystackEnabled();

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold sm:text-3xl">Checkout</h1>
        <p className="mt-1 text-sm text-ink-muted">
          {cardEnabled
            ? "Tell us where to deliver, then choose how you'd like to pay."
            : "Tell us where to deliver. You'll pay on delivery."}
        </p>
      </div>
      <CheckoutForm defaultName={name} email={user.email ?? ""} cardEnabled={cardEnabled} />
    </div>
  );
}
