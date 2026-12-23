import { redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { Form, useFetcher, useLoaderData, useSubmit } from "@remix-run/react";
import {
  Badge,
  BlockStack,
  Box,
  Button,
  Card,
  InlineStack,
  Page,
  Select,
  Text,
  TextField,
} from "@shopify/polaris";
import { ClipboardIcon, ExternalIcon } from "@shopify/polaris-icons";
import { useEffect, useMemo, useState } from "react";
import { authenticate, ensureScopes } from "../shopify.server";
import prisma from "../db.server";
import { computeExperimentResults, computeDailyTimeseries } from "../lib/experiment.server";
import { cached, invalidate } from "../lib/server-cache";
import { TestReadiness } from "../components/SampleSizePlanner";
import { TrafficAllocationManager } from "../components/TrafficAllocationManager";
import type { Group } from "../components/TestGroupsBar";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, session, scopes } = await authenticate.admin(request);
  // See ensureScopes in shopify.server.ts — redirects the merchant through
  // Shopify's grant flow if their stored token predates read_themes.
  try {
    await ensureScopes(request, session, scopes, ["read_themes"]);
  } catch (err) {
    if (err instanceof Response) throw err;
    console.warn("[app.experiments.$id] ensureScopes failed", {
      shop: session.shop,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const id = params.id!;
  const experiment = await prisma.experiment.findFirst({
    where: { id, shopDomain: session.shop },
    include: { variants: { orderBy: { isControl: "desc" } } },
  });
  if (!experiment) throw new Response("not found", { status: 404 });

  // Themes list rarely changes — cache the GraphQL round-trip per shop so
  // every open of an experiment detail doesn't repay that latency.
  const [results, timeseries, shop, themes] = await Promise.all([
    computeExperimentResults(id),
    computeDailyTimeseries(id),
    prisma.shop.findUnique({ where: { domain: session.shop } }),
    cached<Array<{ id: string; name: string; role: string }>>(
      `themes:${session.shop}`,
      5 * 60_000,
      async () => {
        const res = await admin.graphql(`#graphql
          query Themes {
            themes(first: 50) {
              nodes { id name role }
            }
          }`);
        const j = (await res.json()) as {
          data?: { themes?: { nodes: Array<{ id: string; name: string; role: string }> } };
        };
        return j.data?.themes?.nodes ?? [];
      },
    ),
  ]);

  return {
    experiment,
    results,
    timeseries,
    currency: shop?.currency ?? "USD",
    shopDomain: session.shop,
    themes,
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const id = params.id!;
  const form = await request.formData();
  const intent = String(form.get("intent") || "");
  const experiment = await prisma.experiment.findFirst({
    where: { id, shopDomain: session.shop },
  });
  if (!experiment) throw new Response("not found", { status: 404 });

  switch (intent) {
    case "start":
      await prisma.experiment.update({
        where: { id },
        data: { status: "running", startedAt: new Date() },
      });
      break;
    case "pause":
      await prisma.experiment.update({ where: { id }, data: { status: "paused" } });
      break;
    case "resume":
      await prisma.experiment.update({ where: { id }, data: { status: "running" } });
      break;
    case "stop":
      await prisma.experiment.update({
        where: { id },
        data: { status: "completed", stoppedAt: new Date() },
      });
      break;
    case "archive":
      await prisma.experiment.update({ where: { id }, data: { status: "archived" } });
      break;
    case "update-groups": {
      let groups: Array<{ id: string; key: string; name: string; isControl: boolean; weight: number }> = [];
      try {
        groups = JSON.parse(String(form.get("groups") || "[]"));
      } catch {
        groups = [];
      }
      const existing = await prisma.variant.findMany({ where: { experimentId: id } });
      const existingByKey = new Map(existing.map((v) => [v.key, v]));
      const keepKeys = new Set(groups.map((g) => g.key));

      // Delete variants that were removed
      for (const v of existing) {
        if (!keepKeys.has(v.key)) {
          await prisma.variant.delete({ where: { id: v.id } });
        }
      }
      // Upsert each group
      for (const g of groups) {
        const match = existingByKey.get(g.key);
        if (match) {
          await prisma.variant.update({
            where: { id: match.id },
            data: { name: g.name, weight: g.weight, isControl: g.isControl },
          });
        } else {
          await prisma.variant.create({
            data: {
              experimentId: id,
              key: g.key,
              name: g.name,
              isControl: g.isControl,
              weight: g.weight,
            },
          });
        }
      }
      break;
    }
    case "update-traffic": {
      // Persist variant split weights + the campaign inclusion %.
      let groups: Array<{ key: string; weight: number }> = [];
      try {
        groups = JSON.parse(String(form.get("groups") || "[]"));
      } catch {
        groups = [];
      }
      let trafficAllocation = parseInt(String(form.get("trafficAllocation") || "100"), 10);
      if (!Number.isFinite(trafficAllocation)) trafficAllocation = 100;
      trafficAllocation = Math.max(1, Math.min(100, trafficAllocation));

      const existing = await prisma.variant.findMany({ where: { experimentId: id } });
      const byKey = new Map(existing.map((v) => [v.key, v]));
      for (const g of groups) {
        const match = byKey.get(g.key);
        if (match) {
          const w = Math.max(0, Math.min(100, Math.round(Number(g.weight) || 0)));
          await prisma.variant.update({ where: { id: match.id }, data: { weight: w } });
        }
      }
      await prisma.experiment.update({
        where: { id },
        data: { trafficAllocation },
      });
      break;
    }
    case "update-modifications": {
      let mods: any = {};
      try {
        mods = JSON.parse(String(form.get("modifications") || "{}"));
      } catch {
        mods = {};
      }
      // Store all modifications under the Control variant's payload
      const control = await prisma.variant.findFirst({
        where: { experimentId: id, isControl: true },
      });
      if (control) {
        await prisma.variant.update({
          where: { id: control.id },
          data: {
            payload: {
              ...((control.payload as any) ?? {}),
              redirects: mods.redirects ?? [],
              contentEdits: mods.contentEdits ?? [],
              cssByVariant: mods.cssByVariant ?? {},
              jsByVariant: mods.jsByVariant ?? {},
              themeChange: mods.themeChange ?? {},
            } as any,
          },
        });
      }
      break;
    }
    case "duplicate": {
      const src = await prisma.experiment.findUnique({
        where: { id },
        include: { variants: true },
      });
      if (!src) break;
      const copy = await prisma.experiment.create({
        data: {
          shopDomain: src.shopDomain,
          name: `${src.name} (copy)`,
          description: src.description,
          type: src.type,
          status: "draft",
          primaryKpi: src.primaryKpi,
          secondaryKpis: src.secondaryKpis as any,
          trafficAllocation: src.trafficAllocation,
          targeting: src.targeting as any,
          variants: {
            create: src.variants.map((v) => ({
              key: v.key,
              name: v.name,
              isControl: v.isControl,
              weight: v.weight,
              payload: v.payload as any,
            })),
          },
        },
      });
      invalidate(`dash:${session.shop}:`);
      return redirect(`/app/experiments/${copy.id}`);
    }
  }
  invalidate(`dash:${session.shop}:`);
  return null;
};

function money(cents: number, currency: string, maxDigits = 0) {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      maximumFractionDigits: maxDigits,
    }).format(cents / 100);
  } catch {
    return `${currency} ${(cents / 100).toFixed(maxDigits)}`;
  }
}

function fmtDate(d: Date | string | null) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

const STATUS_META: Record<string, { label: string; dot: string; bg: string; fg: string }> = {
  draft: { label: "Draft", dot: "#f59e0b", bg: "#fef3c7", fg: "#92400e" },
  scheduled: { label: "Scheduled", dot: "#60a5fa", bg: "#dbeafe", fg: "#1e40af" },
  running: { label: "Running", dot: "#10b981", bg: "#d1fae5", fg: "#065f46" },
  paused: { label: "Paused", dot: "#9ca3af", bg: "#e5e7eb", fg: "#374151" },
  completed: { label: "Completed", dot: "#8b5cf6", bg: "#ede9fe", fg: "#5b21b6" },
  archived: { label: "Archived", dot: "#6b7280", bg: "#e5e7eb", fg: "#374151" },
};


const VARIANT_COLORS = ["#2563eb", "#059669", "#d97706", "#7c3aed", "#dc2626"];

const PRIMARY_KPI_LABELS: Record<string, string> = {
  conversion_rate: "Conversion rate",
  revenue_per_visitor: "Revenue per visitor",
  average_order_value: "Average order value",
  add_to_cart_rate: "Add-to-cart rate",
  profit_per_visitor: "Profit per visitor",
};

const CARD_LABELS: Record<string, string> = {
  visual_editor: "Visual Editor",
  theme_change: "Theme Test",
  template_changes: "Template Test",
  split_url: "URL Redirect Test",
  styles_js: "Custom Code Test",
  price_test: "Price Test",
  shipping_rates: "Shipping Test",
};

function StatusPill({ status }: { status: string }) {
  const meta = STATUS_META[status] ?? STATUS_META.draft;
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        background: meta.bg,
        color: meta.fg,
        padding: "3px 10px",
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 500,
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: "50%", background: meta.dot }} />
      {meta.label.toLowerCase()}
    </span>
  );
}

