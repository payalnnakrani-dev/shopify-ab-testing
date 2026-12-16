// Sample-size & statistical-readiness UI for ConvertLab.
//
// Two exported pieces that share one calculation core:
//   • <SampleSizeCalculator> — a pre-launch planner on the New Experiment form.
//     The merchant enters a baseline conversion rate and the smallest lift they
//     care about; it answers "how many visitors / how many days?".
//   • <TestReadiness> — a live card on the experiment detail page. It reads the
//     real numbers collected so far and tells the merchant whether they have
//     enough data yet, with an explicit warning against stopping too early.
//
// Both lean on requiredSampleSize() from lib/stats.ts, which was already in the
// codebase but previously unused by any screen.

import { useMemo, useState } from "react";
import {
  Badge,
  BlockStack,
  Box,
  Card,
  InlineStack,
  Select,
  Text,
  TextField,
} from "@shopify/polaris";
import { requiredSampleSize } from "../lib/stats";

/** Parse a user-typed number, tolerating blanks and stray symbols. */
function num(v: string): number {
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function fmtInt(n: number): string {
  if (!Number.isFinite(n)) return "—";
  return Math.round(n).toLocaleString();
}

/**
 * Required visitors PER VARIANT for a binary (conversion) metric, plus the
 * total across all variants and an estimated run time at a given daily traffic.
 */
export function planSample(opts: {
  baselineRate: number; // 0–1
  mde: number; // relative, 0–1 (e.g. 0.1 = detect a 10% lift)
  variants: number; // total arms, incl. control (>= 2)
  dailyVisitors: number; // visitors/day entering the test (all arms)
}) {
  const { baselineRate, mde, variants, dailyVisitors } = opts;
  const perVariant = requiredSampleSize(baselineRate, mde);
  const valid = Number.isFinite(perVariant);
  const arms = Math.max(2, Math.round(variants) || 2);
  const total = valid ? perVariant * arms : Infinity;
  // dailyVisitors is split across arms, so the gating arm fills at
  // dailyVisitors / arms per day — the test is done when every arm is full.
  const perArmDaily = dailyVisitors > 0 ? dailyVisitors / arms : 0;
  const days =
    valid && perArmDaily > 0 ? Math.ceil(perVariant / perArmDaily) : null;
  return { perVariant, total, arms, days, valid };
}

// ── Shared presentational bits ──────────────────────────────────────────────

function ProgressBar({ pct, tone }: { pct: number; tone: "wait" | "ready" | "win" }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const color = tone === "win" ? "#8b5cf6" : tone === "ready" ? "#059669" : "#5b9bf8";
  return (
    <div
      style={{
        height: 10,
        borderRadius: 999,
        background: "var(--p-color-bg-fill-tertiary)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          width: `${clamped}%`,
          height: "100%",
          background: color,
          borderRadius: 999,
          transition: "width .4s ease",
        }}
      />
    </div>
  );
}

function StatLine({ label, value }: { label: string; value: string }) {
  return (
    <InlineStack align="space-between" blockAlign="center">
      <Text as="span" variant="bodySm" tone="subdued">
        {label}
      </Text>
      <Text as="span" variant="bodySm" fontWeight="semibold">
        {value}
      </Text>
    </InlineStack>
  );
}

// ── Pre-launch planner ───────────────────────────────────────────────────────

const MDE_OPTIONS = [
  { label: "5% (small — needs lots of traffic)", value: "5" },
  { label: "10% (typical)", value: "10" },
  { label: "15%", value: "15" },
  { label: "20% (large — fastest)", value: "20" },
  { label: "25%", value: "25" },
];

export function SampleSizeCalculator({
  defaultDailyVisitors,
  variants = 2,
}: {
  /** Store's recent visitors/day, used to prefill the estimate. */
  defaultDailyVisitors?: number;
  /** Number of test groups currently configured (incl. control). */
  variants?: number;
}) {
  const [baseline, setBaseline] = useState("2.5");
  const [mde, setMde] = useState("10");
  const [daily, setDaily] = useState(
    defaultDailyVisitors && defaultDailyVisitors > 0
      ? String(Math.round(defaultDailyVisitors))
      : "",
  );

  const plan = useMemo(
    () =>
      planSample({
        baselineRate: num(baseline) / 100,
        mde: num(mde) / 100,
        variants,
        dailyVisitors: num(daily),
      }),
    [baseline, mde, variants, daily],
  );

  const baselineOk = num(baseline) > 0 && num(baseline) < 100;

  return (
    <Card>
      <BlockStack gap="300">
        <BlockStack gap="050">
          <InlineStack gap="200" blockAlign="center">
            <Text as="h2" variant="headingMd">
              How long will this test take?
            </Text>
            <Badge tone="info">Planner</Badge>
          </InlineStack>
          <Text as="p" variant="bodySm" tone="subdued">
            Estimate the traffic and time you need before results are trustworthy.
            Running too short a test is the most common way to ship a change that
            doesn&apos;t actually help.
          </Text>
        </BlockStack>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
            gap: 16,
            alignItems: "end",
          }}
        >
          <TextField
            label="Current conversion rate"
            value={baseline}
            onChange={setBaseline}
            type="number"
            suffix="%"
            autoComplete="off"
            helpText="Your typical rate for this page"
          />
          <Select
            label="Smallest lift worth detecting"
            options={MDE_OPTIONS}
            value={mde}
            onChange={setMde}
          />
          <TextField
            label="Visitors per day (estimate)"
            value={daily}
            onChange={setDaily}
            type="number"
            autoComplete="off"
            helpText={
              defaultDailyVisitors && defaultDailyVisitors > 0
                ? "Prefilled from your recent traffic"
                : "Across all test groups"
            }
          />
        </div>

        {!baselineOk ? (
          <Box
            background="bg-surface-caution"
            borderRadius="200"
            padding="300"
          >
            <Text as="p" variant="bodySm">
              Enter a conversion rate between 0% and 100% to calculate the
              required sample size.
            </Text>
          </Box>
        ) : !plan.valid ? (
          <Box background="bg-surface-caution" borderRadius="200" padding="300">
            <Text as="p" variant="bodySm">
              That lift would push the expected rate outside 0–100%. Try a
              smaller effect size or a different baseline.
            </Text>
          </Box>
        ) : (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
              gap: 12,
            }}
          >
            <ResultTile
              label="Visitors / variant"
              value={fmtInt(plan.perVariant)}
              accent="#2563eb"
            />
            <ResultTile
              label={`Total (${plan.arms} groups)`}
              value={fmtInt(plan.total)}
            />
            <ResultTile
              label="Estimated duration"
              value={
                plan.days == null
                  ? "Add daily visitors"
                  : plan.days === 1
                    ? "~1 day"
                    : `~${plan.days.toLocaleString()} days`
              }
              accent={plan.days != null ? "#059669" : undefined}
            />
          </div>
        )}

        <Text as="p" variant="bodySm" tone="subdued">
          Based on a two-sided test at 95% confidence and 80% power. Lower
          traffic or a smaller target lift both mean a longer test.
        </Text>
      </BlockStack>
    </Card>
  );
}

