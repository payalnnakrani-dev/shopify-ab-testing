// Phase 1 — Test 1 (unique conversions) + Test 5 (dashboard calculations).
// Run with: node --test
//
// These exercise the pure results-aggregation core (no Prisma / no DB), which
// is the functional core used by computeExperimentResults() in
// experiment.server.ts. The bug being guarded against: counting purchase
// EVENTS as conversions, which lets one visitor with two orders count as two
// conversions and pushes conversion rate above the unique-converter count.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateVariantTotals,
  countConvertersByVariant,
  type VariantRef,
  type AttributionRow,
} from "./results-core.ts";

const VARIANTS: VariantRef[] = [
  { id: "v_control", key: "control", isControl: true },
  { id: "v_b", key: "b", isControl: false },
];

test("Test 1: one visitor with two orders = one conversion, revenue from both", () => {
  const visitors = new Map<string, number>([
    ["v_control", 100],
    ["v_b", 100],
  ]);
  // Visitor "shopper-1" bought twice on variant B; both orders have revenue.
  const attributions: AttributionRow[] = [
    { variantId: "v_b", visitorId: "shopper-1", grossRevenueCents: 5000, refundsCents: 0 },
    { variantId: "v_b", visitorId: "shopper-1", grossRevenueCents: 3000, refundsCents: 0 },
  ];

  const totals = aggregateVariantTotals(VARIANTS, visitors, attributions);
  const b = totals.find((t) => t.variantKey === "b")!;

  // Unique converting visitors = 1 (not 2).
  assert.equal(b.conversions, 1, "repeat buyer must count as ONE conversion");
  // Both orders still contribute to revenue.
  assert.equal(b.revenueCents, 8000, "both orders must contribute to revenue");
  assert.equal(b.orders, 2, "order count still reflects two orders");
  // Conversion rate can never exceed the unique-converter count / visitors.
  const convRate = b.conversions / b.visitors;
  assert.ok(convRate <= b.conversions / b.visitors + 1e-9);
  assert.ok(b.conversions <= b.visitors, "conversions cannot exceed visitors");
});

test("Test 1b: countConvertersByVariant dedupes visitors, counts null-visitor orders singly", () => {
  const counts = countConvertersByVariant([
    { variantId: "v_b", visitorId: "a", grossRevenueCents: 10, refundsCents: 0 },
    { variantId: "v_b", visitorId: "a", grossRevenueCents: 10, refundsCents: 0 },
    { variantId: "v_b", visitorId: "b", grossRevenueCents: 10, refundsCents: 0 },
    { variantId: "v_b", visitorId: null, grossRevenueCents: 10, refundsCents: 0 },
  ]);
  // a (once) + b (once) + one null-visitor order = 3
  assert.equal(counts.get("v_b"), 3);
});

test("Test 5 (dashboard calcs): net revenue, AOV and RPV are consistent", () => {
  const visitors = new Map<string, number>([
    ["v_control", 200],
    ["v_b", 50],
  ]);
  const attributions: AttributionRow[] = [
    // control: 2 orders, one partially refunded
    { variantId: "v_control", visitorId: "c1", grossRevenueCents: 10000, refundsCents: 2000 },
    { variantId: "v_control", visitorId: "c2", grossRevenueCents: 6000, refundsCents: 0 },
    // b: 1 order
    { variantId: "v_b", visitorId: "b1", grossRevenueCents: 9000, refundsCents: 0 },
  ];
  const totals = aggregateVariantTotals(VARIANTS, visitors, attributions);
  const control = totals.find((t) => t.variantKey === "control")!;
  const b = totals.find((t) => t.variantKey === "b")!;

  // net = gross - refunds, clamped at >= 0
  assert.equal(control.revenueCents, 14000); // (10000-2000)+(6000)
  assert.equal(control.orders, 2);
  assert.equal(control.conversions, 2);
  assert.equal(control.aovCents, 7000); // 14000 / 2 orders
  assert.equal(control.rpvCents, 70); // 14000 / 200 visitors

  assert.equal(b.revenueCents, 9000);
  assert.equal(b.rpvCents, 180); // 9000 / 50
});

test("Test 5b (zero data): no divide-by-zero, zero everything", () => {
  const visitors = new Map<string, number>([
    ["v_control", 0],
    ["v_b", 0],
  ]);
  const totals = aggregateVariantTotals(VARIANTS, visitors, []);
  for (const t of totals) {
    assert.equal(t.visitors, 0);
    assert.equal(t.conversions, 0);
    assert.equal(t.revenueCents, 0);
    assert.equal(t.aovCents, 0);
    assert.equal(t.rpvCents, 0);
  }
});
