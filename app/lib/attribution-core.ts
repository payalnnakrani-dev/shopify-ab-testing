// Pure order-attribution core (no Prisma, no DB) used by the
// webhooks.orders.create route. The route adapts Prisma to the AttributionDb
// interface and passes it in; everything here is deterministic and testable.
//
// Two guarantees enforced here:
//   1. Preview isolation — an order is attributed ONLY when a genuine
//      Assignment exists for (visitor, experiment) with the stamped variant.
//      Preview visits never persist an Assignment, so preview purchases are
//      dropped. This also defeats a tampered cart stamp.
//   2. Idempotency — writes go through upserts keyed on
//      (shop, shopifyOrderId, experimentId), so a retried/duplicated webhook
//      neither double-counts revenue nor creates a second purchase event.

export interface AssignmentStamp {
  visitorId?: string;
  assignments: Record<string, string>; // experimentId -> variantId
}

/** Parse the `_convertlab_a` cart/note attribute. Returns null if unusable. */
export function parseAssignmentStamp(
  raw: string | null | undefined,
): AssignmentStamp | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  const assignments = obj.assignments;
  if (!assignments || typeof assignments !== "object") return null;
  // Keep only string->string entries.
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(assignments as Record<string, unknown>)) {
    if (typeof v === "string") clean[k] = v;
  }
  return {
    visitorId: typeof obj.visitorId === "string" ? obj.visitorId : undefined,
    assignments: clean,
  };
}

export interface OrderMoney {
  grossRevenueCents: number;
  discountsCents: number;
  shippingCents: number;
  taxesCents: number;
}

function toCents(amount: unknown): number {
  const n = parseFloat(String(amount ?? "0"));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** Extract monetary values as integer cents from a Shopify order payload. */
export function parseOrderMoney(order: any): OrderMoney {
  return {
    grossRevenueCents: toCents(order?.total_price),
    discountsCents: toCents(order?.total_discounts),
    shippingCents: toCents(order?.total_shipping_price_set?.shop_money?.amount),
    taxesCents: toCents(order?.total_tax),
  };
}

/**
 * Keep only stamped (experimentId -> variantId) pairs that match a real
 * assignment for this visitor. Excludes preview purchases (no assignment) and
 * tampered stamps (wrong variant).
 */
export function filterAttributable(
  stamped: Record<string, string>,
  realAssignments: Array<{ experimentId: string; variantId: string }>,
): Array<{ experimentId: string; variantId: string }> {
  const real = new Map(realAssignments.map((a) => [a.experimentId, a.variantId]));
  const out: Array<{ experimentId: string; variantId: string }> = [];
  for (const [experimentId, variantId] of Object.entries(stamped)) {
    if (real.get(experimentId) === variantId) out.push({ experimentId, variantId });
  }
  return out;
}

// --- DB-injected orchestration ----------------------------------------------

export interface AttributionKey {
  shop: string;
  shopifyOrderId: string;
  experimentId: string;
}

export interface AttributionDb {
  getRealAssignments(
    shop: string,
    visitorId: string,
    experimentIds: string[],
  ): Promise<Array<{ experimentId: string; variantId: string }>>;
  getVariant(
    variantId: string,
  ): Promise<{ experimentId: string; shopDomain: string } | null>;
  upsertOrderAttribution(
    key: AttributionKey,
    data: {
      variantId: string;
      visitorId: string | null;
      grossRevenueCents: number;
      discountsCents: number;
      shippingCents: number;
      taxesCents: number;
      occurredAt: string;
    },
  ): Promise<void>;
  upsertPurchaseEvent(
    key: AttributionKey,
    data: {
      variantId: string;
      visitorId: string | null;
      revenueCents: number;
      discountCents: number;
      occurredAt: string;
    },
  ): Promise<void>;
}

export interface AttributeOrderResult {
  attributed: Array<{ experimentId: string; variantId: string }>;
  skipped: "no_stamp" | "no_visitor" | null;
}

/**
 * Attribute a Shopify order to the experiment/variant the buyer was really
 * assigned to. Idempotent and preview-safe (see module header).
 */
export async function attributeOrder(
  db: AttributionDb,
  shop: string,
  order: any,
): Promise<AttributeOrderResult> {
  const attributes: Array<{ name: string; value: string }> = order?.note_attributes ?? [];
  const raw = attributes.find((a) => a.name === "_convertlab_a")?.value;
  const stamp = parseAssignmentStamp(raw);
  if (!stamp) return { attributed: [], skipped: "no_stamp" };

  // We can only verify a real assignment when we know who the visitor is.
  if (!stamp.visitorId) return { attributed: [], skipped: "no_visitor" };

  const experimentIds = Object.keys(stamp.assignments);
  if (experimentIds.length === 0) return { attributed: [], skipped: null };

  const real = await db.getRealAssignments(shop, stamp.visitorId, experimentIds);
  const attributable = filterAttributable(stamp.assignments, real);

  const money = parseOrderMoney(order);
  const shopifyOrderId = String(order.id);
  const occurredAt = String(order.created_at ?? new Date().toISOString());

  const attributed: Array<{ experimentId: string; variantId: string }> = [];
  for (const { experimentId, variantId } of attributable) {
    // Belt-and-braces: the variant must really belong to this experiment + shop.
    const variant = await db.getVariant(variantId);
    if (!variant) continue;
    if (variant.experimentId !== experimentId) continue;
    if (variant.shopDomain !== shop) continue;

    const key: AttributionKey = { shop, shopifyOrderId, experimentId };
    await db.upsertOrderAttribution(key, {
      variantId,
      visitorId: stamp.visitorId ?? null,
      grossRevenueCents: money.grossRevenueCents,
      discountsCents: money.discountsCents,
      shippingCents: money.shippingCents,
      taxesCents: money.taxesCents,
      occurredAt,
    });
    await db.upsertPurchaseEvent(key, {
      variantId,
      visitorId: stamp.visitorId ?? null,
      revenueCents: money.grossRevenueCents - money.discountsCents,
      discountCents: money.discountsCents,
      occurredAt,
    });
    attributed.push({ experimentId, variantId });
  }

  return { attributed, skipped: null };
}
