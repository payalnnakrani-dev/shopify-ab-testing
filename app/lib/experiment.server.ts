import prisma from "~/db.server";
import {
  analyzeBinary,
  analyzeContinuous,
  type VariantBinaryResult,
  type VariantContinuousResult,
} from "./stats";
import { aggregateVariantTotals } from "./results-core";

export interface ExperimentResultsPayload {
  experimentId: string;
  primaryKpi: string;
  binary?: VariantBinaryResult[];
  continuous?: VariantContinuousResult[];
  totals: {
    variantKey: string;
    visitors: number;
    conversions: number;
    orders: number;
    revenueCents: number;
    aovCents: number;
    rpvCents: number;
    discountsCents: number;
    profitPerOrderCents: number;
  }[];
  winningVariantKey: string | null;
  winningEvidenceStrong: boolean;
}

/** Aggregates raw events + order attributions into variant-level metrics. */
export async function computeExperimentResults(
  experimentId: string,
): Promise<ExperimentResultsPayload> {
  const experiment = await prisma.experiment.findUnique({
    where: { id: experimentId },
    include: { variants: true },
  });
  if (!experiment) throw new Error("experiment not found");

  const control = experiment.variants.find((v) => v.isControl) ?? experiment.variants[0];
  if (!control) throw new Error("no variants");

  // Visitors: distinct Assignment rows per variant (unique per (exp, visitor)).
  const visitorsByVariant = await prisma.assignment.groupBy({
    by: ["variantId"],
    where: { experimentId },
    _count: { _all: true },
  });
  const visitorsByVariantId = new Map(
    visitorsByVariant.map((r) => [r.variantId, r._count._all]),
  );

  // Conversions + revenue come from the authoritative, webhook-deduped
  // OrderAttribution rows. Conversions are counted as UNIQUE converting
  // visitors (a repeat buyer counts once), and duplicate webhook deliveries
  // cannot inflate anything because attributions are idempotent on
  // (shop, orderId, experiment). See results-core.ts.
  const attributions = await prisma.orderAttribution.findMany({
    where: { experimentId },
    select: {
      variantId: true,
      visitorId: true,
      grossRevenueCents: true,
      refundsCents: true,
      discountsCents: true,
    },
  });

  const variantRefs = experiment.variants.map((v) => ({
    id: v.id,
    key: v.key,
    isControl: v.isControl,
  }));
  const totals = aggregateVariantTotals(variantRefs, visitorsByVariantId, attributions);

  const samples = Object.fromEntries(
    totals.map((t) => [t.variantKey, { visitors: t.visitors, conversions: t.conversions }]),
  );
  const binary = analyzeBinary(samples, { controlKey: control.key });

  // Continuous metric: per-visitor revenue. We don't have per-visitor rev list
  // in a single aggregate, so for a defensible test we need sum and sum of
  // squares on revenueCents per visitor. For now we compute it with a second
  // query that groups events by visitor.
  const perVisitorRevenue = await prisma.$queryRawUnsafe<
    { variantId: string; sumX: number; sumX2: number; n: number }[]
  >(`
    SELECT "variantId",
           SUM(rev)::float as "sumX",
           SUM(rev*rev)::float as "sumX2",
           COUNT(*)::int as n
    FROM (
      SELECT a."variantId", a."visitorId",
             COALESCE(SUM(o."grossRevenueCents" - o."refundsCents"), 0) as rev
      FROM "Assignment" a
      LEFT JOIN "OrderAttribution" o
        ON o."visitorId" = a."visitorId"
       AND o."experimentId" = a."experimentId"
      WHERE a."experimentId" = $1
      GROUP BY a."variantId", a."visitorId"
    ) per_visitor
    GROUP BY "variantId"
  `, experimentId);

  const continuousSamples: Record<string, { visitors: number; sumX: number; sumX2: number }> = {};
  for (const v of experiment.variants) {
    const row = perVisitorRevenue.find((r) => r.variantId === v.id);
    continuousSamples[v.key] = {
      visitors: row?.n ?? 0,
      sumX: row?.sumX ?? 0,
      sumX2: row?.sumX2 ?? 0,
    };
  }
  const continuous = analyzeContinuous(continuousSamples, { controlKey: control.key });

  // Pick a winner only when evidence is strong.
  //
  // Only two KPIs are validated end-to-end: conversion_rate (binary on unique
  // converters) and revenue_per_visitor (continuous on per-visitor revenue).
  // For any other KPI we still render the raw results table but DO NOT declare
  // a winner — we must never present a significance call on a metric we don't
  // yet compute correctly (add_to_cart_rate, average_order_value,
  // profit_per_visitor). See the new-experiment form, which only offers the
  // supported KPIs.
  const SUPPORTED_KPIS = new Set(["conversion_rate", "revenue_per_visitor"]);
  const kpiSupported = SUPPORTED_KPIS.has(experiment.primaryKpi);
  const useRevenueMetric = experiment.primaryKpi === "revenue_per_visitor";
  let winningVariantKey: string | null = null;
  let strong = false;
  if (!kpiSupported) {
    // Unsupported KPI — leave winner unset (table still shows raw numbers).
  } else if (useRevenueMetric) {
    const best = continuous
      .filter((r) => r.variantKey !== control.key)
      .filter((r) => r.pValue !== null && r.pValue < 0.05 && (r.liftVsControl ?? 0) > 0)
      .sort((a, b) => (b.liftVsControl ?? 0) - (a.liftVsControl ?? 0))[0];
    if (best) {
      winningVariantKey = best.variantKey;
      // require min sample too
      const sample = totals.find((t) => t.variantKey === best.variantKey);
      strong = (sample?.visitors ?? 0) >= 500;
    }
  } else {
    const best = binary
      .filter((r) => r.variantKey !== control.key)
      .filter((r) => r.probabilityBest > 0.95 && (r.liftVsControl ?? 0) > 0)
      .sort((a, b) => b.probabilityBest - a.probabilityBest)[0];
    if (best) {
      winningVariantKey = best.variantKey;
      const sample = totals.find((t) => t.variantKey === best.variantKey);
      strong = (sample?.visitors ?? 0) >= 500 && (sample?.conversions ?? 0) >= 50;
    }
  }

  return {
    experimentId,
    primaryKpi: experiment.primaryKpi,
    binary,
    continuous,
    totals,
    winningVariantKey,
    winningEvidenceStrong: strong,
  };
}