function ResultTile({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent?: string;
}) {
  return (
    <div
      style={{
        border: "1px solid var(--p-color-border)",
        borderRadius: 10,
        padding: "12px 14px",
        background: "var(--p-color-bg-surface)",
      }}
    >
      <div
        style={{
          fontSize: 11,
          color: "var(--p-color-text-subdued)",
          textTransform: "uppercase",
          letterSpacing: 0.4,
          fontWeight: 600,
        }}
      >
        {label}
      </div>
      <div
        style={{
          fontSize: 22,
          fontWeight: 700,
          marginTop: 4,
          color: accent ?? "var(--p-color-text)",
        }}
      >
        {value}
      </div>
    </div>
  );
}

// ── Live readiness (experiment detail) ───────────────────────────────────────

export function TestReadiness({
  status,
  startedAt,
  controlRate,
  variants,
  significantWinnerKey,
}: {
  status: string;
  startedAt: string | null;
  /** Control conversion rate, 0–1, used as the baseline. */
  controlRate: number;
  /** Visitors collected per variant so far. */
  variants: Array<{ key: string; name: string; visitors: number; isControl: boolean }>;
  /** Set when the stats engine has called a strong winner. */
  significantWinnerKey: string | null;
}) {
  // Let the merchant tune how large a lift they're trying to catch; a smaller
  // target needs a bigger sample, so this changes the required count live.
  const [mde, setMde] = useState("10");

  const totalVisitors = variants.reduce((s, v) => s + v.visitors, 0);
  const daysRunning = startedAt
    ? Math.max(
        1,
        Math.floor((Date.now() - new Date(startedAt).getTime()) / 86400000),
      )
    : 0;

  const perVariant = requiredSampleSize(controlRate, num(mde) / 100);
  const requiredValid = Number.isFinite(perVariant) && controlRate > 0;

  // The slowest-filling arm gates significance — the test is only "ready" when
  // every arm has enough visitors.
  const gating = variants.reduce(
    (min, v) => (v.visitors < min.visitors ? v : min),
    variants[0] ?? { key: "", name: "", visitors: 0, isControl: false },
  );
  const progress = requiredValid ? Math.min(1, gating.visitors / perVariant) : 0;

  // Estimate days remaining from the gating arm's observed fill rate.
  const gatingDailyRate =
    daysRunning > 0 ? gating.visitors / daysRunning : 0;
  const remaining = requiredValid ? Math.max(0, perVariant - gating.visitors) : 0;
  const daysLeft =
    requiredValid && gatingDailyRate > 0
      ? Math.ceil(remaining / gatingDailyRate)
      : null;

  const hasWinner = Boolean(significantWinnerKey);
  const enough = requiredValid && progress >= 1;

  let tone: "wait" | "ready" | "win" = "wait";
  let heading = "Keep the test running";
  let message =
    "You haven't collected enough data yet. Ending now risks calling a winner that's really just noise.";
  if (hasWinner) {
    tone = "win";
    heading = "Significant winner found";
    message =
      "The results are statistically strong. You can confidently roll out the winning variant.";
  } else if (enough) {
    tone = "ready";
    heading = "Enough data collected";
    message =
      "You've reached the target sample size. If no clear winner has emerged, the change likely has little effect.";
  }

  const winnerName = significantWinnerKey
    ? variants.find((v) => v.key === significantWinnerKey)?.name ?? null
    : null;

  return (
    <Card>
      <BlockStack gap="400">
        <InlineStack align="space-between" blockAlign="center">
          <Text as="h2" variant="headingMd">
            Statistical readiness
          </Text>
          <Badge tone={tone === "win" ? "success" : tone === "ready" ? "success" : "attention"}>
            {hasWinner ? "Winner" : enough ? "Ready" : "Collecting"}
          </Badge>
        </InlineStack>

        <Box
          background={
            tone === "wait" ? "bg-surface-caution" : "bg-surface-success"
          }
          borderRadius="200"
          padding="300"
        >
          <BlockStack gap="100">
            <Text as="p" variant="bodyMd" fontWeight="semibold">
              {tone === "win" ? "🏆 " : tone === "ready" ? "✅ " : "⏳ "}
              {heading}
              {winnerName ? ` — ${winnerName}` : ""}
            </Text>
            <Text as="p" variant="bodySm">
              {message}
            </Text>
          </BlockStack>
        </Box>

        {controlRate <= 0 ? (
          <Text as="p" variant="bodySm" tone="subdued">
            Waiting for the first conversions before a sample-size target can be
            computed. Visitors so far: {totalVisitors.toLocaleString()}.
          </Text>
        ) : !requiredValid ? (
          <Text as="p" variant="bodySm" tone="subdued">
            Can&apos;t compute a target for this baseline and lift — try a
            different target lift below.
          </Text>
        ) : (
          <BlockStack gap="300">
            <div>
              <InlineStack align="space-between" blockAlign="center">
                <Text as="span" variant="bodySm" fontWeight="semibold">
                  Sample progress
                </Text>
                <Text as="span" variant="bodySm" tone="subdued">
                  {Math.round(progress * 100)}% of target
                </Text>
              </InlineStack>
              <div style={{ marginTop: 6 }}>
                <ProgressBar pct={progress * 100} tone={tone} />
              </div>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: "10px 24px",
              }}
            >
              <StatLine
                label="Needed per variant"
                value={fmtInt(perVariant)}
              />
              <StatLine
                label="Collected (slowest arm)"
                value={`${fmtInt(gating.visitors)}${
                  gating.name ? ` · ${gating.name}` : ""
                }`}
              />
              <StatLine
                label="Est. time remaining"
                value={
                  enough
                    ? "Target reached"
                    : daysLeft == null
                      ? "—"
                      : daysLeft <= 0
                        ? "Almost there"
                        : daysLeft === 1
                          ? "~1 day"
                          : `~${daysLeft.toLocaleString()} days`
                }
              />
              <StatLine
                label="Running for"
                value={
                  daysRunning === 0
                    ? "Not started"
                    : daysRunning === 1
                      ? "1 day"
                      : `${daysRunning} days`
                }
              />
            </div>

            <InlineStack gap="300" blockAlign="end">
              <div style={{ maxWidth: 240 }}>
                <Select
                  label="Target lift to detect"
                  options={MDE_OPTIONS}
                  value={mde}
                  onChange={setMde}
                />
              </div>
              <Text as="p" variant="bodySm" tone="subdued">
                Smaller target lift → larger sample needed.
              </Text>
            </InlineStack>
          </BlockStack>
        )}
      </BlockStack>
    </Card>
  );
}
