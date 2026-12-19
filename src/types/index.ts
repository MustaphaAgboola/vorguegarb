export type Product = {
  id: string;
  name: string;
  slug: string;
  description: string;
  price: number; // integer naira
  category: string;
  image_url: string | null;
  sizes: string[];
  in_stock: boolean;
  created_at: string;
};

export type OrderItem = {
  id: string;
  name: string;
  unit_price: number;
  size: string | null;
  quantity: number;
};

export const ORDER_STATUSES = ["pending", "confirmed", "delivered", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** How the customer chose to pay. */
export const PAYMENT_METHODS = ["on_delivery", "paystack"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/**
 * Where the money is. Separate from OrderStatus, which is about fulfilment:
 * "unpaid" is the correct, terminal state for a pay-on-delivery order, so a
 * delivered order that is still unpaid is a cash sale rather than a problem.
 */
export const PAYMENT_STATUSES = ["unpaid", "pending", "paid", "failed"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export type Order = {
  id: string;
  /** Only selected in the admin-wide orders view; RLS scopes it away otherwise. */
  user_id?: string;
  status: OrderStatus;
  total: number;
  full_name: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  notes: string;
  email_sent_at: string | null;
  created_at: string;
  order_items?: OrderItem[];
  /**
   * Payment columns are optional because most projections do not select them.
   * Add them to a query's column list before relying on them being present.
   */
  payment_method?: PaymentMethod;
  payment_status?: PaymentStatus;
  payment_reference?: string | null;
  paid_at?: string | null;
  /** Naira, same unit as `total`. */
  amount_paid?: number | null;
};