// ---- Experiment Dashboard (headline results) ------------------------------

const BAR_BLUE = "#5b9bf8";
const CHART_HEIGHT = 240;

/** Round a positive fraction up to a clean axis maximum (1, 2, 2.5, 5, 10 · 10^n). */
function niceCeil(x: number) {
  if (x <= 0) return 0.1;
  const pow = Math.pow(10, Math.floor(Math.log10(x)));
  const n = x / pow;
  const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return nice * pow;
}

/** Format a 0–1 fraction as a percentage, dropping a trailing ".0". */
function pctLabel(x: number) {
  const v = x * 100;
  const s = Math.abs(v - Math.round(v)) < 1e-9 ? String(Math.round(v)) : v.toFixed(1);
  return `${s}%`;
}

function DashStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div style={{ fontSize: 13, color: "var(--p-color-text-subdued)" }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700, marginTop: 2 }}>{value}</div>
    </div>
  );
}

function ExperimentDashboard({
  status,
  subtitle,
  totalVisitors,
  totalConversions,
  variants,
}: {
  status: string;
  subtitle: string;
  totalVisitors: number;
  totalConversions: number;
  variants: Array<{ key: string; name: string; isControl: boolean; rate: number }>;
}) {
  const maxRate = Math.max(0, ...variants.map((v) => v.rate));
  const niceMax = maxRate > 0 ? niceCeil(maxRate * 1.05) : 0.1;
  const ticks = [1, 0.75, 0.5, 0.25, 0];

  return (
    <Card>
      <BlockStack gap="400">
        <InlineStack align="space-between" blockAlign="start">
          <BlockStack gap="050">
            <Text as="h2" variant="headingMd">
              Experiment Dashboard
            </Text>
            {subtitle ? (
              <Text as="p" variant="bodySm" tone="subdued">
                {subtitle}
              </Text>
            ) : null}
          </BlockStack>
          <StatusPill status={status} />
        </InlineStack>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "20px 24px" }}>
          <DashStat label="Total visitors" value={totalVisitors.toLocaleString()} />
          <DashStat label="Total conversions" value={totalConversions.toLocaleString()} />
          {variants.map((v) => (
            <DashStat key={v.key} label={`${v.name} conversion`} value={pctLabel(v.rate)} />
          ))}
        </div>

        <BlockStack gap="300">
          <Text as="h3" variant="headingSm">
            Conversion rate comparison
          </Text>
          {totalVisitors === 0 ? (
            <Text as="p" variant="bodySm" tone="subdued">
              No visitors recorded yet — the chart fills in as shoppers enter the test.
            </Text>
          ) : null}
          <div>
            <div style={{ display: "flex", gap: 12 }}>
              {/* y-axis labels */}
              <div style={{ width: 42, position: "relative", height: CHART_HEIGHT }}>
                {ticks.map((f) => (
                  <div
                    key={f}
                    style={{
                      position: "absolute",
                      top: `${(1 - f) * 100}%`,
                      right: 0,
                      transform: "translateY(-50%)",
                      fontSize: 11,
                      color: "var(--p-color-text-subdued)",
                    }}
                  >
                    {pctLabel(niceMax * f)}
                  </div>
                ))}
              </div>
              {/* plot area */}
              <div style={{ flex: 1, position: "relative", height: CHART_HEIGHT }}>
                {ticks.map((f) => (
                  <div
                    key={f}
                    style={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      top: `${(1 - f) * 100}%`,
                      borderTop: "1px dashed var(--p-color-border)",
                    }}
                  />
                ))}
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    alignItems: "flex-end",
                    justifyContent: "space-around",
                    gap: 24,
                    padding: "0 12px",
                  }}
                >
                  {variants.map((v) => {
                    const hasRate = v.rate > 0;
                    return (
                      <div
                        key={v.key}
                        style={{
                          flex: 1,
                          maxWidth: 140,
                          height: "100%",
                          display: "flex",
                          flexDirection: "column",
                          alignItems: "center",
                          justifyContent: "flex-end",
                        }}
                      >
                        <div
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            color: hasRate ? "var(--p-color-text)" : "var(--p-color-text-subdued)",
                            marginBottom: 4,
                          }}
                        >
                          {pctLabel(v.rate)}
                        </div>
                        <div
                          title={`${v.name}: ${pctLabel(v.rate)}`}
                          style={{
                            width: "72%",
                            maxWidth: 120,
                            height: hasRate ? `${Math.max((v.rate / niceMax) * 100, 1)}%` : "3px",
                            minHeight: hasRate ? 4 : 3,
                            background: hasRate ? BAR_BLUE : "var(--p-color-border)",
                            borderRadius: hasRate ? "8px 8px 0 0" : "2px",
                            transition: "height .35s ease",
                          }}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
            {/* x-axis labels */}
            <div style={{ display: "flex", gap: 12, marginTop: 8 }}>
              <div style={{ width: 42 }} />
              <div
                style={{
                  flex: 1,
                  display: "flex",
                  justifyContent: "space-around",
                  gap: 24,
                  padding: "0 12px",
                }}
              >
                {variants.map((v) => (
                  <div
                    key={v.key}
                    style={{
                      flex: 1,
                      maxWidth: 140,
                      textAlign: "center",
                      fontSize: 13,
                      fontWeight: 500,
                    }}
                  >
                    {v.name}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </BlockStack>
      </BlockStack>
    </Card>
  );
}

// ───────────────────────── PDP-style Summary dashboard ─────────────────────
// A richer results view modeled on the reference PDP test layout: a meta strip,
// a dark "Key Metrics" banner, per-metric cards with confidence + mini bar
// charts, a breakdown table with lift badges, and a Performance-Over-Time line
// chart. All values derive from the existing `results` + `timeseries` data.

type TsRow = { day: string; visitors: number; conversions: number; revenueCents: number };
type Timeseries = { days: string[]; byVariant: Record<string, TsRow[]> };

function audienceAll(arr: string[] | undefined, allLabel: string) {
  if (!arr || arr.length === 0 || arr.includes("all")) return allLabel;
  if (arr.length === 1) return arr[0];
  return `${arr.length} selected`;
}

function LiftBadge({ value }: { value: number | null | undefined }) {
  if (value == null || !Number.isFinite(value) || value === 0) return null;
  const up = value > 0;
  return (
    <span
      style={{
        fontSize: 11,
        fontWeight: 700,
        padding: "1px 6px",
        borderRadius: 6,
        background: up ? "#d1fae5" : "#fee2e2",
        color: up ? "#065f46" : "#991b1b",
        whiteSpace: "nowrap",
      }}
    >
      {up ? "+" : ""}
      {(value * 100).toFixed(0)}%
    </span>
  );
}

function MetricCard({
  title,
  controlLabel,
  challengerLabel,
  controlValue,
  challengerValue,
  format,
  lift,
  confidencePct,
  hasData,
}: {
  title: string;
  controlLabel: string;
  challengerLabel: string;
  controlValue: number;
  challengerValue: number;
  format: (n: number) => string;
  lift: number | null;
  confidencePct: number | null;
  hasData: boolean;
}) {
  const maxVal = Math.max(controlValue, challengerValue, 0);
  const niceMax = maxVal > 0 ? niceCeil(maxVal * 1.15) : 1;
  const down = (lift ?? 0) < 0;
  const Bar = ({ value, color, label }: { value: number; color: string; label: string }) => (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
      <div style={{ fontSize: 12, fontWeight: 600 }}>{format(value)}</div>
      <div
        style={{
          width: "70%",
          maxWidth: 70,
          height: Math.max((value / niceMax) * 90, value > 0 ? 6 : 2),
          background: value > 0 ? color : "var(--p-color-border)",
          borderRadius: "6px 6px 0 0",
          transition: "height .35s ease",
        }}
      />
      <div style={{ fontSize: 11, color: "var(--p-color-text-subdued)" }}>{label}</div>
    </div>
  );
  return (
    <div
      style={{
        border: "1px solid var(--p-color-border)",
        borderRadius: 12,
        padding: 16,
        background: "var(--p-color-bg-surface)",
        display: "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      <InlineStack align="space-between" blockAlign="start">
        <BlockStack gap="050">
          <InlineStack gap="150" blockAlign="center">
            <span
              style={{
                fontSize: 16,
                fontWeight: 700,
                color: down ? "#dc2626" : "#059669",
              }}
            >
              {hasData && lift != null ? `${down ? "↓" : "↑"} ${lift > 0 ? "+" : ""}${(lift * 100).toFixed(0)}%` : "—"}
            </span>
          </InlineStack>
          <Text as="span" variant="bodyMd" fontWeight="semibold">
            {title}
          </Text>
          <Text as="span" variant="bodySm" tone="subdued">
            {challengerLabel} vs {controlLabel}
          </Text>
        </BlockStack>
        <div style={{ textAlign: "right" }}>
          <div style={{ fontSize: 10, color: "var(--p-color-text-subdued)", marginBottom: 2 }}>
            Confidence Level
          </div>
          {confidencePct == null ? (
            <Text as="span" variant="bodySm" tone="subdued">
              Collecting Data
            </Text>
          ) : (
            <InlineStack gap="150" blockAlign="center">
              <ConfidenceMeter pct={confidencePct} />
              <span style={{ fontSize: 12, fontWeight: 600, color: "#059669" }}>{confidencePct}%</span>
            </InlineStack>
          )}
        </div>
      </InlineStack>
      {hasData ? (
        <div style={{ display: "flex", alignItems: "flex-end", gap: 12, minHeight: 120 }}>
          <Bar value={controlValue} color={BAR_BLUE} label={controlLabel} />
          <Bar value={challengerValue} color="#10b981" label={challengerLabel} />
        </div>
      ) : (
        <div
          style={{
            minHeight: 120,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "var(--p-color-text-subdued)",
            fontSize: 12,
            background: "var(--p-color-bg-surface-secondary)",
            borderRadius: 8,
          }}
        >
          No data yet
        </div>
      )}
    </div>
  );
}

function PerformanceOverTime({
  timeseries,
  controlKey,
  challengerKey,
  controlName,
  challengerName,
  currency,
}: {
  timeseries: Timeseries;
  controlKey: string;
  challengerKey: string;
  controlName: string;
  challengerName: string;
  currency: string;
}) {
  const [metric, setMetric] = useState<"cvr" | "rpv">("cvr");
  const [mode, setMode] = useState<"aggregate" | "daily">("aggregate");
  const days = timeseries.days ?? [];

  function series(rows: TsRow[] | undefined) {
    const out: number[] = [];
    let cV = 0,
      cC = 0,
      cR = 0;
    for (const r of rows ?? []) {
      cV += r.visitors;
      cC += r.conversions;
      cR += r.revenueCents;
      if (mode === "aggregate") {
        out.push(metric === "cvr" ? (cV > 0 ? cC / cV : 0) : cV > 0 ? cR / cV : 0);
      } else {
        out.push(
          metric === "cvr"
            ? r.visitors > 0
              ? r.conversions / r.visitors
              : 0
            : r.visitors > 0
              ? r.revenueCents / r.visitors
              : 0,
        );
      }
    }
    return out;
  }

  const ctl = series(timeseries.byVariant?.[controlKey]);
  const chl = series(timeseries.byVariant?.[challengerKey]);
  const fmt = (v: number) => (metric === "cvr" ? pctLabel(v) : money(v, currency));
  const maxV = Math.max(0, ...ctl, ...chl);
  const niceMax = maxV > 0 ? niceCeil(maxV * 1.1) : metric === "cvr" ? 0.03 : 100;

  const W = 680,
    H = 220,
    padL = 48,
    padB = 28,
    padT = 10,
    padR = 12;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = days.length;
  const x = (i: number) => (n <= 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW);
  const y = (v: number) => padT + plotH - (niceMax > 0 ? (v / niceMax) * plotH : 0);
  const path = (arr: number[]) =>
    arr.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const ticks = [1, 0.75, 0.5, 0.25, 0];

  return (
    <Card>
      <BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center">
          <Text as="h3" variant="headingSm">
            Performance Over Time
          </Text>
          <InlineStack gap="200" blockAlign="center">
            <div style={{ display: "inline-flex", border: "1px solid var(--p-color-border)", borderRadius: 8, overflow: "hidden" }}>
              {(["daily", "aggregate"] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => setMode(m)}
                  style={{
                    padding: "4px 12px",
                    fontSize: 12,
                    fontWeight: 600,
                    border: "none",
                    cursor: "pointer",
                    background: mode === m ? "#1f2937" : "white",
                    color: mode === m ? "white" : "var(--p-color-text)",
                  }}
                >
                  {m === "daily" ? "Daily" : "Aggregate"}
                </button>
              ))}
            </div>
            <div style={{ minWidth: 200 }}>
              <Select
                label=""
                labelHidden
                options={[
                  { label: "Conversion rate over time", value: "cvr" },
                  { label: "Revenue per visitor", value: "rpv" },
                ]}
                value={metric}
                onChange={(v) => setMetric(v as "cvr" | "rpv")}
              />
            </div>
          </InlineStack>
        </InlineStack>

        <InlineStack gap="300" blockAlign="center">
          <InlineStack gap="150" blockAlign="center">
            <span style={{ width: 12, height: 3, background: "#9ca3af", display: "inline-block", borderRadius: 2 }} />
            <Text as="span" variant="bodySm" tone="subdued">
              {controlName}
            </Text>
          </InlineStack>
          <InlineStack gap="150" blockAlign="center">
            <span style={{ width: 12, height: 3, background: "#10b981", display: "inline-block", borderRadius: 2 }} />
            <Text as="span" variant="bodySm" tone="subdued">
              {challengerName}
            </Text>
          </InlineStack>
        </InlineStack>

        {n === 0 ? (
          <div
            style={{
              height: H,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--p-color-text-subdued)",
              fontSize: 13,
            }}
          >
            No visitors recorded yet — the chart fills in as shoppers enter the test.
          </div>
        ) : (
          <svg width="100%" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Performance over time">
            {ticks.map((f) => (
              <g key={f}>
                <line x1={padL} x2={W - padR} y1={y(niceMax * f)} y2={y(niceMax * f)} stroke="var(--p-color-border)" strokeDasharray="3 3" />
                <text x={padL - 6} y={y(niceMax * f) + 3} textAnchor="end" fontSize="10" fill="var(--p-color-text-subdued)">
                  {fmt(niceMax * f)}
                </text>
              </g>
            ))}
            {days.map((d, i) =>
              i === 0 || i === n - 1 || (n > 4 && i === Math.floor((n - 1) / 2)) ? (
                <text key={d} x={x(i)} y={H - 8} textAnchor="middle" fontSize="10" fill="var(--p-color-text-subdued)">
                  {new Date(d + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                </text>
              ) : null,
            )}
            <path d={path(ctl)} fill="none" stroke="#9ca3af" strokeWidth={2} />
            <path d={path(chl)} fill="none" stroke="#10b981" strokeWidth={2} />
          </svg>
        )}
      </BlockStack>
    </Card>
  );
}

function PdpSummaryDashboard({
  experiment,
  results,
  timeseries,
  currency,
  audience,
  rulesTested,
}: {
  experiment: any;
  results: any;
  timeseries: Timeseries;
  currency: string;
  audience: any;
  rulesTested: number;
}) {
  const [bannerMode, setBannerMode] = useState<"revenue" | "profit">("revenue");
  const variants = experiment.variants as Array<{ key: string; name: string; isControl: boolean }>;
  const control = variants.find((v) => v.isControl) ?? variants[0];
  const challenger = variants.find((v) => !v.isControl) ?? variants[1] ?? control;

  const totalsByKey = new Map<string, any>((results.totals ?? []).map((t: any) => [t.variantKey, t]));
  const binByKey = new Map<string, any>((results.binary ?? []).map((b: any) => [b.variantKey, b]));
  const contByKey = new Map<string, any>((results.continuous ?? []).map((c: any) => [c.variantKey, c]));

  const ct = totalsByKey.get(control.key) ?? {};
  const xt = totalsByKey.get(challenger.key) ?? {};
  const ppv = (t: any) => (t.visitors > 0 ? Math.round(((t.profitPerOrderCents ?? 0) * (t.orders ?? 0)) / t.visitors) : 0);
  const rate = (key: string, t: any) => binByKey.get(key)?.rate ?? (t.visitors > 0 ? (t.conversions ?? 0) / t.visitors : 0);
  const liftOf = (test: number, ctl: number) => (ctl > 0 ? (test - ctl) / ctl : test > 0 ? 1 : 0);

  const totalVisitors = (results.totals ?? []).reduce((a: number, t: any) => a + (t.visitors ?? 0), 0);
  const totalOrders = (results.totals ?? []).reduce((a: number, t: any) => a + (t.orders ?? 0), 0);
  const hasVisitors = totalVisitors > 0;
  const hasOrders = totalOrders > 0;

  const cvrLift = liftOf(rate(challenger.key, xt), rate(control.key, ct));
  const rpvLift = liftOf(xt.rpvCents ?? 0, ct.rpvCents ?? 0);
  const ppvLift = liftOf(ppv(xt), ppv(ct));

  const challBin = binByKey.get(challenger.key);
  const challCont = contByKey.get(challenger.key);
  const cvrConf = hasVisitors && challBin?.probabilityBest != null ? Math.round(challBin.probabilityBest * 100) : null;
  const rpvConf = hasOrders && challCont?.pValue != null ? Math.max(0, Math.min(100, Math.round((1 - challCont.pValue) * 100))) : null;

  // Monthly uplift projection: extra per-visitor value × projected monthly visitors.
  const daysRunning = experiment.startedAt
    ? Math.max(1, (Date.now() - new Date(experiment.startedAt).getTime()) / 86400000)
    : 1;
  const projMonthlyVisitors = (totalVisitors / daysRunning) * 30;
  const monthlyRevUplift = Math.round(((xt.rpvCents ?? 0) - (ct.rpvCents ?? 0)) * projMonthlyVisitors);
  const monthlyProfitUplift = Math.round((ppv(xt) - ppv(ct)) * projMonthlyVisitors);

  const metaItems = [
    { label: "Test Started", value: experiment.startedAt ? fmtDate(experiment.startedAt) : "—" },
    { label: "Test Ended", value: experiment.stoppedAt ? fmtDate(experiment.stoppedAt) : "—" },
    { label: "Visitors", value: audienceAll(audience?.visitorTypes, "All") },
    { label: "Devices", value: audienceAll(audience?.deviceTypes, "All devices") },
    { label: "Countries", value: audienceAll(audience?.countries, "All countries") },
    { label: "Traffic Sources", value: audienceAll(audience?.trafficSources, "All sources") },
    { label: "Rules tested", value: String(rulesTested) },
  ];

  const revActive = bannerMode === "revenue";
  const bannerStats = [
    { label: "Monthly Revenue Uplift", value: hasOrders ? money(monthlyRevUplift, currency) : "—", on: revActive },
    { label: "Revenue Increase", value: hasOrders ? `${rpvLift > 0 ? "+" : ""}${(rpvLift * 100).toFixed(0)}%` : "—", on: revActive },
    { label: "Monthly Profit Uplift", value: hasOrders && monthlyProfitUplift !== 0 ? money(monthlyProfitUplift, currency) : "—", on: !revActive },
    { label: "Profit Increase", value: hasOrders && ppvLift !== 0 ? `${ppvLift > 0 ? "+" : ""}${(ppvLift * 100).toFixed(0)}%` : "—", on: !revActive },
    { label: "Confidence Level", value: cvrConf != null ? `${cvrConf}%` : "—", on: true },
  ];

  const breakdown = [
    { v: control, t: ct, isControl: true },
    { v: challenger, t: xt, isControl: false },
  ];

  return (
    <BlockStack gap="400">
      {/* Meta strip */}
      <Card>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 24 }}>
          {metaItems.map((m) => (
            <div key={m.label} style={{ minWidth: 120 }}>
              <div style={{ fontSize: 11, color: "var(--p-color-text-subdued)", fontWeight: 600 }}>{m.label}</div>
              <div style={{ fontSize: 14, fontWeight: 600, marginTop: 2 }}>{m.value}</div>
            </div>
          ))}
        </div>
      </Card>

      {/* Key Metrics banner */}
      <div style={{ background: "#0f3d2e", borderRadius: 12, padding: "18px 20px", color: "white" }}>
        <InlineStack align="space-between" blockAlign="center">
          <InlineStack gap="150" blockAlign="center">
            <span style={{ fontSize: 15 }}>📊</span>
            <span style={{ fontSize: 15, fontWeight: 700 }}>Key Metrics</span>
          </InlineStack>
          <div style={{ display: "inline-flex", background: "rgba(255,255,255,0.12)", borderRadius: 8, padding: 3 }}>
            {(["revenue", "profit"] as const).map((m) => (
              <button
                key={m}
                onClick={() => setBannerMode(m)}
                style={{
                  padding: "4px 12px",
                  fontSize: 12,
                  fontWeight: 600,
                  border: "none",
                  borderRadius: 6,
                  cursor: "pointer",
                  background: bannerMode === m ? "white" : "transparent",
                  color: bannerMode === m ? "#0f3d2e" : "rgba(255,255,255,0.85)",
                }}
              >
                {m === "revenue" ? "Revenue Increase" : "Profit Increase"}
              </button>
            ))}
          </div>
        </InlineStack>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 16, marginTop: 16 }}>
          {bannerStats.map((s) => (
            <div key={s.label} style={{ opacity: s.on ? 1 : 0.5 }}>
              <div style={{ fontSize: 11, color: "rgba(255,255,255,0.7)", fontWeight: 500 }}>{s.label}</div>
              <div style={{ fontSize: 22, fontWeight: 700, marginTop: 4 }}>{s.value}</div>
            </div>
          ))}
        </div>
      </div>

      {/* Metric cards */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 16 }}>
        <MetricCard
          title="Conversion Rate"
          controlLabel={control.name}
          challengerLabel={challenger.name}
          controlValue={rate(control.key, ct)}
          challengerValue={rate(challenger.key, xt)}
          format={(v) => pctLabel(v)}
          lift={cvrLift}
          confidencePct={cvrConf}
          hasData={hasVisitors}
        />
        <MetricCard
          title="Revenue Per Visitor"
          controlLabel={control.name}
          challengerLabel={challenger.name}
          controlValue={ct.rpvCents ?? 0}
          challengerValue={xt.rpvCents ?? 0}
          format={(v) => money(v, currency, 2)}
          lift={rpvLift}
          confidencePct={rpvConf}
          hasData={hasOrders}
        />
        <MetricCard
          title="Profit Per Visitor"
          controlLabel={control.name}
          challengerLabel={challenger.name}
          controlValue={ppv(ct)}
          challengerValue={ppv(xt)}
          format={(v) => money(v, currency, 2)}
          lift={ppvLift}
          confidencePct={null}
          hasData={hasOrders && (ppv(ct) > 0 || ppv(xt) > 0)}
        />
      </div>

      {/* Breakdown table */}
      <Card>
        <BlockStack gap="300">
          <Text as="h3" variant="headingSm">
            Breakdown
          </Text>
          <div style={{ border: "1px solid var(--p-color-border)", borderRadius: 8, overflow: "auto" }}>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1.6fr repeat(8, 1fr)",
                padding: "10px 14px",
                background: "var(--p-color-bg-fill-secondary)",
                fontSize: 12,
                fontWeight: 600,
                minWidth: 760,
              }}
            >
              <div>Variation</div>
              <div>Visitors</div>
              <div>Orders</div>
              <div>Revenue</div>
              <div>Profit</div>
              <div>CVR</div>
              <div>AOV</div>
              <div>RPV</div>
              <div>PPV</div>
            </div>
            {breakdown.map(({ v, t, isControl }, i) => {
              const profitTotal = (t.profitPerOrderCents ?? 0) * (t.orders ?? 0);
              return (
                <div
                  key={v.key}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1.6fr repeat(8, 1fr)",
                    padding: "12px 14px",
                    borderTop: "1px solid var(--p-color-border-tertiary)",
                    fontSize: 13,
                    alignItems: "center",
                    minWidth: 760,
                  }}
                >
                  <InlineStack gap="150" blockAlign="center">
                    <span style={{ width: 8, height: 8, borderRadius: 2, background: isControl ? "#6b7280" : "#10b981" }} />
                    <Text as="span" fontWeight="semibold">
                      {v.name}
                    </Text>
                  </InlineStack>
                  <div>{(t.visitors ?? 0).toLocaleString()}</div>
                  <div>{(t.orders ?? 0).toLocaleString()}</div>
                  <div>{money(t.revenueCents ?? 0, currency)}</div>
                  <div>{hasOrders && profitTotal !== 0 ? money(profitTotal, currency) : "—"}</div>
                  <InlineStack gap="100" blockAlign="center">
                    <span>{(rate(v.key, t) * 100).toFixed(2)}%</span>
                    {!isControl ? <LiftBadge value={cvrLift} /> : null}
                  </InlineStack>
                  <div>{money(t.aovCents ?? 0, currency)}</div>
                  <InlineStack gap="100" blockAlign="center">
                    <span>{money(t.rpvCents ?? 0, currency, 2)}</span>
                    {!isControl ? <LiftBadge value={rpvLift} /> : null}
                  </InlineStack>
                  <InlineStack gap="100" blockAlign="center">
                    <span>{ppv(t) > 0 ? money(ppv(t), currency, 2) : "—"}</span>
                    {!isControl ? <LiftBadge value={ppvLift} /> : null}
                  </InlineStack>
                </div>
              );
            })}
          </div>
        </BlockStack>
      </Card>

      <PerformanceOverTime
        timeseries={timeseries}
        controlKey={control.key}
        challengerKey={challenger.key}
        controlName={control.name}
        challengerName={challenger.name}
        currency={currency}
      />
    </BlockStack>
  );
}

