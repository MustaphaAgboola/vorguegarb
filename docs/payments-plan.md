# Payment integration plan

**Status:** steps 0–4 are built and merged, and the schema has been applied to
the live database. Card payment is **deployed but switched off** — it needs both
`PAYSTACK_SECRET_KEY` and `PAYMENTS_ENABLED=true`, and neither is set in
Netlify. A webhook was added after the fact (see the end of this document).
Tested against Paystack test keys only; the order emails are still unverified
end to end, because Brevo was rejecting the test machine's IP.
**Redrafted:** 2026-12-08, status updated 2026-12-20
**Shape:** four steps — generate a payment link, redirect, verify, provide value.

An earlier draft of this plan was ten phases with a webhook, a `payments`
attempt table and a `payment_events` audit log. That was more machinery than
this store needs right now. It has been cut to the four steps below. What was
dropped, and the one thing that genuinely costs us, is recorded at the bottom
rather than deleted.

## Decisions

- **Paystack.** Naira-native, Nigerian settlement. Flutterwave would swap in at
  one file, [`src/lib/paystack.ts`](../src/lib/paystack.ts).
- **Pay-on-delivery stays** as a choice at checkout. It is what the store runs on
  today, and removing it is a business decision, not a code one.
- **Redirect, not the inline popup.** The browser never handles a key or an
  amount.
- **A webhook, after initially deciding against one.** See the end of this
  document for why that call was reversed.

---

## The flow, end to end

```
Checkout                POST /api/orders { paymentMethod: 'paystack' }
  │                       └─ create_order recomputes the total from the catalogue
  │                       └─ save payment_status='pending' + payment_reference
  │                       └─ Paystack initialize  →  authorization_url
  ├─ redirect ──────────► Paystack hosted page (customer pays)
  │                       └─ Paystack redirects back to callback_url
  └─────────────────────► /orders/<id>/success
                            └─ sees payment_status='pending', verifies with
                               Paystack, and only then provides value
```

The cart is **not** cleared and **no email is sent** until payment is verified.
That is the one ordering decision in the whole plan that matters: an abandoned
payment has to leave the customer's cart intact.

## Step 0 — Schema (written, not yet applied)

Five columns on `orders`, no new tables:

| Column | Meaning |
|---|---|
| `payment_method` | `on_delivery` \| `paystack` |
| `payment_status` | `unpaid` \| `pending` \| `paid` \| `failed` |
| `payment_reference` | the Paystack reference we generate; null for on-delivery |
| `paid_at` | when verification succeeded |
| `amount_paid` | naira, same unit as `total` |

`status` keeps meaning fulfilment, `payment_status` means money. `unpaid` is the
correct terminal state for a pay-on-delivery order.

The same change also closes a hole that predates payments: the `insert`
privilege on `orders` and `order_items` is revoked from `anon` and
`authenticated`, the insert policies are dropped, and `create_order` becomes
`security definer` so it is the only way an order can be written. **This part is
not optional.** An insert policy can only check row ownership, never `total` —
so without it, a customer could insert their own order with
`payment_status = 'paid'` straight from the browser.

Applying it:

1. Run section 1 of
   [`supabase/verify-payments-schema.sql`](../supabase/verify-payments-schema.sql)
   for the BEFORE evidence.
2. Run `schema.sql` in the SQL Editor **wrapped in `begin; … commit;`** — it
   drops and recreates every policy, and a failure partway through without a
   transaction would leave a live store with RLS half-applied.
3. Re-run the verify file against each documented AFTER expectation. Section 2b
   is the one to watch: if `create_order`'s owner differs from the tables' owner,
   checkout fails with `permission denied for table orders`.
4. Place a real pay-on-delivery order through the site. `auth.uid()` is null in
   the SQL Editor, so `create_order` cannot be tested there — it will raise
   `not authenticated`, which is correct and not a broken migration.

## Step 1 — Generate a secure payment link

New `src/lib/paystack.ts`, server-only, the only file that knows about kobo:

- `initializeTransaction({ email, amountNaira, reference, callbackUrl })` →
  `POST https://api.paystack.co/transaction/initialize` with
  `Authorization: Bearer ${PAYSTACK_SECRET_KEY}`, `amount: amountNaira * 100`,
  `currency: 'NGN'`. Returns `authorization_url`.
- `verifyTransaction(reference)` →
  `GET https://api.paystack.co/transaction/verify/:reference`.
- `toKobo` lives here and nowhere else. Prices are whole-naira integers, so ×100
  is exact — every amount stays an integer, never a float.
