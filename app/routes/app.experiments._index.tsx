import { useMemo, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { useFetcher, useLoaderData, useNavigate } from "@remix-run/react";
import {
  Badge,
  BlockStack,
  Box,
  Card,
  EmptyState,
  IndexTable,
  InlineStack,
  Modal,
  Page,
  Tabs,
  Text,
  TextField,
  useBreakpoints,
  useIndexResourceState,
} from "@shopify/polaris";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { cached, invalidate } from "../lib/server-cache";
import { StatusBadge } from "../components/StatusBadge";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const { experiments } = await cached(
    `exp-list:${session.shop}`,
    15_000,
    async () => {
      const experiments = await prisma.experiment.findMany({
        where: { shopDomain: session.shop },
        orderBy: { updatedAt: "desc" },
        include: { variants: true },
      });
      return { experiments };
    },
  );
  return { experiments };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("_action") || "");
  if (intent !== "delete") {
    return json({ error: "unknown action" }, { status: 400 });
  }
  // Accept either a single `id` or a JSON array `ids` (bulk delete from selection).
  let ids: string[] = [];
  const rawIds = String(form.get("ids") || "");
  if (rawIds) {
    try {
      const parsed = JSON.parse(rawIds);
      if (Array.isArray(parsed)) ids = parsed.map(String).filter(Boolean);
    } catch {
      /* fall through to single id */
    }
  }
  if (ids.length === 0) {
    const id = String(form.get("id") || "");
    if (id) ids = [id];
  }
  if (ids.length === 0) return json({ error: "id required" }, { status: 400 });

  // Shop-scoped delete so a merchant can only delete their own experiments.
  // Cascading relations in schema remove Variants/Assignments/Events/OrderAttributions.
  const result = await prisma.experiment.deleteMany({
    where: { id: { in: ids }, shopDomain: session.shop },
  });
  if (result.count === 0) {
    return json({ error: "not found" }, { status: 404 });
  }
  invalidate(`exp-list:${session.shop}`);
  invalidate(`dash:${session.shop}`);
  return json({ ok: true, deleted: result.count });
};

const TYPE_LABEL: Record<string, string> = {
  product_page: "Content Edits",
  landing_page: "Split URL",
  theme: "Theme Change",
  pricing: "Pricing",
  discount: "Discount",
  shipping: "Shipping Rates",
  cart: "Cart Experience",
  checkout: "Checkout Flow",
};

const TYPE_ICON: Record<string, string> = {
  product_page: "✎",
  landing_page: "↗",
  theme: "🎨",
  pricing: "$",
  discount: "%",
  shipping: "📦",
  cart: "🛒",
  checkout: "✓",
};

function relativeDate(iso: string | Date) {
  const d = new Date(iso);
  const diffMs = Date.now() - d.getTime();
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hr ago`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day} day${day === 1 ? "" : "s"} ago`;
  if (day < 30) return `${Math.floor(day / 7)}w ago`;
  return d.toLocaleDateString();
}

const STATUS_TABS = [
  { id: "all", label: "All", match: () => true },
  { id: "running", label: "Running", match: (s: string) => s === "running" },
  { id: "draft", label: "Draft", match: (s: string) => s === "draft" || s === "scheduled" },
  { id: "paused", label: "Paused", match: (s: string) => s === "paused" },
  { id: "completed", label: "Completed", match: (s: string) => s === "completed" },
];