function duration(startedAt: Date | string | null | undefined) {
  if (!startedAt) return "—";
  const ms = Date.now() - new Date(startedAt).getTime();
  if (ms < 0) return "—";
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  if (days > 0) return `${days}d ${hours}h`;
  const minutes = Math.floor((ms % 3600000) / 60000);
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function themeNumericId(gid: string) {
  const m = gid.match(/(\d+)$/);
  return m ? m[1] : "";
}

// A Remix-aware submit wrapper is built inside the component (needs the
// useSubmit hook). See `useIntentSubmit` below.

function audienceLabel(arr: string[] | undefined, allLabel: string) {
  if (!arr || arr.length === 0 || arr.includes("all")) return allLabel;
  if (arr.length === 1) return arr[0];
  return `${arr.length} selected`;
}

export default function ExperimentDetail() {
  const { experiment, results, timeseries, currency, shopDomain, themes } =
    useLoaderData<typeof loader>();
  const submit = useSubmit();

  function submitIntent(intent: string) {
    const fd = new FormData();
    fd.set("intent", intent);
    submit(fd, { method: "post", replace: false });
  }

  // ── Traffic allocation (editable) ──────────────────────────────────────────
  const trafficFetcher = useFetcher();
  const savingTraffic = trafficFetcher.state !== "idle";
  const [trafficGroups, setTrafficGroups] = useState<Group[]>(() =>
    experiment.variants.map((v) => ({
      key: v.key,
      name: v.name,
      isControl: v.isControl,
      weight: v.weight,
    })),
  );
  const [trafficPct, setTrafficPct] = useState<number>(experiment.trafficAllocation);
  // Re-seed local state whenever the loader data changes (e.g. after a save).
  useEffect(() => {
    setTrafficGroups(
      experiment.variants.map((v) => ({
        key: v.key,
        name: v.name,
        isControl: v.isControl,
        weight: v.weight,
      })),
    );
    setTrafficPct(experiment.trafficAllocation);
  }, [experiment]);
  const trafficDirty =
    JSON.stringify(trafficGroups.map((g) => ({ k: g.key, w: g.weight })).concat()) +
      `|${trafficPct}` !==
    JSON.stringify(
      experiment.variants.map((v) => ({ k: v.key, w: v.weight })),
    ) +
      `|${experiment.trafficAllocation}`;
  function saveTraffic() {
    trafficFetcher.submit(
      {
        intent: "update-traffic",
        groups: JSON.stringify(
          trafficGroups.map((g) => ({ key: g.key, weight: g.weight })),
        ),
        trafficAllocation: String(trafficPct),
      },
      { method: "post" },
    );
  }

  const status = experiment.status;
  const targeting = (experiment.targeting as any) ?? {};
  const audience = targeting.audience ?? {};
  const stackedCards: string[] = targeting.stackedCards ?? [];

  const primary = useMemo(() => {
    switch (status) {
      case "running":
        return { intent: "pause", label: "Pause test" };
      case "paused":
        return { intent: "resume", label: "Resume test" };
      case "draft":
      case "scheduled":
        return { intent: "start", label: "Launch test" };
      case "completed":
        return { intent: "archive", label: "Archive" };
      default:
        return null;
    }
  }, [status]);

  const total = results.totals.reduce(
    (a, t) => ({
      visitors: a.visitors + t.visitors,
      conversions: a.conversions + t.conversions,
      revenue: a.revenue + t.revenueCents,
    }),
    { visitors: 0, conversions: 0, revenue: 0 },
  );
  const controlBin = results.binary?.find((b) =>
    experiment.variants.find((v) => v.key === b.variantKey)?.isControl,
  );
  const challengerBin = results.binary?.find((b) => b.variantKey !== controlBin?.variantKey);
  const liftPct = challengerBin?.liftVsControl ?? 0;
  const confidence = challengerBin?.probabilityBest
    ? Math.round(challengerBin.probabilityBest * 100)
    : 0;

  // Data for the headline Experiment Dashboard card (bar chart + stats).
  const dashBinaryByKey = new Map((results.binary ?? []).map((b) => [b.variantKey, b]));
  const dashTotalsByKey = new Map(results.totals.map((t) => [t.variantKey, t]));
  const dashVariants = experiment.variants.map((v) => {
    const t = dashTotalsByKey.get(v.key);
    const b = dashBinaryByKey.get(v.key);
    const visitors = t?.visitors ?? 0;
    const conversions = t?.conversions ?? 0;
    const rate = b?.rate ?? (visitors > 0 ? conversions / visitors : 0);
    return { key: v.key, name: v.name, isControl: v.isControl, rate };
  });
  const testLabel =
    stackedCards.length > 0
      ? stackedCards.map((c) => CARD_LABELS[c] ?? c).join(" · ")
      : CARD_LABELS[experiment.type] ?? experiment.type;
  const dashSubtitle = `${testLabel} · ${
    experiment.startedAt ? `Started ${fmtDate(experiment.startedAt)}` : "Not launched"
  }`;

  return (
    <Page
      backAction={{ content: "Experiments", url: "/app/experiments" }}
      title={experiment.name}
      titleMetadata={<StatusPill status={status} />}
      primaryAction={
        primary
          ? {
              content: primary.label,
              onAction: () => submitIntent(primary.intent),
            }
          : undefined
      }
      secondaryActions={[
        { content: "Duplicate", onAction: () => submitIntent("duplicate") },
        ...(status === "running" || status === "paused"
          ? [{ content: "End test", destructive: true, onAction: () => submitIntent("stop") }]
          : []),
      ]}
    >
      <BlockStack gap="400">
        <PdpSummaryDashboard
          experiment={experiment}
          results={results}
          timeseries={timeseries}
          currency={currency}
          audience={audience}
          rulesTested={stackedCards.length || 1}
        />

        <ExperimentDashboard
          status={status}
          subtitle={dashSubtitle}
          totalVisitors={total.visitors}
          totalConversions={total.conversions}
          variants={dashVariants}
        />

        <OrdersResultsCard
          currency={currency}
          controlKey={experiment.variants.find((v) => v.isControl)?.key ?? experiment.variants[0]?.key ?? ""}
          variants={experiment.variants.map((v) => ({
            key: v.key,
            name: v.name,
            isControl: v.isControl,
          }))}
          totals={results.totals}
          continuous={results.continuous ?? []}
        />

        <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 12 }}>
          <StatTile
            label="Started"
            value={experiment.startedAt ? fmtDate(experiment.startedAt) : "Not launched"}
            sub={experiment.startedAt ? duration(experiment.startedAt) + " ago" : undefined}
          />
          <StatTile
            label="Visitors in test"
            value={total.visitors.toLocaleString()}
            sub={`${total.conversions.toLocaleString()} conversions`}
          />
          <StatTile
            label="Revenue"
            value={money(total.revenue, currency)}
            sub={
              total.visitors > 0
                ? `${money(Math.round(total.revenue / total.visitors), currency)} per visitor`
                : undefined
            }
          />
          <StatTile
            label="Primary KPI"
            value={PRIMARY_KPI_LABELS[experiment.primaryKpi] ?? experiment.primaryKpi}
            sub={
              liftPct !== 0
                ? `${liftPct > 0 ? "+" : ""}${(liftPct * 100).toFixed(1)}% vs control`
                : "No lift yet"
            }
            accent={liftPct > 0 ? "#059669" : liftPct < 0 ? "#dc2626" : undefined}
          />
        </div>

        <Card>
          <BlockStack gap="300">
            <InlineStack align="space-between" blockAlign="center">
              <Text as="h2" variant="headingMd">
                Live results
              </Text>
              {confidence > 0 ? (
                <Badge
                  tone={
                    confidence >= 95 ? "success" : confidence >= 80 ? "attention" : undefined
                  }
                >
                  {`Confidence: ${confidence}%`}
                </Badge>
              ) : null}
            </InlineStack>
            <ResultsTable
              variants={experiment.variants.map((v) => ({
                id: v.id,
                key: v.key,
                name: v.name,
                isControl: v.isControl,
                weight: v.weight,
              }))}
              totals={results.totals}
              binary={results.binary ?? []}
              winningVariantKey={results.winningVariantKey}
              currency={currency}
            />
          </BlockStack>
        </Card>

        <TestReadiness
          status={status}
          startedAt={
            experiment.startedAt
              ? new Date(experiment.startedAt).toISOString()
              : null
          }
          controlRate={controlBin?.rate ?? 0}
          variants={experiment.variants.map((v) => ({
            key: v.key,
            name: v.name,
            isControl: v.isControl,
            visitors:
              results.totals.find((t) => t.variantKey === v.key)?.visitors ?? 0,
          }))}
          significantWinnerKey={
            results.winningEvidenceStrong ? results.winningVariantKey : null
          }
        />

        <TrafficAllocationManager
          groups={trafficGroups}
          onGroupsChange={setTrafficGroups}
          trafficAllocation={trafficPct}
          onTrafficAllocationChange={setTrafficPct}
          onReset={() => {
            setTrafficGroups(
              experiment.variants.map((v) => ({
                key: v.key,
                name: v.name,
                isControl: v.isControl,
                weight: v.weight,
              })),
            );
            setTrafficPct(experiment.trafficAllocation);
          }}
          onSave={saveTraffic}
          saving={savingTraffic}
          dirty={trafficDirty}
        />

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <Card>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">
                Test groups
              </Text>
              <BlockStack gap="150">
                {experiment.variants.map((v, i) => (
                  <InlineStack key={v.id} gap="200" blockAlign="center">
                    <div
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: 2,
                        background: VARIANT_COLORS[i % VARIANT_COLORS.length],
                      }}
                    />
                    <div style={{ flex: 1 }}>
                      <Text as="span" fontWeight="semibold">
                        {v.name}
                      </Text>
                      {v.isControl ? (
                        <>
                          {" "}
                          <Badge tone="info">Control</Badge>
                        </>
                      ) : null}
                    </div>
                    <Text as="span" variant="bodySm" tone="subdued">
                      {v.weight}% traffic
                    </Text>
                  </InlineStack>
                ))}
              </BlockStack>
              <div
                style={{
                  display: "flex",
                  height: 6,
                  borderRadius: 999,
                  overflow: "hidden",
                  background: "var(--p-color-bg-fill-tertiary)",
                }}
              >
                {experiment.variants.map((v, i) => (
                  <div
                    key={v.id}
                    style={{
                      background: VARIANT_COLORS[i % VARIANT_COLORS.length],
                      width: `${v.weight}%`,
                    }}
                    title={`${v.name}: ${v.weight}%`}
                  />
                ))}
              </div>
            </BlockStack>
          </Card>

          <Card>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">
                What&apos;s being tested
              </Text>
              {stackedCards.length === 0 ? (
                <Text as="p" variant="bodySm" tone="subdued">
                  {CARD_LABELS[experiment.type] ?? experiment.type}
                </Text>
              ) : (
                <BlockStack gap="150">
                  {stackedCards.map((cardId) => (
                    <InlineStack key={cardId} gap="150" blockAlign="center">
                      <div
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: "50%",
                          background: "#059669",
                        }}
                      />
                      <Text as="span" variant="bodySm" fontWeight="semibold">
                        {CARD_LABELS[cardId] ?? cardId}
                      </Text>
                    </InlineStack>
                  ))}
                </BlockStack>
              )}
            </BlockStack>
          </Card>
        </div>

        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">
              Targeting
            </Text>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 12 }}>
              <TargetingCell label="Visitors" value={audienceLabel(audience.visitorTypes, "All")} />
              <TargetingCell label="Countries" value={audienceLabel(audience.countries, "All")} />
              <TargetingCell
                label="Traffic sources"
                value={audienceLabel(audience.trafficSources, "All")}
              />
              <TargetingCell label="Devices" value={audienceLabel(audience.deviceTypes, "All")} />
            </div>
          </BlockStack>
        </Card>

        <PreviewCard
          experimentId={experiment.id}
          shopDomain={shopDomain}
          themes={themes}
          variants={experiment.variants.map((v) => ({
            id: v.id,
            key: v.key,
            name: v.name,
            isControl: v.isControl,
            payload: (v.payload as any) ?? {},
          }))}
        />
      </BlockStack>
    </Page>
  );
}

