import { useMemo, useState } from "react";
import type { LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData, useNavigate } from "@remix-run/react";
import {
  BlockStack,
  Box,
  Button,
  Card,
  Icon,
  IndexTable,
  InlineStack,
  Page,
  Tabs,
  Text,
  TextField,
  useBreakpoints,
} from "@shopify/polaris";
import {
  ChartVerticalIcon,
  CreditCardIcon,
  PersonIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SortIcon,
  ViewIcon,
} from "@shopify/polaris-icons";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { cached } from "../lib/server-cache";
import { StatusBadge } from "../components/StatusBadge";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  const cacheKey = `dash:${session.shop}:list`;
  const { experiments } = await cached(cacheKey, 15_000, async () => {
    const experiments = await prisma.experiment.findMany({
      where: { shopDomain: session.shop },
      orderBy: { updatedAt: "desc" },
      include: { variants: true },
    });
    return { experiments };
  });

  const shopName = deriveShopName(session.shop);

  return { experiments, shopName };
};

function deriveShopName(domain: string) {
  const raw = domain.split(".")[0] ?? domain;
  return raw
    .split(/[-_]/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

function fmtDate(d: Date | string) {
  const date = new Date(d);
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "2-digit",
  });
}

const TABS = [
  { id: "all", label: "All", match: () => true },
  { id: "active", label: "Active", match: (s: string) => s === "running" },
  {
    id: "draft",
    label: "Draft",
    match: (s: string) => s === "draft" || s === "scheduled",
  },
  { id: "archived", label: "Archived", match: (s: string) => s === "archived" },
  {
    id: "winners",
    label: "Winners",
    match: (s: string, hasWinner: boolean) => s === "completed" && hasWinner,
  },
];