export default function ExperimentsIndex() {
  const { experiments } = useLoaderData<typeof loader>();
  const { smUp } = useBreakpoints();
  const navigate = useNavigate();
  const [tab, setTab] = useState(0);
  const [search, setSearch] = useState("");
  const deleteFetcher = useFetcher<typeof action>();
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);

  const counts = useMemo(() => {
    return STATUS_TABS.map((t) => experiments.filter((e) => t.match(e.status)).length);
  }, [experiments]);

  // Always show every status tab so Running/Paused/Archived are discoverable
  // even before any experiment is in that state.
  const visibleTabs = STATUS_TABS;
  const activeTab = Math.min(tab, visibleTabs.length - 1);

  const filtered = useMemo(() => {
    const match = visibleTabs[activeTab].match;
    const q = search.trim().toLowerCase();
    return experiments
      .filter((e) => match(e.status))
      .filter((e) => (q ? e.name.toLowerCase().includes(q) : true));
  }, [experiments, visibleTabs, activeTab, search]);

  // Row selection — Polaris handles the "N selected / Delete" bar automatically
  // via `promotedBulkActions` once any row is checked.
  const {
    selectedResources,
    allResourcesSelected,
    handleSelectionChange,
    clearSelection,
  } = useIndexResourceState(filtered as unknown as { [key: string]: unknown }[], {
    resourceIDResolver: (e) => (e as { id: string }).id,
  });

  const runningCount = counts[STATUS_TABS.findIndex((t) => t.id === "running")];
  const completedCount = counts[STATUS_TABS.findIndex((t) => t.id === "completed")];

  if (experiments.length === 0) {
    return (
      <Page fullWidth>
        <BlockStack gap="500">
          <ExperimentsHero
            total={0}
            running={0}
            completed={0}
            onCreate={() => navigate("/app/experiments/new")}
          />
          <Card>
            <EmptyState
              heading="No experiments yet"
              action={{ content: "Create experiment", url: "/app/experiments/new" }}
              image=""
            >
              <p>Create your first experiment to begin testing.</p>
            </EmptyState>
          </Card>
        </BlockStack>
      </Page>
    );
  }

  return (
    <Page fullWidth>
      <BlockStack gap="500">
        <ExperimentsHero
          total={experiments.length}
          running={runningCount}
          completed={completedCount}
          onCreate={() => navigate("/app/experiments/new")}
        />

        <Card padding="0">
          <Box padding="300" borderColor="border" borderBlockEndWidth="025">
            <InlineStack align="space-between" blockAlign="center" gap="300">
              <Box minWidth="260px">
                <TextField
                  label="Search"
                  labelHidden
                  value={search}
                  onChange={setSearch}
                  placeholder="Search experiments by name"
                  autoComplete="off"
                  clearButton
                  onClearButtonClick={() => setSearch("")}
                />
              </Box>
            </InlineStack>
          </Box>

          <Tabs
            tabs={visibleTabs.map((t) => {
              const originalIdx = STATUS_TABS.indexOf(t);
              const count = counts[originalIdx];
              return {
                id: t.id,
                content: `${t.label}${count && t.id !== "all" ? ` (${count})` : t.id === "all" ? ` (${count})` : ""}`,
              };
            })}
            selected={activeTab}
            onSelect={setTab}
          />

          <IndexTable
            condensed={!smUp}
            resourceName={{ singular: "experiment", plural: "experiments" }}
            itemCount={filtered.length}
            headings={[
              { title: "Name" },
              { title: "Type" },
              { title: "Status" },
              { title: "Groups" },
              { title: "Traffic" },
              { title: "Updated" },
            ]}
            selectedItemsCount={
              allResourcesSelected ? "All" : selectedResources.length
            }
            onSelectionChange={handleSelectionChange}
            promotedBulkActions={[
              {
                content: "Delete",
                onAction: () => setConfirmBulkDelete(true),
              },
            ]}
            emptyState={
              <Box padding="500">
                <Text as="p" alignment="center" tone="subdued">
                  No experiments match the current filter.
                </Text>
              </Box>
            }
          >
            {filtered.map((e, i) => {
              const label = TYPE_LABEL[e.type] ?? e.type;
              const icon = TYPE_ICON[e.type] ?? "·";
              return (
                <IndexTable.Row
                  id={e.id}
                  key={e.id}
                  position={i}
                  selected={selectedResources.includes(e.id)}
                  onClick={() => navigate(`/app/experiments/${e.id}`)}
                >
                  <IndexTable.Cell flush>
                    {e.description ? (
                      <BlockStack gap="050">
                        <Text as="span" fontWeight="semibold">
                          {e.name}
                        </Text>
                        <Text as="p" variant="bodySm" tone="subdued" truncate>
                          {e.description}
                        </Text>
                      </BlockStack>
                    ) : (
                      <Text as="span" fontWeight="semibold">
                        {e.name}
                      </Text>
                    )}
                  </IndexTable.Cell>
                  <IndexTable.Cell>
                    <InlineStack gap="150" blockAlign="center">
                      <div
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: 6,
                          background: "var(--p-color-bg-surface-secondary)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          fontSize: 13,
                        }}
                        aria-hidden
                      >
                        {icon}
                      </div>
                      <Text as="span" variant="bodySm">
                        {label}
                      </Text>
                    </InlineStack>
                  </IndexTable.Cell>
                  <IndexTable.Cell>
                    <StatusBadge status={e.status} />
                  </IndexTable.Cell>
                  <IndexTable.Cell>
                    <Text as="span" variant="bodySm">
                      {e.variants.length}
                    </Text>
                  </IndexTable.Cell>
                  <IndexTable.Cell>
                    <Badge tone={e.trafficAllocation >= 100 ? "success" : undefined}>
                      {`${e.trafficAllocation}%`}
                    </Badge>
                  </IndexTable.Cell>
                  <IndexTable.Cell>
                    <Text as="span" variant="bodySm" tone="subdued">
                      {relativeDate(e.updatedAt)}
                    </Text>
                  </IndexTable.Cell>
                </IndexTable.Row>
              );
            })}
          </IndexTable>
        </Card>
      </BlockStack>

      {confirmBulkDelete ? (
        <Modal
          open
          onClose={() => setConfirmBulkDelete(false)}
          title={
            selectedResources.length === 1
              ? "Delete experiment?"
              : `Delete ${selectedResources.length} experiments?`
          }
          primaryAction={{
            content: deleteFetcher.state !== "idle" ? "Deleting…" : "Delete",
            destructive: true,
            loading: deleteFetcher.state !== "idle",
            onAction: () => {
              const fd = new FormData();
              fd.set("_action", "delete");
              fd.set("ids", JSON.stringify(selectedResources));
              deleteFetcher.submit(fd, { method: "post" });
              setConfirmBulkDelete(false);
              clearSelection();
            },
          }}
          secondaryActions={[
            { content: "Cancel", onAction: () => setConfirmBulkDelete(false) },
          ]}
        >
          <Modal.Section>
            <Text as="p" variant="bodyMd">
              This removes the selected experiment
              {selectedResources.length === 1 ? "" : "s"}, along with every
              variant, assignment, and tracked event. This cannot be undone.
            </Text>
          </Modal.Section>
        </Modal>
      ) : null}
    </Page>
  );
}