export interface DailyTimeseriesPayload {
  /** ISO YYYY-MM-DD days present in the data, ascending. */
  days: string[];
  /** Per-variant-key rows aligned 1:1 with `days` (gaps filled with zeros). */
  byVariant: Record<
    string,
    Array<{ day: string; visitors: number; conversions: number; revenueCents: number }>
  >;
}

/**
 * Per-day visitors, converting visitors and net revenue for each variant, used
 * by the "Performance Over Time" chart. Visitors come from Assignment rows
 * (firstSeenAt), conversions + revenue from OrderAttribution (occurredAt).
 * The caller turns these into daily or cumulative series client-side.
 */
export async function computeDailyTimeseries(
  experimentId: string,
): Promise<DailyTimeseriesPayload> {
  const experiment = await prisma.experiment.findUnique({
    where: { id: experimentId },
    include: { variants: true },
  });
  if (!experiment) return { days: [], byVariant: {} };
  const idToKey = new Map(experiment.variants.map((v) => [v.id, v.key]));

  const [visitorRows, convRows] = await Promise.all([
    prisma.$queryRawUnsafe<{ variantId: string; day: string; n: number }[]>(
      `SELECT "variantId",
              to_char(date_trunc('day', "firstSeenAt"), 'YYYY-MM-DD') as day,
              COUNT(*)::int as n
         FROM "Assignment"
        WHERE "experimentId" = $1
        GROUP BY "variantId", day`,
      experimentId,
    ),
    prisma.$queryRawUnsafe<{ variantId: string; day: string; conv: number; rev: number }[]>(
      `SELECT "variantId",
              to_char(date_trunc('day', "occurredAt"), 'YYYY-MM-DD') as day,
              COUNT(DISTINCT "visitorId")::int as conv,
              COALESCE(SUM("grossRevenueCents" - "refundsCents"), 0)::float as rev
         FROM "OrderAttribution"
        WHERE "experimentId" = $1
        GROUP BY "variantId", day`,
      experimentId,
    ),
  ]);

  const daySet = new Set<string>();
  visitorRows.forEach((r) => daySet.add(r.day));
  convRows.forEach((r) => daySet.add(r.day));
  const days = Array.from(daySet).sort();
  const dayIndex = new Map(days.map((d, i) => [d, i]));

  const byVariant: DailyTimeseriesPayload["byVariant"] = {};
  for (const v of experiment.variants) {
    byVariant[v.key] = days.map((day) => ({ day, visitors: 0, conversions: 0, revenueCents: 0 }));
  }
  for (const r of visitorRows) {
    const key = idToKey.get(r.variantId);
    const i = dayIndex.get(r.day);
    if (key && byVariant[key] && i != null) byVariant[key][i].visitors = r.n;
  }
  for (const r of convRows) {
    const key = idToKey.get(r.variantId);
    const i = dayIndex.get(r.day);
    if (key && byVariant[key] && i != null) {
      byVariant[key][i].conversions = r.conv;
      byVariant[key][i].revenueCents = Math.round(r.rev);
    }
  }
  return { days, byVariant };
}