function StatTile({
  label,
  value,
  sub,
  accent,
}: {
  label: string;
  value: string;
  sub?: string;
  accent?: string;
}) {
  return (
    <div
      style={{
        background: "white",
        border: "1px solid var(--p-color-border)",
        borderRadius: 10,
        padding: "14px 16px",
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
      <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>{value}</div>
      {sub ? (
        <div
          style={{
            fontSize: 12,
            color: accent ?? "var(--p-color-text-subdued)",
            marginTop: 2,
          }}
        >
          {sub}
        </div>
      ) : null}
    </div>
  );
}

function TargetingCell({ label, value }: { label: string; value: string }) {
  return (
    <div>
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
      <div style={{ fontSize: 14, fontWeight: 500, marginTop: 4 }}>{value}</div>
    </div>
  );
}

function ResultsTable({
  variants,
  totals,
  binary,
  winningVariantKey,
  currency,
}: {
  variants: Array<{ id: string; key: string; name: string; isControl: boolean; weight: number }>;
  totals: Array<{
    variantKey: string;
    visitors: number;
    conversions: number;
    revenueCents: number;
    aovCents: number;
    rpvCents: number;
  }>;
  binary: Array<{
    variantKey: string;
    rate: number;
    liftVsControl?: number | null;
    probabilityBest?: number | null;
  }>;
  winningVariantKey: string | null;
  currency: string;
}) {
  const totalsByKey = new Map(totals.map((t) => [t.variantKey, t]));
  const binaryByKey = new Map(binary.map((b) => [b.variantKey, b]));
  return (
    <div
      style={{
        border: "1px solid var(--p-color-border)",
        borderRadius: 8,
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "2fr 1fr 1fr 1fr 1fr 1fr 1fr",
          padding: "10px 14px",
          background: "var(--p-color-bg-fill-secondary)",
          borderBottom: "1px solid var(--p-color-border)",
          fontSize: 12,
          fontWeight: 600,
        }}
      >
        <div>Variant</div>
        <div>Visitors</div>
        <div>Conversions</div>
        <div>Conv. rate</div>
        <div>RPV</div>
        <div>Revenue</div>
        <div>Lift</div>
      </div>
      {variants.map((v, i) => {
        const t = totalsByKey.get(v.key);
        const b = binaryByKey.get(v.key);
        const winner = v.key === winningVariantKey;
        return (
          <div
            key={v.id}
            style={{
              display: "grid",
              gridTemplateColumns: "2fr 1fr 1fr 1fr 1fr 1fr 1fr",
              padding: "12px 14px",
              background: winner ? "#f0fdf4" : "white",
              borderBottom: "1px solid var(--p-color-border-tertiary)",
              fontSize: 13,
              alignItems: "center",
            }}
          >
            <InlineStack gap="200" blockAlign="center">
              <div
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 2,
                  background: VARIANT_COLORS[i % VARIANT_COLORS.length],
                }}
              />
              <Text as="span" fontWeight="semibold">
                {v.name}
              </Text>
              {v.isControl ? <Badge tone="info">Control</Badge> : null}
              {winner ? <Badge tone="success">Winner</Badge> : null}
            </InlineStack>
            <div>{(t?.visitors ?? 0).toLocaleString()}</div>
            <div>{(t?.conversions ?? 0).toLocaleString()}</div>
            <div>{b ? `${(b.rate * 100).toFixed(2)}%` : "—"}</div>
            <div>{money(t?.rpvCents ?? 0, currency)}</div>
            <div>{money(t?.revenueCents ?? 0, currency)}</div>
            <div
              style={{
                color:
                  (b?.liftVsControl ?? 0) > 0
                    ? "#059669"
                    : (b?.liftVsControl ?? 0) < 0
                      ? "#dc2626"
                      : "inherit",
                fontWeight: 600,
              }}
            >
              {v.isControl || b?.liftVsControl == null
                ? "—"
                : `${b.liftVsControl > 0 ? "+" : ""}${(b.liftVsControl * 100).toFixed(1)}%`}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function PreviewCard({
  experimentId,
  shopDomain,
  themes,
  variants,
}: {
  experimentId: string;
  shopDomain: string;
  themes: Array<{ id: string; name: string; role: string }>;
  variants: Array<{
    id: string;
    key: string;
    name: string;
    isControl: boolean;
    payload: any;
  }>;
}) {
  const mainTheme = themes.find((t) => t.role === "MAIN");
  const [themeId, setThemeId] = useState<string>(mainTheme?.id ?? themes[0]?.id ?? "");
  const [path, setPath] = useState<string>("/");
  const [copied, setCopied] = useState<string | null>(null);

  /**
   * Returns the theme id this variant should be previewed against.
   * For a Theme Test each variant has its own picked theme stored in payload;
   * for every other test type we fall back to the merchant-selected dropdown.
   */
  function variantThemeId(v: { key: string; isControl: boolean; payload: any }) {
    const tt = v.payload?.testTypes?.theme_change;
    if (tt) {
      // Non-control variants are stored sliced: { themeId, themeName }
      if (tt.themeId) return tt.themeId as string;
      // Control variant stores the full byGroup map.
      const pick = tt.byGroup?.[v.key];
      if (pick?.themeId) return pick.themeId as string;
    }
    return themeId;
  }

  /**
   * Normalize whatever the merchant typed into the storefront-path field into a
   * clean "/segment/…" path. Tolerates a missing leading slash, surrounding
   * whitespace, a pasted full URL, or a bare "shop.myshopify.com/products/x"
   * host prefix — so template matching and URL building never break on format.
   */
  function normalizePath(p: string) {
    let s = (p || "").trim();
    if (!s) return "/";
    if (/^https?:\/\//i.test(s)) {
      try {
        const u = new URL(s);
        return (u.pathname + u.search) || "/";
      } catch {
        /* fall through */
      }
    }
    if (!s.startsWith("/")) {
      const firstSeg = s.split("/")[0];
      // "shop.myshopify.com/products/x" → drop the host part.
      if (firstSeg.includes(".")) {
        const idx = s.indexOf("/");
        s = idx >= 0 ? s.slice(idx) : "/";
      } else {
        s = "/" + s;
      }
    }
    return s || "/";
  }

  /**
   * For a Template Test, returns the template this variant should render on the
   * storefront — e.g. "product.ab-testing" has suffix "ab-testing" (served via
   * ?view=ab-testing) and category "Products". The base template ("product",
   * "page", …) has no suffix, so the default template is shown.
   *
   * Non-control variants store the chosen templates sliced as an array of
   * slots; the control variant stores the full { byGroup } map.
   */
  function variantTemplate(
    v: { key: string; isControl: boolean; payload: any },
  ): { suffix: string; category: string } | null {
    const tc = v.payload?.testTypes?.template_changes;
    if (!tc) return null;
    const slots: any[] = Array.isArray(tc) ? tc : tc.byGroup?.[v.key];
    if (!Array.isArray(slots)) return null;
    for (const slot of slots) {
      // A picked template is { name: "product.ab-testing", filename, category }.
      const name: string | undefined = slot?.name;
      if (!name) continue;
      const dot = name.indexOf(".");
      return { suffix: dot >= 0 ? name.slice(dot + 1) : "", category: slot.category ?? "" };
    }
    return null;
  }

  /**
   * A ?view=<suffix> template override only takes effect on the storefront page
   * that matches the template's resource — a product template renders only on
   * /products/…, a collection template only on /collections/…, etc. So we add
   * the param only when the preview path matches, never on an unrelated page
   * like the homepage.
   */
  function pathMatchesCategory(p: string, category: string) {
    const clean = (p || "/").split(/[?#]/)[0];
    switch (category) {
      case "Homepage":
        return clean === "/" || clean === "";
      case "Pages":
        return /^\/pages\//.test(clean);
      case "Products":
        return /^\/products\//.test(clean);
      case "Collections":
        return /^\/collections\//.test(clean);
      case "Blogs":
      case "Blogposts":
        return /^\/blogs\//.test(clean);
      default:
        return false;
    }
  }

  function buildUrl(v: { key: string; isControl: boolean; payload: any }) {
    const cleanPath = normalizePath(path);
    const u = new URL(`https://${shopDomain}${cleanPath}`);
    const numeric = themeNumericId(variantThemeId(v));
    if (numeric) u.searchParams.set("preview_theme_id", numeric);
    // Template Test: force the variant's alternate template via ?view=<suffix>,
    // but only on a page that matches the template's resource (a product
    // template applies to /products/…, not the homepage). This renders
    // templates/<resource>.<suffix>.json whether or not the template is
    // assigned to the specific product.
    const tpl = variantTemplate(v);
    if (tpl && tpl.suffix && pathMatchesCategory(cleanPath, tpl.category)) {
      u.searchParams.set("view", tpl.suffix);
    }
    u.searchParams.set("cvt_preview_exp", experimentId);
    u.searchParams.set("cvt_preview_var", v.key);
    return u.toString();
  }

  function clearUrl() {
    const u = new URL(`https://${shopDomain}/`);
    u.searchParams.set("cvt_preview_clear", "1");
    return u.toString();
  }

  async function copy(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      /* ignore */
    }
  }

  return (
    <Card>
      <BlockStack gap="400">
        <BlockStack gap="150">
          <InlineStack gap="150" blockAlign="center">
            <Text as="h2" variant="headingMd">
              Preview &amp; QA
            </Text>
            <Badge tone="info">Merchants only</Badge>
          </InlineStack>
          <Text as="p" variant="bodySm" tone="subdued">
            Open a preview link to see each variant on your storefront without affecting real
            shoppers. The preview sticks for your browser session until you clear it.
          </Text>
        </BlockStack>

        <div
          style={{
            background: "var(--p-color-bg-surface-secondary)",
            borderRadius: 8,
            padding: 14,
          }}
        >
          <BlockStack gap="150">
            <Text as="p" variant="bodySm" fontWeight="semibold">
              How to preview
            </Text>
            <ol style={{ paddingLeft: 20, margin: 0, lineHeight: 1.6, fontSize: 13 }}>
              <li>Pick the theme and the storefront path you want to visit.</li>
              <li>
                Click <strong>Open preview</strong> on a variant — a new tab opens with that
                variant forced for your browser only.
              </li>
              <li>Verify the changes look right. Shoppers never see this preview.</li>
              <li>
                When you&apos;re done, click <strong>Clear preview</strong> below to drop the
                override and see the normal experience again.
              </li>
            </ol>
          </BlockStack>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: 12 }}>
          <Select
            label="Fallback theme"
            options={themes.map((t) => ({
              label: `${t.name}${t.role === "MAIN" ? " (live)" : ""}`,
              value: t.id,
            }))}
            value={themeId}
            onChange={setThemeId}
            helpText={
              variants.some((v) => v.payload?.testTypes?.theme_change)
                ? "Theme Test variants preview on their own picked theme."
                : "Preview against this theme."
            }
          />
          <TextField
            label="Storefront path"
            value={path}
            onChange={setPath}
            placeholder="/products/your-handle"
            autoComplete="off"
            helpText="Starts with /. Use the specific page you want to preview."
          />
        </div>

        <BlockStack gap="200">
          {variants.map((v, i) => {
            const url = buildUrl(v);
            return (
              <div
                key={v.id}
                style={{
                  display: "grid",
                  gridTemplateColumns: "auto 1fr auto auto",
                  alignItems: "center",
                  gap: 12,
                  padding: "10px 14px",
                  border: "1px solid var(--p-color-border)",
                  borderRadius: 8,
                  background: "white",
                }}
              >
                <InlineStack gap="150" blockAlign="center">
                  <div
                    style={{
                      width: 10,
                      height: 10,
                      borderRadius: 2,
                      background: VARIANT_COLORS[i % VARIANT_COLORS.length],
                    }}
                  />
                  <div>
                    <div style={{ fontWeight: 600 }}>
                      {v.name}{" "}
                      {v.isControl ? <Badge tone="info">Control</Badge> : null}
                    </div>
                    {(() => {
                      const themeIdForV = variantThemeId(v);
                      const name = themes.find((t) => t.id === themeIdForV)?.name;
                      if (!name) return null;
                      return (
                        <div
                          style={{
                            fontSize: 11,
                            color: "var(--p-color-text-subdued)",
                            marginTop: 2,
                          }}
                        >
                          Theme: {name}
                        </div>
                      );
                    })()}
                    {v.payload?.testTypes?.template_changes
                      ? (() => {
                          const tpl = variantTemplate(v);
                          if (!tpl) return null;
                          const label = tpl.suffix ? `?view=${tpl.suffix}` : "default";
                          const applies = pathMatchesCategory(normalizePath(path), tpl.category);
                          return (
                            <>
                              <div
                                style={{
                                  fontSize: 11,
                                  color: "var(--p-color-text-subdued)",
                                  marginTop: 2,
                                }}
                              >
                                Template: {label}
                                {tpl.category ? ` · ${tpl.category}` : ""}
                              </div>
                              {tpl.suffix && !applies ? (
                                <div
                                  style={{
                                    fontSize: 11,
                                    color: "#b45309",
                                    marginTop: 2,
                                  }}
                                >
                                  Enter a {tpl.category.toLowerCase()} path to see this template.
                                </div>
                              ) : null}
                            </>
                          );
                        })()
                      : null}
                  </div>
                </InlineStack>
                <Text as="span" variant="bodySm" tone="subdued" truncate>
                  {url}
                </Text>
                <Button icon={ClipboardIcon} onClick={() => copy(url, v.key)}>
                  {copied === v.key ? "Copied!" : "Copy"}
                </Button>
                <Button
                  variant="primary"
                  icon={ExternalIcon}
                  url={url}
                  external
                  target="_blank"
                >
                  Open preview
                </Button>
              </div>
            );
          })}
        </BlockStack>

        <InlineStack align="space-between" blockAlign="center">
          <Text as="p" variant="bodySm" tone="subdued">
            After previewing, clear the forced variant so you see the live experience again.
          </Text>
          <Button url={clearUrl()} external target="_blank">
            Clear preview
          </Button>
        </InlineStack>
      </BlockStack>
    </Card>
  );
}

// ───────────────────────────── Orders test results ─────────────────────────────
// A separate results card for ORDER-level metrics (AOV, Profit Per Order, Items
// Per Order) rendered alongside the existing visitor-level conversion chart.

type OrdersVariant = { key: string; name: string; isControl: boolean };
type OrdersTotalsRow = {
  variantKey: string;
  aovCents: number;
  profitPerOrderCents: number;
  orders: number;
};
type OrdersContinuousRow = { variantKey: string; pValue: number | null };

function OrdersResultsCard({
  currency,
  controlKey,
  variants,
  totals,
  continuous,
}: {
  currency: string;
  controlKey: string;
  variants: OrdersVariant[];
  totals: OrdersTotalsRow[];
  continuous: OrdersContinuousRow[];
}) {
  const control = variants.find((v) => v.key === controlKey) ?? variants[0];
  const challenger = variants.find((v) => v.key !== control?.key);
  if (!control || !challenger) return null;

  const tByKey = new Map(totals.map((t) => [t.variantKey, t]));
  const cByKey = new Map(continuous.map((c) => [c.variantKey, c]));
  const challengerContinuous = cByKey.get(challenger.key);
  const confidencePct =
    challengerContinuous && challengerContinuous.pValue != null
      ? Math.max(0, Math.min(100, Math.round((1 - challengerContinuous.pValue) * 100)))
      : 0;

  const controlTotals = tByKey.get(control.key);
  const challengerTotals = tByKey.get(challenger.key);
  const anyOrders =
    (controlTotals?.orders ?? 0) > 0 || (challengerTotals?.orders ?? 0) > 0;

  const cards = [
    {
      title: "Average Order Value",
      controlValue: controlTotals?.aovCents ?? 0,
      challengerValue: challengerTotals?.aovCents ?? 0,
      format: (cents: number) => money(cents, currency),
      confidencePct,
      hasData: anyOrders,
    },
    {
      title: "Profit Per Order",
      controlValue: controlTotals?.profitPerOrderCents ?? 0,
      challengerValue: challengerTotals?.profitPerOrderCents ?? 0,
      format: (cents: number) => money(cents, currency),
      confidencePct,
      hasData: anyOrders,
    },
  ];

  return (
    <Card>
      <BlockStack gap="400">
        <Text as="h2" variant="headingMd">
          Orders
        </Text>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
            gap: 16,
          }}
        >
          {cards.map((c) => (
            <OrderMetricCard
              key={c.title}
              title={c.title}
              controlLabel={control.name}
              challengerLabel={challenger.name}
              controlValue={c.controlValue}
              challengerValue={c.challengerValue}
              format={c.format}
              confidencePct={c.confidencePct}
              hasData={c.hasData}
            />
          ))}
        </div>
      </BlockStack>
    </Card>
  );
}

function OrderMetricCard({
  title,
  controlLabel,
  challengerLabel,
  controlValue,
  challengerValue,
  format,
  confidencePct,
  hasData,
  emptyNote,
}: {
  title: string;
  controlLabel: string;
  challengerLabel: string;
  controlValue: number;
  challengerValue: number;
  format: (n: number) => string;
  confidencePct: number;
  hasData: boolean;
  emptyNote?: string;
}) {
  const delta =
    controlValue > 0 ? (challengerValue - controlValue) / controlValue : 0;
  const deltaPctLabel = `${delta > 0 ? "+" : ""}${(delta * 100).toFixed(0)}%`;
  const deltaColor =
    delta > 0 ? "#059669" : delta < 0 ? "#dc2626" : "var(--p-color-text-subdued)";
  const deltaArrow = delta > 0 ? "↗" : delta < 0 ? "↘" : "→";
  const maxVal = Math.max(controlValue, challengerValue);
  const niceMax = maxVal > 0 ? niceCeil(maxVal * 1.3) : 400 * 100;
  const chartTicks = [1, 0.75, 0.5, 0.25, 0];
  const innerChartHeight = 160;
  const BAR_GREEN = "#059669";

  const Bar = ({ value, color }: { value: number; color: string }) => {
    const h = niceMax > 0 ? Math.max((value / niceMax) * 100, value > 0 ? 6 : 0) : 0;
    return (
      <div
        style={{
          flex: 1,
          maxWidth: 70,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "flex-end",
          height: "100%",
        }}
      >
        <div
          style={{
            width: "80%",
            maxWidth: 60,
            minHeight: value > 0 ? 24 : 0,
            height: `${h}%`,
            background: color,
            borderRadius: "4px 4px 0 0",
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "center",
            paddingTop: 4,
            color: "#fff",
            fontSize: 11,
            fontWeight: 600,
            whiteSpace: "nowrap",
            transition: "height .35s ease",
          }}
        >
          {value > 0 ? format(value) : ""}
        </div>
      </div>
    );
  };

  return (
    <div
      style={{
        border: "1px solid var(--p-color-border)",
        borderRadius: 10,
        padding: 14,
        background: "var(--p-color-bg-surface)",
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
            <rect x="2" y="9" width="2" height="5" fill="#6b7280" />
            <rect x="7" y="5" width="2" height="9" fill="#6b7280" />
            <rect x="12" y="2" width="2" height="12" fill="#6b7280" />
          </svg>
          <Text as="span" variant="bodyMd" fontWeight="semibold">
            {title}
          </Text>
        </div>
        <div style={{ textAlign: "right" }}>
          <div style={{ fontSize: 10, color: "var(--p-color-text-subdued)", marginBottom: 2 }}>
            Confidence Level
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, justifyContent: "flex-end" }}>
            <ConfidenceMeter pct={confidencePct} />
            <span style={{ fontSize: 12, fontWeight: 600, color: "#059669" }}>
              {hasData ? `${confidencePct}%` : "—"}
            </span>
          </div>
        </div>
      </div>

      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
        <span style={{ fontSize: 18, fontWeight: 700, color: deltaColor }}>
          {deltaArrow} {hasData ? deltaPctLabel : "—"}
        </span>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: -4 }}>
        <span
          style={{
            width: 10,
            height: 10,
            background: BAR_GREEN,
            borderRadius: 2,
            display: "inline-block",
          }}
        />
        <span style={{ fontSize: 12, color: "var(--p-color-text-subdued)" }}>
          {challengerLabel} vs. {controlLabel}
        </span>
      </div>

      {hasData ? (
        <div>
          <div style={{ display: "flex", gap: 8 }}>
            <div style={{ width: 40, position: "relative", height: innerChartHeight }}>
              {chartTicks.map((f) => (
                <div
                  key={f}
                  style={{
                    position: "absolute",
                    top: `${(1 - f) * 100}%`,
                    right: 0,
                    transform: "translateY(-50%)",
                    fontSize: 10,
                    color: "var(--p-color-text-subdued)",
                  }}
                >
                  {format(Math.round(niceMax * f))}
                </div>
              ))}
            </div>
            <div style={{ flex: 1, position: "relative", height: innerChartHeight }}>
              {chartTicks.map((f) => (
                <div
                  key={f}
                  style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    top: `${(1 - f) * 100}%`,
                    borderTop: "1px dashed var(--p-color-border)",
                  }}
                />
              ))}
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  display: "flex",
                  alignItems: "flex-end",
                  justifyContent: "space-around",
                  gap: 12,
                  padding: "0 10px",
                }}
              >
                <Bar value={controlValue} color={BAR_BLUE} />
                <Bar value={challengerValue} color={BAR_GREEN} />
              </div>
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
            <div style={{ width: 40 }} />
            <div
              style={{
                flex: 1,
                display: "flex",
                justifyContent: "space-around",
                gap: 12,
                padding: "0 10px",
                fontSize: 11,
                color: "var(--p-color-text-subdued)",
              }}
            >
              <div style={{ textAlign: "center", flex: 1, maxWidth: 70 }}>{controlLabel}</div>
              <div style={{ textAlign: "center", flex: 1, maxWidth: 70 }}>{challengerLabel}</div>
            </div>
          </div>
        </div>
      ) : (
        <div
          style={{
            height: innerChartHeight,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "var(--p-color-bg-surface-secondary)",
            borderRadius: 6,
            color: "var(--p-color-text-subdued)",
            fontSize: 12,
          }}
        >
          {emptyNote ?? "No data yet"}
        </div>
      )}
    </div>
  );
}

