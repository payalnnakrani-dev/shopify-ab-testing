// Run with: node --test  (Node >= 22 strips TypeScript types natively; no deps)
// Kept dependency-free in intent.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  analyzeBinary,
  analyzeContinuous,
  normalCdf,
  normalInv,
  requiredSampleSize,
  wilsonInterval,
} from "./stats.ts";

test("normalCdf matches known values", () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6);
  assert.ok(Math.abs(normalCdf(1.96) - 0.975) < 1e-3);
  assert.ok(Math.abs(normalCdf(-1.96) - 0.025) < 1e-3);
});

test("normalInv is inverse of normalCdf", () => {
  for (const p of [0.1, 0.25, 0.5, 0.75, 0.9]) {
    assert.ok(Math.abs(normalCdf(normalInv(p)) - p) < 1e-4);
  }
});

test("wilsonInterval degenerate cases", () => {
  assert.deepEqual(wilsonInterval(0, 0), [0, 0]);
  const [lo, hi] = wilsonInterval(50, 100);
  assert.ok(lo > 0.39 && lo < 0.41);
  assert.ok(hi > 0.59 && hi < 0.61);
});

test("analyzeBinary assigns high P(best) to clearly better variant", () => {
  const out = analyzeBinary(
    { control: { visitors: 10000, conversions: 500 }, a: { visitors: 10000, conversions: 700 } },
    { controlKey: "control", monteCarloDraws: 5000 },
  );
  const a = out.find((r) => r.variantKey === "a")!;
  assert.ok(a.probabilityBest > 0.99);
  assert.ok(a.liftVsControl! > 0.35 && a.liftVsControl! < 0.45);
  assert.ok(a.pValue! < 1e-5);
});

test("analyzeContinuous Welch lift detection", () => {
  // Control: n=1000, mean=10, var=400 (sd=20)
  const nC = 1000, meanC = 10, varC = 400;
  const sumXc = nC * meanC;
  const sumX2c = (nC - 1) * varC + nC * meanC * meanC;
  // Variant: n=1000, mean=12, var=400
  const nA = 1000, meanA = 12;
  const sumXa = nA * meanA;
  const sumX2a = (nA - 1) * varC + nA * meanA * meanA;
  const out = analyzeContinuous(
    {
      control: { visitors: nC, sumX: sumXc, sumX2: sumX2c },
      a: { visitors: nA, sumX: sumXa, sumX2: sumX2a },
    },
    { controlKey: "control" },
  );
  const a = out.find((r) => r.variantKey === "a")!;
  assert.ok(Math.abs(a.mean - 12) < 1e-6);
  assert.ok(a.liftVsControl! > 0.15 && a.liftVsControl! < 0.25);
  assert.ok(a.pValue! < 0.05);
});

test("requiredSampleSize grows as MDE shrinks", () => {
  const big = requiredSampleSize(0.05, 0.5);
  const small = requiredSampleSize(0.05, 0.05);
  assert.ok(small > big * 50);
});