export default function DashboardIndex() {
  const { experiments, shopName } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const { smUp } = useBreakpoints();
  const [tab, setTab] = useState(0);
  const [search, setSearch] = useState("");

  const counts = useMemo(() => {
    return TABS.map(
      (t) =>
        experiments.filter((e) =>
          t.match(e.status, Boolean(e.winningVariantId)),
        ).length,
    );
  }, [experiments]);

  const filtered = useMemo(() => {
    const match = TABS[tab].match;
    const q = search.trim().toLowerCase();
    return experiments
      .filter((e) => match(e.status, Boolean(e.winningVariantId)))
      .filter((e) => (q ? e.name.toLowerCase().includes(q) : true));
  }, [experiments, tab, search]);

  const activeCount = useMemo(
    () => experiments.filter((e) => e.status === "running").length,
    [experiments],
  );
  const winnersCount = useMemo(
    () =>
      experiments.filter(
        (e) => e.status === "completed" && Boolean(e.winningVariantId),
      ).length,
    [experiments],
  );

  return (
    <Page fullWidth>
      <BlockStack gap="500">
        {/* Gradient hero banner — teal → emerald (growth / conversion vibe) */}
        <div
          style={{
            background:
              "linear-gradient(135deg, #0b3b36 0%, #0d9488 55%, #10b981 100%)",
            borderRadius: 16,
            padding: "28px 32px",
            color: "white",
            position: "relative",
            overflow: "hidden",
            boxShadow: "0 10px 30px rgba(13, 148, 136, 0.18)",
          }}
        >
          {/* Decorative diagonal glow — matches reference's corner shape */}
          <div
            aria-hidden
            style={{
              position: "absolute",
              right: -60,
              top: -60,
              width: 260,
              height: 260,
              borderRadius: "50%",
              background:
                "radial-gradient(circle, rgba(255,255,255,0.18) 0%, rgba(255,255,255,0) 70%)",
              pointerEvents: "none",
            }}
          />
          <div
            aria-hidden
            style={{
              position: "absolute",
              right: -20,
              bottom: -80,
              width: 180,
              height: 180,
              borderRadius: 24,
              border: "1px solid rgba(255,255,255,0.15)",
              transform: "rotate(18deg)",
              pointerEvents: "none",
            }}
          />
          <InlineStack align="space-between" blockAlign="center" wrap={false} gap="400">
            <BlockStack gap="200">
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  background: "rgba(255,255,255,0.14)",
                  border: "1px solid rgba(255,255,255,0.22)",
                  padding: "4px 12px",
                  borderRadius: 999,
                  fontSize: 11,
                  fontWeight: 600,
                  letterSpacing: 0.4,
                  textTransform: "uppercase",
                  width: "fit-content",
                  backdropFilter: "blur(6px)",
                }}
              >
                <span aria-hidden>✦</span> Dashboard
              </span>
              <h1
                style={{
                  margin: 0,
                  fontSize: 32,
                  fontWeight: 700,
                  letterSpacing: -0.5,
                  lineHeight: 1.15,
                }}
              >
                Welcome, {shopName}
              </h1>
              <p
                style={{
                  margin: 0,
                  fontSize: 14,
                  lineHeight: 1.5,
                  color: "rgba(255,255,255,0.85)",
                  maxWidth: 560,
                }}
              >
                Launch A/B tests on pricing, shipping, themes and content. Grow
                conversion and revenue per visitor without guessing.
              </p>
              {/* Stat strip */}
              <div
                style={{
                  display: "flex",
                  gap: 24,
                  marginTop: 14,
                  flexWrap: "wrap",
                }}
              >
                <HeroStat label="Total tests" value={experiments.length} />
                <HeroStat label="Active" value={activeCount} />
                <HeroStat label="Winners" value={winnersCount} />
              </div>
            </BlockStack>
            <button
              type="button"
              onClick={() => navigate("/app/experiments/new")}
              style={{
                background: "white",
                color: "#0b3b36",
                border: "none",
                padding: "11px 20px",
                borderRadius: 999,
                fontSize: 14,
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
                boxShadow: "0 4px 14px rgba(0,0,0,0.18)",
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <span style={{ fontSize: 16, lineHeight: 1 }}>+</span>
              Create New Test
            </button>
          </InlineStack>
        </div>

        {/* Quick-action card grid */}
        <QuickActionGrid onOpen={(path) => navigate(path)} />

        {/* First-run congrats — only when no tests yet */}
        {experiments.length === 0 ? (
          <Card>
            <Box paddingBlock="600" paddingInline="400">
              <BlockStack gap="300" inlineAlign="center">
                <div
                  style={{
                    width: 56,
                    height: 56,
                    borderRadius: 16,
                    background:
                      "linear-gradient(135deg, #ccfbf1 0%, #a7f3d0 100%)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: 24,
                    fontWeight: 700,
                    color: "#047857",
                    letterSpacing: -1,
                  }}
                >
                  A/B
                </div>
                <BlockStack gap="100" inlineAlign="center">
                  <Text as="h2" variant="headingMd" alignment="center">
                    Ready for your first A/B test?
                  </Text>
                  <Text as="p" variant="bodyMd" tone="subdued" alignment="center">
                    Pick a test type above, split your traffic, and let revenue
                    pick the winner.
                  </Text>
                </BlockStack>
              </BlockStack>
            </Box>
          </Card>
        ) : null}

        {/* Tests table */}
        <Card padding="0">
          <Box padding="300" borderColor="border" borderBlockEndWidth="025">
            <InlineStack align="space-between" blockAlign="center" gap="300">
              <div style={{ flex: 1 }}>
                <Tabs
                  tabs={TABS.map((t, i) => ({
                    id: t.id,
                    content: `${t.label} (${counts[i]})`,
                  }))}
                  selected={tab}
                  onSelect={setTab}
                />
              </div>
              <InlineStack gap="200" blockAlign="center">
                <Box minWidth="200px">
                  <TextField
                    label="Search"
                    labelHidden
                    value={search}
                    onChange={setSearch}
                    prefix={<Icon source={SearchIcon} />}
                    placeholder="Search tests"
                    autoComplete="off"
                    clearButton
                    onClearButtonClick={() => setSearch("")}
                  />
                </Box>
                <Button icon={SortIcon} accessibilityLabel="Sort" />
              </InlineStack>
            </InlineStack>
          </Box>

          <IndexTable
            condensed={!smUp}
            resourceName={{ singular: "test", plural: "tests" }}
            itemCount={filtered.length}
            headings={[
              { title: "Test Name" },
              { title: "Revenue Uplift" },
              { title: "Confidence" },
              { title: "Start Date" },
              { title: "Status" },
            ]}
            selectable={false}
            emptyState={
              <Box padding="500">
                <Text as="p" alignment="center" tone="subdued">
                  No tests in this view yet.
                </Text>
              </Box>
            }
          >
            {filtered.map((exp, i) => (
              <IndexTable.Row
                id={exp.id}
                key={exp.id}
                position={i}
                onClick={() => navigate(`/app/experiments/${exp.id}`)}
              >
                <IndexTable.Cell>
                  <InlineStack gap="200" blockAlign="center">
                    <div
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: 4,
                        background: "#e6fff3",
                        color: "#059669",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontSize: 12,
                      }}
                      aria-hidden
                    >
                      ⚑
                    </div>
                    <Text as="span" fontWeight="semibold">
                      {exp.name}
                    </Text>
                  </InlineStack>
                </IndexTable.Cell>
                <IndexTable.Cell>
                  <Text as="span" variant="bodySm">
                    —
                  </Text>
                </IndexTable.Cell>
                <IndexTable.Cell>
                  <ConfidenceMeter value={0} />
                </IndexTable.Cell>
                <IndexTable.Cell>
                  <Text as="span" variant="bodySm" tone="subdued">
                    {fmtDate(exp.startedAt ?? exp.createdAt)}
                  </Text>
                </IndexTable.Cell>
                <IndexTable.Cell>
                  <StatusBadge status={exp.status} />
                </IndexTable.Cell>
              </IndexTable.Row>
            ))}
          </IndexTable>
        </Card>

      </BlockStack>
    </Page>
  );
}