/** Compare a metric between current and previous period. */
export function computeDelta(current: number, previous: number) {
  if (previous === 0 && current === 0) return { direction: "flat" as const, pct: 0 };
  if (previous === 0) return { direction: "up" as const, pct: 1 };
  const pct = (current - previous) / previous;
  if (Math.abs(pct) < 0.005) return { direction: "flat" as const, pct: 0 };
  return { direction: pct > 0 ? ("up" as const) : ("down" as const), pct: Math.abs(pct) };
}

/**
 * Returns a lightweight summary for each running experiment:
 * visitors so far, days running, current leader, lift vs control, and whether
 * results are significant enough to call a winner.
 */
export async function computeRunningExperimentsSummary(shopDomain: string) {
  const running = await prisma.experiment.findMany({
    where: { shopDomain, status: "running" },
    orderBy: { startedAt: "desc" },
    include: { variants: true },
    take: 8,
  });

  const summaries = await Promise.all(
    running.map(async (exp) => {
      const results = await computeExperimentResults(exp.id);
      const control = results.totals.find((t) => {
        const v = exp.variants.find((x) => x.key === t.variantKey);
        return v?.isControl;
      }) ?? results.totals[0];

      const leader = results.totals
        .filter((t) => t.variantKey !== control?.variantKey)
        .map((t) => ({
          variantKey: t.variantKey,
          rpvCents: t.rpvCents,
          conversionRate: t.visitors > 0 ? t.conversions / t.visitors : 0,
          liftVsControl:
            control && control.rpvCents > 0
              ? (t.rpvCents - control.rpvCents) / control.rpvCents
              : null,
          visitors: t.visitors,
        }))
        .sort((a, b) => (b.liftVsControl ?? -Infinity) - (a.liftVsControl ?? -Infinity))[0];

      const totalVisitors = results.totals.reduce((sum, t) => sum + t.visitors, 0);
      const startedAt = exp.startedAt ?? exp.createdAt;
      const daysRunning = Math.max(
        1,
        Math.floor((Date.now() - startedAt.getTime()) / 86400000),
      );

      return {
        id: exp.id,
        name: exp.name,
        type: exp.type,
        status: exp.status,
        startedAt: startedAt.toISOString(),
        daysRunning,
        totalVisitors,
        controlKey: control?.variantKey ?? null,
        leaderKey: leader?.variantKey ?? null,
        liftVsControl: leader?.liftVsControl ?? null,
        isSignificant: results.winningEvidenceStrong && results.winningVariantKey === leader?.variantKey,
      };
    }),
  );
  return summaries;
}

