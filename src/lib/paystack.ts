import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * Paystack client. Server-only: it reads PAYSTACK_SECRET_KEY, which must never
 * reach the browser. Nothing here is imported from a client component.
 *
 * This is the only file in the codebase that knows about kobo. Everywhere else
 * — the products table, orders.total, orders.amount_paid, every price shown to
 * a customer — money is an integer number of naira.
 */

const PAYSTACK_API = "https://api.paystack.co";

/** Give up rather than hold a checkout request open indefinitely. */
const TIMEOUT_MS = 15_000;

export class PaystackError extends Error {
  readonly httpStatus?: number;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = "PaystackError";
    this.httpStatus = httpStatus;
  }
}

/**
 * Whether the store should offer card payment at all. Both must be true, so
 * that merely having a key present is not enough to start taking money: the
 * flag is the deliberate switch, and `main` deploys straight to customers.
 */
export function paystackEnabled(): boolean {
  return Boolean(process.env.PAYSTACK_SECRET_KEY) && process.env.PAYMENTS_ENABLED === "true";
}

function secretKey(): string {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) throw new PaystackError("PAYSTACK_SECRET_KEY is not set");
  return key;
}

/**
 * Naira to kobo, the unit Paystack charges in.
 *
 * Throws rather than coerces. A fractional or negative amount reaching here
 * means something upstream is wrong, and charging a wrong amount is worse than
 * failing the checkout. Prices are whole-naira integers, so x100 is exact and
 * no float ever enters the calculation.
 */
export function toKobo(naira: number): number {
  if (!Number.isSafeInteger(naira) || naira < 0) {
    throw new PaystackError(`Refusing to charge a non-integer or negative amount: ${naira}`);
  }
  return naira * 100;
}

/**
 * A transaction reference, unique per attempt.
 *
 * Paystack references allow alphanumerics plus `-`, `.` and `=` — no colons.
 * The order id makes it traceable, and the timestamp makes a retry after a
 * declined card a genuinely new transaction rather than a duplicate.
 */
export function buildReference(orderId: string): string {
  return `vg-${orderId.slice(0, 8)}-${Date.now().toString(36)}`;
}

/**
 * Whether a webhook body really came from Paystack.
 *
 * The signature is an HMAC-SHA512 of the RAW request bytes, keyed with the
 * secret key, hex encoded. It must be computed over the unparsed body —
 * re-serializing the parsed JSON produces a different hash and would reject
 * every genuine delivery.
 *
 * Note: Paystack has a newer `Paystack-Signature` header carrying a timestamp
 * and a `whk_` key id, with `x-paystack-signature` marked deprecated but still
 * what most integrations receive. This verifies the latter. If deliveries ever
 * start arriving with only the new header, this will reject them — loudly, in
 * the route's log — rather than quietly trusting anything, and the new scheme
 * needs a signing secret generated in the Paystack dashboard.
 */
export function verifyWebhookSignature(rawBody: string, signature: string | null): boolean {
  if (!signature) return false;

  const expected = createHmac("sha512", secretKey()).update(rawBody, "utf8").digest("hex");

  // timingSafeEqual throws on a length mismatch, so check that first. The
  // length itself is not a secret.
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  if (a.length !== b.length) return false;

  return timingSafeEqual(a, b);
}

/** Posts to Paystack and returns the parsed body, throwing on any failure. */
async function call(path: string, init?: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${PAYSTACK_API}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${secretKey()}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(init?.headers ?? {}),
      },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new PaystackError(
      `Could not reach Paystack: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new PaystackError(`Paystack ${res.status}: response was not JSON`, res.status);
  }

  if (!res.ok) {
    const message =
      typeof body === "object" && body !== null && "message" in body
        ? String((body as { message: unknown }).message)
        : text.slice(0, 200);
    throw new PaystackError(`Paystack ${res.status}: ${message}`, res.status);
  }

  return body;
}

const initializeResponse = z.object({
  status: z.boolean(),
  message: z.string().optional(),
  data: z.object({
    authorization_url: z.string().url(),
    access_code: z.string(),
    reference: z.string(),
  }),
});

/**
 * Creates the hosted payment page and returns the link to send the customer to.
 *
 * `amountNaira` must come from the saved order, never from the request body:
 * the whole point of initializing server-side is that the browser cannot name
 * its own price.
 */
export async function initializeTransaction({
  email,
  amountNaira,
  reference,
  callbackUrl,
}: {
  email: string;
  amountNaira: number;
  reference: string;
  callbackUrl: string;
}): Promise<{ authorizationUrl: string; reference: string }> {
  const body = await call("/transaction/initialize", {
    method: "POST",
    body: JSON.stringify({
      email,
      amount: toKobo(amountNaira),
      currency: "NGN",
      reference,
      callback_url: callbackUrl,
    }),
  });

  const parsed = initializeResponse.safeParse(body);
  if (!parsed.success || !parsed.data.status) {
    throw new PaystackError("Paystack did not return a payment link");
  }

  return {
    authorizationUrl: parsed.data.data.authorization_url,
    reference: parsed.data.data.reference,
  };
}

const verifyResponse = z.object({
  status: z.boolean(),
  message: z.string().optional(),
  data: z.object({
    status: z.string(),
    reference: z.string(),
    amount: z.number().int(),
    currency: z.string(),
    gateway_response: z.string().nullable().optional(),
    paid_at: z.string().nullable().optional(),
  }),
});

export type VerifiedTransaction = {
  /** Paystack's own word: "success", "failed", "abandoned", and others. */
  status: string;
  reference: string;
  /** Kobo, exactly as Paystack reports it. Compare against toKobo(order.total). */
  amountKobo: number;
  currency: string;
  gatewayResponse: string | null;
  paidAt: string | null;
};

/**
 * Asks Paystack what actually happened to a transaction.
 *
 * This is the source of truth, not the customer's return to callback_url and
 * not anything the browser says. The caller must still check the amount and
 * currency against the saved order before providing value — a "success" alone
 * only means some payment happened, not that it was the right one.
 */
export async function verifyTransaction(reference: string): Promise<VerifiedTransaction> {
  const body = await call(`/transaction/verify/${encodeURIComponent(reference)}`);

  const parsed = verifyResponse.safeParse(body);
  if (!parsed.success || !parsed.data.status) {
    throw new PaystackError(`Paystack could not verify reference ${reference}`);
  }

  const d = parsed.data.data;
  return {
    status: d.status,
    reference: d.reference,
    amountKobo: d.amount,
    currency: d.currency,
    gatewayResponse: d.gateway_response ?? null,
    paidAt: d.paid_at ?? null,
  };
}
