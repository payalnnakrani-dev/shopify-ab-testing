import { appendFileSync } from "node:fs";
import type { ActionFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { attributeOrder, type AttributionDb } from "../lib/attribution-core";

// TEMPORARY diagnostic — remove after verifying attribution works.
function clDebug(entry: unknown) {
  try {
    appendFileSync("_cl_webhook.log", JSON.stringify(entry) + "\n");
  } catch {
    // ignore
  }
}

/**
 * orders/create — attribute the order to the experiment(s) the buyer was
 * assigned to, when the storefront passed an assignment token through
 * cart attributes / note attributes.
 *
 * On a storefront with the ConvertLab theme extension installed, every
 * add-to-cart call writes `attributes[_convertlab_a]` containing a JSON
 * object { visitorId, assignments: { experimentId: variantId } }.
 *
 * Correctness guarantees (enforced in lib/attribution-core.ts, unit tested):
 *   - Preview isolation: an order is attributed ONLY when a genuine Assignment
 *     exists for (visitor, experiment) with the stamped variant. Preview visits
 *     never persist an Assignment, so merchant QA purchases are dropped.
 *   - Idempotency: both OrderAttribution and the purchase Event are written via
 *     upserts keyed on (shop, shopifyOrderId, experimentId), so Shopify's
 *     at-least-once delivery cannot double-count revenue or conversions.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  let authed;
  try {
    authed = await authenticate.webhook(request);
  } catch (e) {
    clDebug({
      at: new Date().toISOString(),
      phase: "auth_failed",
      method: request.method,
      topic: request.headers.get("x-shopify-topic"),
      hmacPresent: !!request.headers.get("x-shopify-hmac-sha256"),
      error: String(e),
    });
    throw e;
  }
  const { payload, shop } = authed;
  const order = payload as any;

  // Adapt Prisma to the DB-free attribution core.
  const db: AttributionDb = {
    getRealAssignments: (shopDomain, visitorId, experimentIds) =>
      prisma.assignment.findMany({
        where: { shopDomain, visitorId, experimentId: { in: experimentIds } },
        select: { experimentId: true, variantId: true },
      }),
    getVariant: async (variantId) => {
      const v = await prisma.variant.findUnique({
        where: { id: variantId },
        include: { experiment: { select: { shopDomain: true } } },
      });
      if (!v) return null;
      return { experimentId: v.experimentId, shopDomain: v.experiment.shopDomain };
    },
    upsertOrderAttribution: async (key, data) => {
      await prisma.orderAttribution.upsert({
        where: {
          shopDomain_shopifyOrderId_experimentId: {
            shopDomain: key.shop,
            shopifyOrderId: key.shopifyOrderId,
            experimentId: key.experimentId,
          },
        },
        update: {},
        create: {
          shopDomain: key.shop,
          shopifyOrderId: key.shopifyOrderId,
          experimentId: key.experimentId,
          variantId: data.variantId,
          visitorId: data.visitorId ?? undefined,
          grossRevenueCents: data.grossRevenueCents,
          discountsCents: data.discountsCents,
          shippingCents: data.shippingCents,
          taxesCents: data.taxesCents,
          occurredAt: new Date(data.occurredAt),
        },
      });
    },
    upsertPurchaseEvent: async (key, data) => {
      await prisma.event.upsert({
        where: {
          shopDomain_shopifyOrderId_experimentId: {
            shopDomain: key.shop,
            shopifyOrderId: key.shopifyOrderId,
            experimentId: key.experimentId,
          },
        },
        update: {},
        create: {
          shopDomain: key.shop,
          experimentId: key.experimentId,
          variantId: data.variantId,
          // attribution-core guarantees visitorId is set by the time it calls
          // this upsert (it bails with "no_visitor" earlier otherwise).
          visitorId: data.visitorId ?? "",
          kind: "purchase",
          revenueCents: data.revenueCents,
          discountCents: data.discountCents,
          shopifyOrderId: key.shopifyOrderId,
          occurredAt: new Date(data.occurredAt),
        },
      });
    },
  };

  const result = await attributeOrder(db, shop, order);
  clDebug({
    at: new Date().toISOString(),
    shop,
    orderId: order?.id,
    noteAttributes: order?.note_attributes ?? null,
    result,
  });
  return new Response();
};