function HeroStat({ label, value }: { label: string; value: number }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span style={{ fontSize: 22, fontWeight: 700, letterSpacing: -0.5 }}>
        {value}
      </span>
      <span
        style={{
          fontSize: 11,
          color: "rgba(255,255,255,0.75)",
          textTransform: "uppercase",
          letterSpacing: 0.5,
          fontWeight: 500,
        }}
      >
        {label}
      </span>
    </div>
  );
}

type QuickAction = {
  title: string;
  description: string;
  path: string;
  icon: typeof PlusIcon;
  iconBg: string;
  iconColor: string;
};

const QUICK_ACTIONS: QuickAction[] = [
  {
    title: "New Experiment",
    description:
      "Create an A/B test on pricing, shipping, theme, cart or checkout.",
    path: "/app/experiments/new",
    icon: PlusIcon,
    iconBg: "#ccfbf1",
    iconColor: "#0d9488",
  },
  {
    title: "View Experiments",
    description: "Open the full list of running, draft, and archived tests.",
    path: "/app/experiments",
    icon: ViewIcon,
    iconBg: "#dbeafe",
    iconColor: "#2563eb",
  },
  {
    title: "Analytics",
    description: "Revenue uplift, confidence, and per-variant reports.",
    path: "/app/analytics",
    icon: ChartVerticalIcon,
    iconBg: "#d1fae5",
    iconColor: "#059669",
  },
  {
    title: "Audience",
    description: "Visitor segments, countries, devices and traffic sources.",
    path: "/app/audience",
    icon: PersonIcon,
    iconBg: "#fef3c7",
    iconColor: "#d97706",
  },
  {
    title: "Billing",
    description: "Switch plans, see usage limits, and manage your subscription.",
    path: "/app/billing",
    icon: CreditCardIcon,
    iconBg: "#ede9fe",
    iconColor: "#7c3aed",
  },
  {
    title: "Settings",
    description: "Timezone, data retention, consent and attribution window.",
    path: "/app/settings",
    icon: SettingsIcon,
    iconBg: "#e0f2fe",
    iconColor: "#0284c7",
  },
];

function QuickActionGrid({ onOpen }: { onOpen: (path: string) => void }) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
        gap: 16,
      }}
    >
      {QUICK_ACTIONS.map((a) => (
        <button
          key={a.title}
          type="button"
          onClick={() => onOpen(a.path)}
          style={{
            all: "unset",
            display: "block",
            cursor: "pointer",
            background: "white",
            borderRadius: 12,
            padding: 20,
            border: "1px solid var(--p-color-border, #e3e3e3)",
            boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
            transition:
              "transform 120ms ease, box-shadow 160ms ease, border-color 160ms ease",
          }}
          onMouseEnter={(e) => {
            const el = e.currentTarget;
            el.style.transform = "translateY(-2px)";
            el.style.boxShadow = "0 8px 20px rgba(13, 148, 136, 0.10)";
            el.style.borderColor = "#99f6e4";
          }}
          onMouseLeave={(e) => {
            const el = e.currentTarget;
            el.style.transform = "translateY(0)";
            el.style.boxShadow = "0 1px 2px rgba(0,0,0,0.04)";
            el.style.borderColor = "var(--p-color-border, #e3e3e3)";
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div
              style={{
                width: 38,
                height: 38,
                borderRadius: 10,
                background: a.iconBg,
                color: a.iconColor,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <div style={{ width: 20, height: 20 }}>
                <Icon source={a.icon} />
              </div>
            </div>
            <div
              style={{
                fontSize: 15,
                fontWeight: 600,
                color: "#111827",
                lineHeight: 1.3,
              }}
            >
              {a.title}
            </div>
            <div
              style={{
                fontSize: 13,
                color: "#6b7280",
                lineHeight: 1.5,
                minHeight: 38,
              }}
            >
              {a.description}
            </div>
            <div
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: "#0d9488",
                marginTop: 2,
              }}
            >
              Open →
            </div>
          </div>
        </button>
      ))}
    </div>
  );
}

function ConfidenceMeter({ value }: { value: number }) {
  if (value <= 0) {
    return (
      <Text as="span" variant="bodySm" tone="subdued">
        —
      </Text>
    );
  }
  const pct = Math.round(value * 100);
  const dots = 10;
  const filled = Math.round((value * dots));
  return (
    <InlineStack gap="150" blockAlign="center">
      <Text as="span" variant="bodySm" fontWeight="semibold">
        {pct}%
      </Text>
      <div style={{ display: "flex", gap: 2 }}>
        {Array.from({ length: dots }).map((_, i) => (
          <div
            key={i}
            style={{
              width: 6,
              height: 6,
              borderRadius: "50%",
              background:
                i < filled ? "#059669" : "var(--p-color-bg-fill-tertiary)",
            }}
          />
        ))}
      </div>
    </InlineStack>
  );
}

