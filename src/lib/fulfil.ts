import { createAdminClient } from "@/lib/supabase/admin";
import {
  sendAdminOrderNotification,
  sendOrderConfirmation,
  sendPaymentMismatchAlert,
  type OrderEmailData,
} from "@/lib/email";
import { toKobo, verifyTransaction } from "@/lib/paystack";

/**
 * Verifying a payment and providing value. Server-only.
 *
 * Both functions use the service role, because they write the payment columns
 * and clear a cart on the customer's behalf, and because `verifyAndFulfil` is
 * called from a page render where the user's own client could not do either.
 * They are written to be safe to call repeatedly: a customer reloading the
 * success page must not produce a second email or a second cart clear.
 */

/** What the caller should tell the customer. */
export type PaymentOutcome =
  | { state: "paid" }
  | { state: "pending"; reason: string }
  | { state: "failed"; reason: string }
  /** Not a card order at all — nothing to verify. */
  | { state: "not_card" };

/** Paystack's wording for a transaction that will never succeed. */
const DEAD_STATUSES = ["failed", "abandoned", "reversed"];

const EMAIL_SELECT =
  "id,user_id,total,full_name,phone,address,city,state,notes,email_sent_at," +
  "payment_method,payment_status,order_items(name,unit_price,size,quantity)";

type FulfilRow = OrderEmailData & {
  user_id: string;
  email_sent_at: string | null;
};

/**
 * STEP 4 — provide value: empty the cart and send both emails.
 *
 * Called once per order: directly by /api/orders for pay-on-delivery, and by
 * verifyAndFulfil once a card payment is confirmed. Nothing in here can fail
 * the order; every failure is caught and logged, because the money side is
 * already settled by the time we get here and an email provider having a bad
 * day must not undo that.
 */
export async function fulfilOrder(orderId: string): Promise<void> {
  const admin = createAdminClient();

  const { data, error } = await admin.from("orders").select(EMAIL_SELECT).eq("id", orderId).single();

  if (error || !data) {
    console.error("Could not load order for fulfilment:", orderId, error);
    return;
  }
  const order = data as unknown as FulfilRow;

  // Empty the cart on every device. Realtime pushes this to open tabs and to
  // the Expo app.
  const { error: cartError } = await admin.from("cart_items").delete().eq("user_id", order.user_id);
  if (cartError) console.error("Could not clear the cart after fulfilment:", cartError);

  // The customer's address lives in auth.users, not in orders.
  let customerEmail: string | null = null;
  try {
    const { data: found } = await admin.auth.admin.getUserById(order.user_id);
    customerEmail = found.user?.email ?? null;
  } catch (err) {
    console.error("Could not look up the customer's email:", err);
  }

  // Each email gets its own try block so one provider failure cannot swallow
  // the other. email_sent_at tracks the customer confirmation only, and
  // guarding on it is what makes a page reload safe.
  if (customerEmail && !order.email_sent_at) {
    try {
      await sendOrderConfirmation({ to: customerEmail, order });
      await admin
        .from("orders")
        .update({ email_sent_at: new Date().toISOString() })
        .eq("id", orderId);
    } catch (err) {
      console.error("Confirmation email failed:", err);
    }
  }

  try {
    await sendAdminOrderNotification({ order, customerEmail });
  } catch (err) {
    console.error("Admin order notification failed:", err);
  }
}

/**
 * STEP 3 — verify a card payment, and provide value only if it really paid.
 *
 * Safe to call on any page load: it returns immediately unless the order is a
 * card order still waiting on a result. Returning "pending" is a real answer,
 * not a failure — if Paystack cannot be reached we say we do not know yet,
 * because guessing in either direction is worse than asking again later.
 */
export async function verifyAndFulfil(orderId: string): Promise<PaymentOutcome> {
  const admin = createAdminClient();

  const { data, error } = await admin
    .from("orders")
    .select("id,total,payment_method,payment_status,payment_reference")
    .eq("id", orderId)
    .single();

  if (error || !data) {
    console.error("Could not load order for verification:", orderId, error);
    return { state: "pending", reason: "We could not load this order just now." };
  }

  const order = data as {
    id: string;
    total: number;
    payment_method: string | null;
    payment_status: string | null;
    payment_reference: string | null;
  };

  if (order.payment_method !== "paystack") return { state: "not_card" };
  if (order.payment_status === "paid") return { state: "paid" };
  if (order.payment_status === "failed") {
    return { state: "failed", reason: "This payment did not go through." };
  }

  if (!order.payment_reference) {
    // Nothing was ever started, so there is nothing that could arrive later.
    await admin
      .from("orders")
      .update({ payment_status: "failed" })
      .eq("id", orderId)
      .eq("payment_status", "pending");
    return { state: "failed", reason: "No payment was started for this order." };
  }

  let tx: Awaited<ReturnType<typeof verifyTransaction>>;
  try {
    tx = await verifyTransaction(order.payment_reference);
  } catch (err) {
    console.error("Paystack verification failed for", order.payment_reference, err);
    return {
      state: "pending",
      reason: "We could not reach our payment provider. Refresh in a moment.",
    };
  }

  if (tx.status === "success") {
    const expectedKobo = toKobo(order.total);

    // A successful payment of the WRONG amount is not a successful order. The
    // initialize amount is alterable, so this check is the thing standing
    // between us and a NGN 100 payment for a NGN 25,000 order.
    if (tx.currency !== "NGN" || tx.amountKobo !== expectedKobo) {
      console.error(
        `Payment mismatch on order ${orderId}: paid ${tx.amountKobo} ${tx.currency}, expected ${expectedKobo} NGN`
      );
      await admin
        .from("orders")
        .update({ payment_status: "failed" })
        .eq("id", orderId)
        .eq("payment_status", "pending");

      try {
        await sendPaymentMismatchAlert({
          orderId,
          reference: tx.reference,
          expectedNaira: order.total,
          paidKobo: tx.amountKobo,
          currency: tx.currency,
        });
      } catch (err) {
        console.error("Could not send the payment mismatch alert:", err);
      }

      return {
        state: "failed",
        reason:
          "The amount paid did not match this order. We've been alerted and will be in touch.",
      };
    }

    // Claim the order before fulfilling it. The `payment_status = 'pending'`
    // condition means exactly one caller can win, so two tabs finishing at the
    // same moment cannot both send the customer an email. amount_paid is taken
    // from the order, not from Paystack, because they are now known equal and
    // the order is already in naira.
    const { data: claimed, error: claimError } = await admin
      .from("orders")
      .update({
        payment_status: "paid",
        status: "confirmed",
        paid_at: tx.paidAt ?? new Date().toISOString(),
        amount_paid: order.total,
      })
      .eq("id", orderId)
      .eq("payment_status", "pending")
      .select("id");

    if (claimError) {
      console.error("Could not mark the order paid:", claimError);
      return { state: "pending", reason: "We're still confirming your payment." };
    }

    // Nobody to claim means another request already fulfilled this order.
    if (!claimed || claimed.length === 0) return { state: "paid" };

    await fulfilOrder(orderId);
    return { state: "paid" };
  }

  if (DEAD_STATUSES.includes(tx.status)) {
    await admin
      .from("orders")
      .update({ payment_status: "failed" })
      .eq("id", orderId)
      .eq("payment_status", "pending");
    return {
      state: "failed",
      reason: tx.gatewayResponse ?? "The payment did not go through.",
    };
  }

  // Paystack still has it in flight: leave it pending and ask again later.
  return { state: "pending", reason: "Your payment is still being confirmed." };
}