/** Sum of extra revenue attributable to leading variants vs their controls. */
export async function computeImpactRevenueCents(shopDomain: string, sinceDays: number) {
  const since = new Date(Date.now() - sinceDays * 86400000);
  const experiments = await prisma.experiment.findMany({
    where: {
      shopDomain,
      OR: [{ status: "running" }, { status: "completed" }],
      startedAt: { not: null },
    },
    include: { variants: true },
  });

  // Parallelize queries across all experiments instead of looping sequentially.
  const perExperiment = await Promise.all(
    experiments.map(async (exp) => {
      const [perVariant, visitorsByVariant] = await Promise.all([
        prisma.orderAttribution.groupBy({
          by: ["variantId"],
          where: { experimentId: exp.id, occurredAt: { gte: since } },
          _sum: { grossRevenueCents: true, refundsCents: true },
        }),
        prisma.assignment.groupBy({
          by: ["variantId"],
          where: { experimentId: exp.id, firstSeenAt: { gte: since } },
          _count: { _all: true },
        }),
      ]);

      const control = exp.variants.find((v) => v.isControl) ?? exp.variants[0];
      if (!control) return 0;
      const ctlVisitors = visitorsByVariant.find((r) => r.variantId === control.id)?._count._all ?? 0;
      const ctlRev =
        (perVariant.find((r) => r.variantId === control.id)?._sum.grossRevenueCents ?? 0) -
        (perVariant.find((r) => r.variantId === control.id)?._sum.refundsCents ?? 0);
      const ctlRpv = ctlVisitors > 0 ? ctlRev / ctlVisitors : 0;

      let expImpact = 0;
      for (const v of exp.variants) {
        if (v.id === control.id) continue;
        const vVisitors = visitorsByVariant.find((r) => r.variantId === v.id)?._count._all ?? 0;
        const vRev =
          (perVariant.find((r) => r.variantId === v.id)?._sum.grossRevenueCents ?? 0) -
          (perVariant.find((r) => r.variantId === v.id)?._sum.refundsCents ?? 0);
        const incremental = vRev - ctlRpv * vVisitors;
        if (incremental > 0) expImpact += incremental;
      }
      return expImpact;
    }),
  );
  return Math.round(perExperiment.reduce((a, b) => a + b, 0));
}

/** Aggregates over all experiments for the dashboard overview. */
export async function computeShopOverview(shopDomain: string, sinceDays: number) {
  const since = new Date(Date.now() - sinceDays * 86400000);

  const [converters, orders, experiments, assignments] = await Promise.all([
    // Distinct converting visitors in the window, from the authoritative
    // (deduped) OrderAttribution rows — consistent with per-experiment results
    // and immune to duplicate-webhook / repeat-buyer inflation.
    prisma.orderAttribution.findMany({
      where: { shopDomain, occurredAt: { gte: since } },
      select: { visitorId: true },
      distinct: ["visitorId"],
    }),
    prisma.orderAttribution.aggregate({
      where: { shopDomain, occurredAt: { gte: since } },
      _sum: { grossRevenueCents: true, refundsCents: true, discountsCents: true },
      _count: { _all: true },
    }),
    prisma.experiment.findMany({
      where: { shopDomain },
      select: { id: true, status: true },
    }),
    prisma.assignment.count({
      where: { shopDomain, firstSeenAt: { gte: since } },
    }),
  ]);

  const purchases = converters.filter((c) => c.visitorId != null).length;
  const totalVisitors = assignments || 1;
  const totalOrders = orders._count?._all ?? 0;
  const grossRevenueCents = orders._sum.grossRevenueCents ?? 0;
  const refundsCents = orders._sum.refundsCents ?? 0;
  const netRevenueCents = Math.max(0, grossRevenueCents - refundsCents);
  return {
    windowDays: sinceDays,
    visitors: assignments,
    orders: totalOrders,
    conversionRate: totalVisitors > 0 ? purchases / totalVisitors : 0,
    revenueCents: netRevenueCents,
    aovCents: totalOrders > 0 ? Math.round(netRevenueCents / totalOrders) : 0,
    rpvCents: totalVisitors > 0 ? Math.round(netRevenueCents / totalVisitors) : 0,
    activeExperiments: experiments.filter((e) => e.status === "running").length,
    completedExperiments: experiments.filter((e) => e.status === "completed").length,
  };
}
