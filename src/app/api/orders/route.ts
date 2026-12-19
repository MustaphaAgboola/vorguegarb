import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthed } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { fulfilOrder } from "@/lib/fulfil";
import { buildReference, initializeTransaction, paystackEnabled } from "@/lib/paystack";

const bodySchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  phone: z.string().trim().min(7).max(20),
  address: z.string().trim().min(5).max(250),
  city: z.string().trim().min(2).max(80),
  state: z.string().trim().min(2).max(80),
  notes: z.string().trim().max(500).optional().default(""),
  // Defaulted, so the Expo app — which does not send the field — keeps
  // placing pay-on-delivery orders exactly as it does today.
  paymentMethod: z.enum(["on_delivery", "paystack"]).default("on_delivery"),
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        size: z.string().max(20).nullable().optional(),
        quantity: z.number().int().min(1).max(20),
      })
    )
    .min(1)
    .max(50),
});

export async function POST(req: Request) {
  const { supabase, user } = await getAuthed(req);
  if (!user) return NextResponse.json({ error: "Please sign in." }, { status: 401 });

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid order details.", issues: parsed.error.flatten() }, { status: 400 });
  }
  const b = parsed.data;

  // Refuse before creating anything, so a disabled or misconfigured payment
  // provider cannot leave a half-made order behind.
  if (b.paymentMethod === "paystack") {
    if (!paystackEnabled()) {
      return NextResponse.json(
        { error: "Card payment isn't available right now. Please choose pay on delivery." },
        { status: 503 }
      );
    }
    if (!user.email) {
      return NextResponse.json(
        { error: "Your account has no email address, which Paystack requires." },
        { status: 400 }
      );
    }
  }

  const { data: orderId, error: rpcError } = await supabase.rpc("create_order", {
    p_full_name: b.fullName,
    p_phone: b.phone,
    p_address: b.address,
    p_city: b.city,
    p_state: b.state,
    p_notes: b.notes,
    p_items: b.items.map((i) => ({ product_id: i.productId, size: i.size ?? null, quantity: i.quantity })),
  });
  if (rpcError || !orderId) {
    console.error("create_order failed:", rpcError);
    return NextResponse.json({ error: "Could not place order. Check your cart and try again." }, { status: 400 });
  }

  // CARD: hand back a payment link and stop here. The cart stays full and no
  // email goes out until the payment is verified — an abandoned or declined
  // payment must not cost the customer their basket or tell them an unpaid
  // order is confirmed. Verification and fulfilment come in steps 3 and 4.
  if (b.paymentMethod === "paystack") {
    // The payment columns are service-role only: customers hold no update
    // grant on them, which is what stops a browser marking its own order paid.
    const admin = createAdminClient();

    const { data: saved, error: readError } = await admin
      .from("orders")
      .select("total")
      .eq("id", orderId)
      .single();

    if (readError || !saved) {
      console.error("Could not read the saved order before payment:", readError);
      // The order row does exist at this point — it just could not be read
      // back. Saying otherwise would be a lie, and a customer told nothing
      // happened will reorder.
      return NextResponse.json(
        {
          error:
            "Your order was saved but we could not start the payment. Check My Orders before trying again.",
          orderId,
        },
        { status: 500 }
      );
    }

    const reference = buildReference(orderId);
    const { error: markError } = await admin
      .from("orders")
      .update({
        payment_method: "paystack",
        payment_status: "pending",
        payment_reference: reference,
      })
      .eq("id", orderId);

    if (markError) {
      console.error("Could not mark the order pending payment:", markError);
      return NextResponse.json(
        {
          error:
            "Your order was saved but we could not start the payment. Check My Orders before trying again.",
          orderId,
        },
        { status: 500 }
      );
    }

    const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "").replace(/\/$/, "");

    try {
      // The amount comes from the saved order, never from the request body.
      const { authorizationUrl } = await initializeTransaction({
        // Non-null is safe: a missing email was rejected with a 400 before
        // create_order ran. The narrowing just does not survive to here.
        email: user.email!,
        amountNaira: saved.total,
        reference,
        callbackUrl: `${siteUrl}/orders/${orderId}/success`,
      });

      return NextResponse.json({ orderId, authorizationUrl }, { status: 201 });
    } catch (err) {
      console.error("Paystack initialize failed:", err);
      // The payment demonstrably never started, so say so rather than leaving
      // the order looking like a card payment still in flight.
      await admin.from("orders").update({ payment_status: "failed" }).eq("id", orderId);
      return NextResponse.json(
        { error: "Could not reach our payment provider. Please try again." },
        { status: 502 }
      );
    }
  }

  // PAY ON DELIVERY: there is nothing to verify, so provide value immediately.
  // fulfilOrder empties the cart and sends both emails, and cannot fail the
  // order — the same guarantees the inline version here used to give.
  await fulfilOrder(orderId);

  return NextResponse.json({ orderId }, { status: 201 });
}