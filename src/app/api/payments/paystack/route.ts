import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyAndFulfil } from "@/lib/fulfil";
import { verifyWebhookSignature } from "@/lib/paystack";

/**
 * Paystack webhook.
 *
 * The success page already verifies a payment when the customer lands back on
 * it. This exists for when they never do — they close the tab, or lose signal
 * on the way back — which otherwise leaves a paid order stuck at `pending`
 * with the money sitting at Paystack and the store none the wiser.
 *
 * It deliberately does almost nothing itself: it authenticates the request and
 * hands off to the same `verifyAndFulfil` the success page uses. That function
 * re-asks Paystack what happened rather than believing this payload, checks the
 * amount against the saved order, and claims the order with a conditional
 * update. So a webhook and a page load racing each other cannot both fulfil.
 */

// `crypto` needs the Node runtime, not Edge.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  // No secret key means we cannot authenticate anything, so refuse rather than
  // process an unverified payload. Note this is NOT gated on PAYMENTS_ENABLED:
  // if a payment is already in flight when the flag goes off, it must still be
  // honoured — the customer has been charged either way.
  if (!process.env.PAYSTACK_SECRET_KEY) {
    console.error("Paystack webhook received but PAYSTACK_SECRET_KEY is not set");
    return NextResponse.json({ error: "Not configured." }, { status: 503 });
  }

  // The raw bytes, before anything parses them. Hashing a re-serialized body
  // would fail on every genuine delivery.
  const raw = await req.text();
  const signature = req.headers.get("x-paystack-signature");

  if (!verifyWebhookSignature(raw, signature)) {
    console.error(
      signature
        ? "Paystack webhook signature did not match — ignoring"
        : "Paystack webhook had no x-paystack-signature header. If deliveries now " +
            "carry the newer Paystack-Signature header instead, this route needs " +
            "updating to the timestamped scheme before it will accept them."
    );
    return NextResponse.json({ error: "Invalid signature." }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    // Signed but unparseable. Retrying cannot fix it.
    console.error("Paystack webhook body was signed but not valid JSON");
    return NextResponse.json({ received: true }, { status: 200 });
  }

  const body = payload as { event?: unknown; data?: { reference?: unknown } };
  const event = typeof body.event === "string" ? body.event : "";
  const reference = typeof body.data?.reference === "string" ? body.data.reference : "";

  // Anything we do not handle gets a 200. A non-2xx tells Paystack to retry,
  // and retrying an event we will never act on earns an infinite loop.
  if (event !== "charge.success") {
    console.info(`Paystack webhook: ignoring event "${event}"`);
    return NextResponse.json({ received: true }, { status: 200 });
  }

  if (!reference) {
    console.error("Paystack charge.success arrived with no reference");
    return NextResponse.json({ received: true }, { status: 200 });
  }

  // Map the provider's reference back to our order.
  const admin = createAdminClient();
  const { data: order, error } = await admin
    .from("orders")
    .select("id")
    .eq("payment_reference", reference)
    .maybeSingle();

  if (error) {
    // A database problem IS transient, so ask Paystack to come back. This is
    // the one branch where a 500 is the correct answer.
    console.error("Paystack webhook could not look up the order:", error);
    return NextResponse.json({ error: "Temporary failure." }, { status: 500 });
  }

  if (!order) {
    // Not one of ours, or from another environment sharing this endpoint.
    // Retrying will not conjure the order, so acknowledge and move on.
    console.error(`Paystack webhook: no order for reference ${reference}`);
    return NextResponse.json({ received: true }, { status: 200 });
  }

  const outcome = await verifyAndFulfil(order.id);

  switch (outcome.state) {
    case "paid":
      // Either we just fulfilled it or the success page beat us to it.
      return NextResponse.json({ received: true, state: "paid" }, { status: 200 });

    case "failed":
      // Terminal: a declined payment, or one whose amount did not match, in
      // which case the admins have already been emailed. Nothing to retry.
      console.error(`Paystack webhook: order ${order.id} failed — ${outcome.reason}`);
      return NextResponse.json({ received: true, state: "failed" }, { status: 200 });

    case "pending":
      // Paystack told us this charge succeeded, so a pending result means our
      // own verification call did not get through. Return 500 and let the
      // retry sort it out rather than leaving a paid order unfulfilled.
      console.error(`Paystack webhook: order ${order.id} still pending — ${outcome.reason}`);
      return NextResponse.json({ error: "Not confirmed yet." }, { status: 500 });

    case "not_card":
      console.error(`Paystack webhook: order ${order.id} is not a card order`);
      return NextResponse.json({ received: true }, { status: 200 });
  }
}
