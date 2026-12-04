// Pure results-aggregation core (no Prisma, no DB) — the functional core used
// by computeExperimentResults() in experiment.server.ts.
//
// Conversions are counted as UNIQUE CONVERTING VISITORS, derived from the
// authoritative (and webhook-deduped) OrderAttribution rows — NOT from raw
// purchase events. This guarantees:
//   * a visitor who buys twice counts as ONE conversion (all orders still
//     contribute to revenue), and
//   * duplicate webhook deliveries cannot inflate conversions (attributions are
//     idempotent on shop+orderId+experiment, so there is only one row to count).

export interface VariantRef {
  id: string;
  key: string;
  isControl: boolean;
}

export interface AttributionRow {
  variantId: string;
  visitorId: string | null;
  grossRevenueCents: number;
  refundsCents: number;
  discountsCents?: number;
}

export interface VariantTotals {
  variantKey: string;
  visitors: number; // distinct assigned visitors
  conversions: number; // distinct converting visitors (unique)
  orders: number; // number of attributed orders
  revenueCents: number; // net = max(0, gross - refunds)
  aovCents: number; // net revenue / orders
  rpvCents: number; // net revenue / visitors
  discountsCents: number; // sum of discounts across attributed orders
  profitPerOrderCents: number; // (net - discounts) / orders — no COGS available
}

/**
 * Unique converting visitors per variant id.
 * A visitor with several orders counts once. Orders with no visitorId cannot be
 * de-duplicated, so each such order counts as one conversion.
 */
export function countConvertersByVariant(
  attributions: AttributionRow[],
): Map<string, number> {
  const visitorsSeen = new Map<string, Set<string>>();
  const nullVisitorOrders = new Map<string, number>();

  for (const a of attributions) {
    if (a.visitorId == null) {
      nullVisitorOrders.set(a.variantId, (nullVisitorOrders.get(a.variantId) ?? 0) + 1);
      continue;
    }
    let set = visitorsSeen.get(a.variantId);
    if (!set) {
      set = new Set<string>();
      visitorsSeen.set(a.variantId, set);
    }
    set.add(a.visitorId);
  }

  const out = new Map<string, number>();
  const variantIds = new Set<string>([...visitorsSeen.keys(), ...nullVisitorOrders.keys()]);
  for (const id of variantIds) {
    out.set(id, (visitorsSeen.get(id)?.size ?? 0) + (nullVisitorOrders.get(id) ?? 0));
  }
  return out;
}

/**
 * Aggregate per-variant totals from assignment visitor counts + order
 * attributions. `visitorsByVariantId` maps a variant id → number of distinct
 * assigned visitors (an Assignment row is unique per (experiment, visitor), so
 * a plain count is already a distinct count).
 */
export function aggregateVariantTotals(
  variants: VariantRef[],
  visitorsByVariantId: Map<string, number>,
  attributions: AttributionRow[],
): VariantTotals[] {
  const converters = countConvertersByVariant(attributions);

  const revByVariant = new Map<
    string,
    { gross: number; refunds: number; discounts: number; orders: number }
  >();
  for (const a of attributions) {
    const cur = revByVariant.get(a.variantId) ?? { gross: 0, refunds: 0, discounts: 0, orders: 0 };
    cur.gross += a.grossRevenueCents;
    cur.refunds += a.refundsCents;
    cur.discounts += a.discountsCents ?? 0;
    cur.orders += 1;
    revByVariant.set(a.variantId, cur);
  }

  return variants.map((v) => {
    const visitors = visitorsByVariantId.get(v.id) ?? 0;
    const rev = revByVariant.get(v.id) ?? { gross: 0, refunds: 0, discounts: 0, orders: 0 };
    const netRev = Math.max(0, rev.gross - rev.refunds);
    const orders = rev.orders;
    const profitPerOrderCents =
      orders > 0 ? Math.max(0, Math.round((netRev - rev.discounts) / orders)) : 0;
    return {
      variantKey: v.key,
      visitors,
      conversions: converters.get(v.id) ?? 0,
      orders,
      revenueCents: netRev,
      aovCents: orders > 0 ? Math.round(netRev / orders) : 0,
      rpvCents: visitors > 0 ? Math.round(netRev / visitors) : 0,
      discountsCents: rev.discounts,
      profitPerOrderCents,
    };
  });
}