- Throws on any non-2xx, the way [`src/lib/email.ts`](../src/lib/email.ts)
  handles a Brevo failure.

Then in [`src/app/api/orders/route.ts`](../src/app/api/orders/route.ts):

1. Add `paymentMethod: z.enum(['on_delivery','paystack']).default('on_delivery')`
   to the zod schema. Defaulting it means the Expo app, which does not send the
   field, keeps working unchanged on pay-on-delivery.
2. `create_order` runs exactly as it does today. **The total still comes only
   from database prices** — nothing about price authority changes.
3. `on_delivery` → fulfil immediately, return `{ orderId }`. Identical to today.
4. `paystack` → generate a reference (`vg-<short-order-id>-<timestamp>`, so a
   retry gets a fresh one), save it with `payment_status = 'pending'`,
   initialize with
   `callback_url = ${NEXT_PUBLIC_SITE_URL}/orders/${orderId}/success`, and
   return `{ orderId, authorizationUrl }`. Do not clear the cart. Do not email.

The link is "secure" in the sense that matters: the amount is attached to it
server-side, read from the saved order, and the client never sees or sends a
price.

**Environment:** `PAYSTACK_SECRET_KEY`, server only. The redirect flow needs no
public key in the browser at all. Add it to
[`.env.example`](../.env.example) with an empty value, set the real one in the
Netlify UI with **Contains secret** enabled, then redeploy — existing deploys
keep old values. Never add it to `SECRETS_SCAN_OMIT_KEYS` in
[`netlify.toml`](../netlify.toml).

## Step 2 — Redirect the customer to pay

In [`src/components/CheckoutForm.tsx`](../src/components/CheckoutForm.tsx):

- Two radios for the payment method, keyboard accessible with visible focus.
- Replace the "Pay on delivery. No payment is taken on this site." line.
- On a `paystack` response, `window.location.assign(authorizationUrl)`.
- Keep the existing double-submit guard — it now also guards a redirect.

## Step 3 — Verify the payment

New `src/lib/fulfil.ts` exporting `verifyAndFulfil(orderId)`, using the
**service-role** client because it writes payment columns no browser client may
touch:

1. Load the order. If `payment_status` is not `pending`, return immediately —
   this is what makes the function safe to call on every page load.
2. `verifyTransaction(order.payment_reference)`.
3. Provide value **only** when all three hold: `data.status === 'success'`,
   `data.currency === 'NGN'`, and `data.amount === order.total * 100`.
   - Checking the amount is not paranoia. The initialize amount is alterable, so
     a ₦100 payment can come back with `status: "success"`. Compare against the
     saved order, never against anything from the request.
   - A mismatch sets `payment_status = 'failed'`, emails the admins, and
     provides nothing.
4. A declined or abandoned payment sets `payment_status = 'failed'`.

Then in
[`src/app/orders/[id]/success/page.tsx`](../src/app/orders/%5Bid%5D/success/page.tsx):

- Call `verifyAndFulfil(id)` on load when `payment_status === 'pending'`.
- Branch the copy on the result. The page currently says "Your order is
  confirmed. A copy has been sent to your email" unconditionally, which is a lie
  for an unpaid card order.
  - `paid` → today's page.
  - `failed` → the reason, and a retry that initializes a fresh reference.
  - `pending` → "we're confirming your payment", with a refresh.
- `on_delivery` keeps today's copy.

Arriving at `callback_url` proves nothing on its own, which is why the page
verifies server-side rather than trusting the redirect.

## Step 4 — Provide value

`fulfilOrder(orderId)` in the same file, called by `verifyAndFulfil` on success
and directly by `/api/orders` for pay-on-delivery. It is the existing tail of
[`src/app/api/orders/route.ts`](../src/app/api/orders/route.ts) lifted out
unchanged, plus the payment stamp:

- set `payment_status = 'paid'`, `paid_at`, `amount_paid`, `status = 'confirmed'`
- clear `cart_items` for that user (Realtime pushes the empty cart to every
  device)
- send the customer confirmation, then stamp `email_sent_at`
- send the admin "New order" notification
- each email in its own try block, neither able to fail the order — the rules in
  [`AGENTS.md`](../AGENTS.md) carry over unchanged
- skip the confirmation if `email_sent_at` is already set, so a second call
  cannot double-email a customer

[`src/lib/supabase/admin.ts`](../src/lib/supabase/admin.ts) says in a comment
that it must only be used after an `isAdmin()` check. This is a legitimate
second caller — update that comment so the rule stays true.

