import { json, type ActionFunctionArgs } from "@remix-run/node";
import prisma from "../db.server";

// POST /api/event
// Body: { shop, visitorId, sessionId?, events: [{ kind, experimentId, variantId, revenueCents?, payload? }] }

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST,OPTIONS",
  // See api.assign.tsx: allow the legacy ngrok-skip header older convertlab.js
  // builds still send, so the CORS preflight doesn't reject event POSTs.
  "Access-Control-Allow-Headers": "Content-Type, ngrok-skip-browser-warning",
  "Cache-Control": "no-store",
};

const ALLOWED_KINDS = new Set([
  "page_view",
  "product_view",
  "add_to_cart",
  "cart_view",
  "checkout_start",
  "purchase",
  "custom",
]);

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid json" }, { status: 400, headers: CORS });
  }
  const { shop, visitorId, sessionId, events } = body ?? {};
  if (!shop || !visitorId || !Array.isArray(events) || events.length === 0) {
    return json({ error: "shop, visitorId, events required" }, { status: 400, headers: CORS });
  }
  if (events.length > 50) {
    return json({ error: "batch too large" }, { status: 413, headers: CORS });
  }

  // Validate each event + verify that (visitorId, experimentId, variantId) is a
  // real assignment we previously issued. This prevents a storefront caller
  // from inflating any variant's metrics.
  const expIds = Array.from(new Set(events.map((e: any) => String(e.experimentId))));
  const assignments = await prisma.assignment.findMany({
    where: { shopDomain: shop, visitorId, experimentId: { in: expIds } },
  });
  const assignMap = new Map(assignments.map((a) => [a.experimentId, a.variantId]));

  const toCreate: any[] = [];
  for (const e of events) {
    if (!ALLOWED_KINDS.has(e.kind)) continue;
    const expectedVariant = assignMap.get(String(e.experimentId));
    if (!expectedVariant) continue;
    if (expectedVariant !== String(e.variantId)) continue;
    toCreate.push({
      shopDomain: shop,
      experimentId: String(e.experimentId),
      variantId: expectedVariant,
      visitorId,
      sessionId: sessionId ? String(sessionId) : undefined,
      kind: e.kind,
      revenueCents: typeof e.revenueCents === "number" ? Math.round(e.revenueCents) : null,
      payload: e.payload ?? {},
    });
  }
  if (toCreate.length === 0) {
    return json({ accepted: 0 }, { headers: CORS });
  }
  await prisma.event.createMany({ data: toCreate });
  return json({ accepted: toCreate.length }, { headers: CORS });
};

export const loader = () => new Response("Method Not Allowed", { status: 405, headers: CORS });