function ConfidenceMeter({ pct }: { pct: number }) {
  const dots = 10;
  const filled = Math.round((pct / 100) * dots);
  return (
    <div style={{ display: "flex", gap: 2 }}>
      {Array.from({ length: dots }).map((_, i) => (
        <span
          key={i}
          style={{
            width: 5,
            height: 5,
            borderRadius: "50%",
            background: i < filled ? "#059669" : "var(--p-color-border)",
          }}
        />
      ))}
    </div>
  );
}

const MUTEX_TYPE_LABEL: Record<string, string> = {
  theme: "Theme Change",
  landing_page: "Split URL",
  product_page: "Content Edits",
  pricing: "Pricing",
  discount: "Discount",
  shipping: "Shipping",
  cart: "Cart",
  checkout: "Checkout",
};

const MUTEX_STATUS_COLOR: Record<string, { bg: string; fg: string }> = {
  running: { bg: "#cdf5d6", fg: "#115c2b" },
  draft: { bg: "#fff1b8", fg: "#8a5a00" },
  paused: { bg: "#ffe1b3", fg: "#8a4b00" },
  completed: { bg: "#e4e5e7", fg: "#6d7175" },
  archived: { bg: "#e4e5e7", fg: "#6d7175" },
  scheduled: { bg: "#cfe8ff", fg: "#1f4b7a" },
};