Also add the payment fields to the `Order` type in
[`src/types/index.ts`](../src/types/index.ts).

## Testing

Put it behind a `PAYMENTS_ENABLED` server-side flag and ship it dark: `main`
deploys straight to customers.

With Paystack **test** keys:

1. Successful card → order `paid`, cart empty, both emails arrive, `amount_paid`
   matches `total`.
2. Declined card → order `failed`, **cart still full**, no customer email.
3. Abandon the Paystack page and close the tab → order stays `pending`, cart
   still full, no email. Then open `/orders/<id>/success` again and confirm it
   resolves correctly.
4. Reload the success page repeatedly on a paid order → exactly one email, one
   cart clear.
5. Pay-on-delivery still behaves exactly as it does today, from the website and
   from the Expo app.
6. A second non-admin account still cannot see the first account's orders or
   cart.
7. `npm run lint` and `npm run build`.

Take the test card numbers from the Paystack dashboard; they are not recorded
here because they could not be verified.

## Go live

Live keys, Netlify variables set for all contexts with **Contains secret**
enabled, redeploy, then one real small-value order with a real card: settlement
visible in the Paystack dashboard, both emails arrived, `amount_paid` matching.
Then flip `PAYMENTS_ENABLED`.

Update [`PRD.md`](../PRD.md) §3, §4, §5, §9 and §10 in the same change, and add
the payment checks to the pre-deploy list in [`AGENTS.md`](../AGENTS.md).
`amount_paid` is what the customer paid, not what settles — Paystack's fee comes
off the payout.

---

## What this leaves out

Dropped deliberately, and cheap to add later:

- **A `payments` attempt table.** Retry history is lost: a new attempt overwrites
  `payment_reference`. The Paystack dashboard still has every attempt.
- **A `payment_events` webhook log.** No local audit trail for disputes.
- **Refunds, partial payments, saved cards, bank transfer and USSD channels.**
- **Any retry of a failed order email.** Email failures deliberately cannot fail
  an order, but there is no way back either: `verifyAndFulfil` returns early once
  an order is `paid`, so a transient Brevo outage leaves `email_sent_at` null
  permanently. This has already happened once in testing.
- **Card payment in the Expo app.** The app sends no payment method, so it keeps
  placing pay-on-delivery orders.
- **Automatic movement of `orders.status`.** The lifecycle itself now exists —
  `pending`, `confirmed`, `delivered`, `cancelled`, moved by hand from
  `PATCH /api/admin/orders`. Payment does not drive it: a verified payment sets
  `payment_status = 'paid'` and `status = 'confirmed'`, and everything past that
  stays a manual admin decision. A `delivered` order can be `unpaid` — that is a
  cash sale, and the two columns are separate so it is representable.

### The webhook — added after the fact

The original version of this plan left the webhook out, and that turned out to
be the wrong call quickly: without it, payment confirmation depended entirely on
the customer getting back to the success page. Pay and close the tab, and the
order sat at `pending` with the money at Paystack and the store none the wiser.
That is not an edge case on a mobile network.

`src/app/api/payments/paystack/route.ts` closes it. It authenticates the request
and does nothing else itself:

- HMAC-SHA512 over the **raw request bytes** against `x-paystack-signature`,
  compared with `timingSafeEqual`. Hashing a re-serialized body would reject
  every genuine delivery.
- It then calls the same `verifyAndFulfil` the success page uses, which re-asks
  Paystack rather than believing the payload, checks the amount against the
  saved order, and claims the order with a conditional update — so a webhook and
  a page load racing each other cannot both fulfil.
- Status codes are the part that is easy to get backwards: **200** for a handled
  event, an unknown reference, or an event we ignore, because a non-2xx tells
  Paystack to retry and retrying those earns an infinite loop; **500** only when
  the failure is genuinely transient, so the retry is useful. Getting this
  inverted silently loses paid orders.
- Not gated on `PAYMENTS_ENABLED`. If a payment is in flight when the flag goes
  off it must still be honoured — the customer has been charged either way.

**Still owed:** Paystack has a newer `Paystack-Signature` header carrying a
timestamp and a `whk_` key id, with `x-paystack-signature` marked deprecated.
This route verifies the latter. If deliveries ever arrive carrying only the new
header it will reject them and say so in the log, rather than trusting anything
unverified — but it will need updating, and the new scheme needs a signing
secret generated in the dashboard.

## Sources

- [Paystack verify payments](https://paystack.com/docs/v2/payments/online/verify-payments)
- [Paystack transaction API](https://paystack.com/docs/api/transaction/)
