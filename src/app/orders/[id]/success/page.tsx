import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { verifyAndFulfil } from "@/lib/fulfil";
import { formatNaira, shortOrderId } from "@/lib/format";
import type { Order } from "@/types";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Order confirmed" };

type Props = { params: Promise<{ id: string }> };

const ORDER_SELECT =
  "id,status,total,created_at,full_name,phone,address,city,state,notes,email_sent_at," +
  "payment_method,payment_status,paid_at,amount_paid," +
  "order_items(id,name,unit_price,size,quantity)";

export default async function OrderSuccessPage({ params }: Props) {
  const { id } = await params;
  const supabase = await createClient();

  // RLS guarantees the user can only read their own order; an invalid id or
  // someone else's order both resolve to null. This read happens FIRST, before
  // any verification, so that verifyAndFulfil — which runs with the service
  // role and bypasses RLS — is only ever handed an order we have already
  // confirmed belongs to the person asking.
  const { data } = await supabase.from("orders").select(ORDER_SELECT).eq("id", id).maybeSingle();

  if (!data) notFound();

  let order = data as unknown as Order;

  // Arriving back at this page proves nothing on its own: the customer could
  // have closed Paystack, or the redirect could be forged. So if the payment
  // is still open, ask Paystack directly. This is idempotent — reloading the
  // page cannot send a second email or clear the cart twice.
  let failureReason: string | null = null;
  if (order.payment_method === "paystack" && order.payment_status === "pending") {
    const outcome = await verifyAndFulfil(id);
    if (outcome.state === "failed" || outcome.state === "pending") {
      failureReason = outcome.reason;
    }

    // Re-read so the page renders what is now true rather than what was true
    // before we asked.
    const { data: fresh } = await supabase
      .from("orders")
      .select(ORDER_SELECT)
      .eq("id", id)
      .maybeSingle();
    if (fresh) order = fresh as unknown as Order;
  }

  const isCard = order.payment_method === "paystack";
  const paid = order.payment_status === "paid";
  const failed = order.payment_status === "failed";
  const awaitingPayment = isCard && order.payment_status === "pending";

  return (
    <div className="mx-auto max-w-2xl">
      {failed ? (
        <div className="border border-red-700 bg-paper px-6 py-12 text-center">
          <p className="eyebrow text-red-700">Payment not completed</p>
          <h1 className="mt-4 text-2xl font-normal">We couldn&apos;t take your payment.</h1>
          <p className="mt-3 text-sm text-ink-muted">
            {failureReason ?? "The payment did not go through."} Your order{" "}
            <strong>#{shortOrderId(order.id)}</strong> is saved and nothing has been charged for
            it, and your cart is as you left it.
          </p>
          <Link href="/checkout" className="btn-accent mt-6">
            Try paying again
          </Link>
        </div>
      ) : awaitingPayment ? (
        <div className="border border-ink-line bg-paper px-6 py-12 text-center">
          <p className="eyebrow">Confirming payment</p>
          <h1 className="mt-4 text-2xl font-normal">We&apos;re confirming your payment.</h1>
          <p className="mt-3 text-sm text-ink-muted">
            {failureReason ?? "This usually takes a few seconds."} Order{" "}
            <strong>#{shortOrderId(order.id)}</strong> is saved. Refresh this page in a moment —
            we&apos;ll email you as soon as it clears.
          </p>
          <Link href={`/orders/${order.id}/success`} className="btn-outline mt-6">
            Refresh
          </Link>
        </div>
      ) : (
        <div className="border border-ink bg-ink px-6 py-12 text-center text-paper">
          <p className="text-[11px] font-medium uppercase tracking-label text-paper/70">
            Order received
          </p>
          <h1 className="mt-4 text-2xl font-normal">Thank you, {order.full_name}.</h1>
          <p className="mt-3 text-sm text-paper/70">
            Your order <strong>#{shortOrderId(order.id)}</strong> is confirmed
            {paid ? " and paid" : ""}. A copy has been sent to your email.
          </p>
        </div>
      )}

      <div className="mt-6 border border-ink-line bg-paper p-6">
        <h2 className="text-base font-semibold">Order summary</h2>
        <ul className="mt-4 divide-y divide-paper-warm border-y border-paper-warm">
          {(order.order_items ?? []).map((item) => (
            <li key={item.id} className="flex justify-between gap-4 py-3 text-sm">
              <span>
                {item.name}
                {item.size ? ` · ${item.size}` : ""} × {item.quantity}
              </span>
              <span className="whitespace-nowrap">
                {formatNaira(item.unit_price * item.quantity)}
              </span>
            </li>
          ))}
        </ul>
        <div className="mt-4 flex items-center justify-between text-base font-semibold">
          <span>Total</span>
          <span>{formatNaira(order.total)}</span>
        </div>

        <p className="mt-3 text-sm text-ink-muted">
          {paid
            ? "Paid online — nothing to pay on delivery."
            : failed || awaitingPayment
              ? "Not yet paid."
              : `Payment on delivery — please have ${formatNaira(order.total)} ready.`}
        </p>

        <div className="mt-6 border-t border-ink-line pt-4 text-sm text-ink-muted">
          <p className="font-medium text-ink">Delivering to</p>
          <p className="mt-1">
            {order.address}, {order.city}, {order.state}
            <br />
            {order.phone}
          </p>
          {order.notes ? <p className="mt-2 italic">Notes: {order.notes}</p> : null}
        </div>
      </div>

      <div className="mt-6 flex flex-wrap justify-center gap-3">
        <Link href="/orders" className="btn-outline">
          View my orders
        </Link>
        <Link href="/shop" className="btn-accent">
          Continue shopping
        </Link>
      </div>
    </div>
  );
}
