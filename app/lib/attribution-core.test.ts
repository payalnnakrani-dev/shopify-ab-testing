// Phase 1 — Test 2 (duplicate webhook), Test 3 (preview isolation),
// Test 4 (normal attribution). Run with: node --test
//
// These exercise the pure order-attribution core used by the
// webhooks.orders.create route. The route adapts Prisma to the AttributionDb
// interface; here we inject an in-memory fake whose upserts are idempotent on
// (shop, orderId, experimentId) — exactly like the DB unique constraints — so
// the tests prove the real behavior without a database.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseAssignmentStamp,
  parseOrderMoney,
  filterAttributable,
  attributeOrder,
  type AttributionDb,
} from "./attribution-core.ts";

// --- an in-memory fake DB that mimics the real unique constraints -----------
function makeFakeDb(opts: {
  realAssignments: Array<{ experimentId: string; variantId: string }>;
  variants: Record<string, { experimentId: string; shopDomain: string }>;
}) {
  const orderAttributions = new Map<string, any>();
  const events = new Map<string, any>();
  let attrUpsertCalls = 0;
  let eventUpsertCalls = 0;

  const db: AttributionDb = {
    async getRealAssignments() {
      return opts.realAssignments;
    },
    async getVariant(variantId) {
      return opts.variants[variantId] ?? null;
    },
    async upsertOrderAttribution(key, data) {
      attrUpsertCalls++;
      const k = `${key.shop}|${key.shopifyOrderId}|${key.experimentId}`;
      if (!orderAttributions.has(k)) orderAttributions.set(k, { ...key, ...data }); // idempotent create
    },
    async upsertPurchaseEvent(key, data) {
      eventUpsertCalls++;
      const k = `${key.shop}|${key.shopifyOrderId}|${key.experimentId}`;
      if (!events.has(k)) events.set(k, { ...key, ...data }); // idempotent create
    },
  };
  return { db, orderAttributions, events, calls: () => ({ attrUpsertCalls, eventUpsertCalls }) };
}

const SHOP = "payal-demo-store.myshopify.com";

function orderWith(stamp: unknown, id = "1001") {
  return {
    id,
    total_price: "50.00",
    total_discounts: "5.00",
    total_tax: "4.00",
    total_shipping_price_set: { shop_money: { amount: "3.00" } },
    created_at: "2026-11-27T10:00:00Z",
    note_attributes: [{ name: "_convertlab_a", value: JSON.stringify(stamp) }],
  };
}

test("parseAssignmentStamp: valid, missing, and malformed", () => {
  assert.deepEqual(
    parseAssignmentStamp(JSON.stringify({ visitorId: "v1", assignments: { exp1: "var1" } })),
    { visitorId: "v1", assignments: { exp1: "var1" } },
  );
  assert.equal(parseAssignmentStamp(null), null);
  assert.equal(parseAssignmentStamp("{not json"), null);
  assert.equal(parseAssignmentStamp(JSON.stringify({ visitorId: "v1" })), null); // no assignments
});

test("parseOrderMoney: integer cents, no float drift", () => {
  const m = parseOrderMoney(orderWith({}));
  assert.equal(m.grossRevenueCents, 5000);
  assert.equal(m.discountsCents, 500);
  assert.equal(m.taxesCents, 400);
  assert.equal(m.shippingCents, 300);
});

test("filterAttributable: keeps only pairs backed by a real assignment", () => {
  const out = filterAttributable(
    { exp1: "var1", exp2: "var_preview" },
    [{ experimentId: "exp1", variantId: "var1" }], // exp2 has NO real assignment
  );
  assert.deepEqual(out, [{ experimentId: "exp1", variantId: "var1" }]);
});

test("Test 4: a real assigned visitor's order is attributed with correct revenue", async () => {
  const stamp = { visitorId: "shopper-1", assignments: { exp1: "var1" } };
  const { db, orderAttributions, events } = makeFakeDb({
    realAssignments: [{ experimentId: "exp1", variantId: "var1" }],
    variants: { var1: { experimentId: "exp1", shopDomain: SHOP } },
  });

  const res = await attributeOrder(db, SHOP, orderWith(stamp));

  assert.deepEqual(res.attributed, [{ experimentId: "exp1", variantId: "var1" }]);
  assert.equal(orderAttributions.size, 1);
  assert.equal(events.size, 1);
  const attr = [...orderAttributions.values()][0];
  assert.equal(attr.grossRevenueCents, 5000);
  assert.equal(attr.variantId, "var1");
  const ev = [...events.values()][0];
  assert.equal(ev.revenueCents, 4500); // gross - discounts
});

test("Test 3: preview purchase (no real assignment) is NOT attributed", async () => {
  // In preview mode no Assignment row exists → getRealAssignments returns [].
  const stamp = { visitorId: "merchant-qa", assignments: { exp1: "var1" } };
  const { db, orderAttributions, events } = makeFakeDb({
    realAssignments: [], // <- the key: merchant never got a persisted assignment
    variants: { var1: { experimentId: "exp1", shopDomain: SHOP } },
  });

  const res = await attributeOrder(db, SHOP, orderWith(stamp));

  assert.deepEqual(res.attributed, []);
  assert.equal(orderAttributions.size, 0, "preview order must NOT create attribution");
  assert.equal(events.size, 0, "preview order must NOT create a purchase event");
});

test("Test 2: processing the same webhook twice is idempotent", async () => {
  const stamp = { visitorId: "shopper-1", assignments: { exp1: "var1" } };
  const fake = makeFakeDb({
    realAssignments: [{ experimentId: "exp1", variantId: "var1" }],
    variants: { var1: { experimentId: "exp1", shopDomain: SHOP } },
  });

  const order = orderWith(stamp, "1001");
  await attributeOrder(fake.db, SHOP, order);
  await attributeOrder(fake.db, SHOP, order); // Shopify retry / duplicate delivery

  // Upsert was attempted twice...
  assert.equal(fake.calls().attrUpsertCalls, 2);
  assert.equal(fake.calls().eventUpsertCalls, 2);
  // ...but only ONE record of each exists (idempotent on shop+orderId+experiment).
  assert.equal(fake.orderAttributions.size, 1, "revenue must not be double-counted");
  assert.equal(fake.events.size, 1, "only one purchase event per order+experiment");
});

test("Test 2b: a tampered stamp pointing at the wrong variant is dropped", async () => {
  const stamp = { visitorId: "shopper-1", assignments: { exp1: "var_evil" } };
  const { db, orderAttributions } = makeFakeDb({
    realAssignments: [{ experimentId: "exp1", variantId: "var1" }], // real is var1
    variants: { var_evil: { experimentId: "exp1", shopDomain: SHOP } },
  });
  const res = await attributeOrder(db, SHOP, orderWith(stamp));
  assert.deepEqual(res.attributed, []);
  assert.equal(orderAttributions.size, 0);
});