function ExperimentsHero({
  total,
  running,
  completed,
  onCreate,
}: {
  total: number;
  running: number;
  completed: number;
  onCreate: () => void;
}) {
  return (
    <div
      style={{
        background: "linear-gradient(135deg, #0b3b36 0%, #0d9488 55%, #10b981 100%)",
        borderRadius: 16,
        padding: "28px 32px",
        color: "white",
        position: "relative",
        overflow: "hidden",
        boxShadow: "0 10px 30px rgba(13, 148, 136, 0.18)",
      }}
    >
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
            <span aria-hidden>✦</span> Experiments
          </span>
          <h1
            style={{
              margin: 0,
              fontSize: 30,
              fontWeight: 700,
              letterSpacing: -0.5,
              lineHeight: 1.15,
            }}
          >
            All your A/B tests
          </h1>
          <p
            style={{
              margin: 0,
              fontSize: 14,
              lineHeight: 1.5,
              color: "rgba(255,255,255,0.85)",
              maxWidth: 520,
            }}
          >
            Launch, pause, and review every test from one place. Track revenue
            uplift and pick your winners.
          </p>
          <div
            style={{
              display: "flex",
              gap: 24,
              marginTop: 14,
              flexWrap: "wrap",
            }}
          >
            <HeroStat label="Total" value={total} />
            <HeroStat label="Running" value={running} />
            <HeroStat label="Completed" value={completed} />
          </div>
        </BlockStack>
        <button
          type="button"
          onClick={onCreate}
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
          New experiment
        </button>
      </InlineStack>
    </div>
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