function MutexGroupBanner({
  group,
}: {
  group: {
    id: string | null;
    name: string;
    members: Array<{ id: string; name: string; type: string; status: string }>;
  };
}) {
  const activeCount = group.members.filter((m) => m.status === "running").length + 1;
  return (
    <Card>
      <BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center">
          <BlockStack gap="050">
            <InlineStack gap="200" blockAlign="center">
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 22,
                  height: 22,
                  borderRadius: 6,
                  background: "#eaf5ff",
                  color: "#1f4b7a",
                  fontSize: 12,
                  fontWeight: 700,
                }}
              >
                ⇄
              </span>
              <Text as="h3" variant="headingSm">
                Part of mutually exclusive group · {group.name}
              </Text>
            </InlineStack>
            <Text as="p" variant="bodySm" tone="subdued">
              Visitors in this group see exactly one of the tests below — traffic is split only across tests that are currently running.
            </Text>
          </BlockStack>
          <span
            style={{
              fontSize: 12,
              padding: "4px 10px",
              borderRadius: 999,
              background: "var(--p-color-bg-surface-secondary)",
              color: "var(--p-color-text)",
            }}
          >
            {activeCount} active · {group.members.length + 1} total
          </span>
        </InlineStack>

        {null}
      </BlockStack>
    </Card>
  );
}
