// Traffic Allocation Manager for ConvertLab.
//
// Two axes of control, modelled on ABTasty's "Traffic allocation" screen:
//   1. Campaign inclusion (the experiment's trafficAllocation %, 0–100) — what
//      share of eligible visitors enter the test at all. Drives the ramp-up
//      control (10% → 25% → 50% → 100%).
//   2. Variant split (each variant's weight, all summing to 100) — how the
//      included traffic divides across the control ("Original version") and the
//      test variations.
//
// The split sliders auto-rebalance so the weights always total 100, and a live
// pie chart mirrors the result. Used on the New Experiment form (no Save — it
// edits form state in place) and on the experiment detail page (with Save).

import {
  Badge,
  BlockStack,
  Box,
  Button,
  Card,
  InlineStack,
  Text,
} from "@shopify/polaris";
import { GROUP_COLORS, type Group } from "./TestGroupsBar";

/**
 * Set one group's weight to `rawWeight` and proportionally rebalance the others
 * so every weight stays a whole number and the total is exactly 100.
 */
export function rebalanceWeights(
  groups: Group[],
  key: string,
  rawWeight: number,
): Group[] {
  const target = Math.max(0, Math.min(100, Math.round(rawWeight)));
  const others = groups.filter((g) => g.key !== key);
  if (others.length === 0) return groups.map((g) => ({ ...g, weight: 100 }));

  const remaining = 100 - target;
  const othersSum = others.reduce((s, g) => s + g.weight, 0);
  const result = groups.map((g) => {
    if (g.key === key) return { ...g, weight: target };
    const w =
      othersSum <= 0
        ? Math.round(remaining / others.length)
        : Math.round((g.weight / othersSum) * remaining);
    return { ...g, weight: Math.max(0, w) };
  });

  // Fix rounding drift by nudging the heaviest *other* group so the sum is 100.
  const sum = result.reduce((s, g) => s + g.weight, 0);
  if (sum !== 100) {
    let idx = -1;
    let best = -Infinity;
    result.forEach((g, i) => {
      if (g.key !== key && g.weight > best) {
        best = g.weight;
        idx = i;
      }
    });
    if (idx !== -1) {
      result[idx] = {
        ...result[idx],
        weight: Math.max(0, result[idx].weight + (100 - sum)),
      };
    }
  }
  return result;
}

const RAMP_STEPS = [10, 25, 50, 100];

function Slider({
  value,
  onChange,
  color,
}: {
  value: number;
  onChange: (v: number) => void;
  color: string;
}) {
  return (
    <input
      type="range"
      min={0}
      max={100}
      step={1}
      value={value}
      onChange={(e) => onChange(Number(e.currentTarget.value))}
      style={{
        width: "100%",
        accentColor: color,
        cursor: "pointer",
      }}
      aria-label="Traffic weight"
    />
  );
}

function SliderRow({
  label,
  dotColor,
  value,
  onChange,
}: {
  label: string;
  dotColor?: string;
  value: number;
  onChange: (v: number) => void;
}) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "140px 1fr 48px",
        alignItems: "center",
        gap: 12,
      }}
    >
      <InlineStack gap="150" blockAlign="center" wrap={false}>
        {dotColor ? (
          <span
            style={{
              width: 10,
              height: 10,
              borderRadius: 3,
              background: dotColor,
              flexShrink: 0,
            }}
          />
        ) : null}
        <Text as="span" variant="bodySm">
          {label}
        </Text>
      </InlineStack>
      <Slider value={value} onChange={onChange} color={dotColor ?? "#2563eb"} />
      <Text as="span" variant="bodySm" fontWeight="semibold" alignment="end">
        {Math.round(value)}%
      </Text>
    </div>
  );
}

/** Pure-CSS conic-gradient pie with a legend. */
function TrafficPie({
  slices,
}: {
  slices: Array<{ label: string; weight: number; color: string }>;
}) {
  const total = slices.reduce((s, x) => s + x.weight, 0) || 1;
  let acc = 0;
  const stops = slices
    .map((s) => {
      const start = (acc / total) * 100;
      acc += s.weight;
      const end = (acc / total) * 100;
      return `${s.color} ${start}% ${end}%`;
    })
    .join(", ");

  return (
    <BlockStack gap="400" inlineAlign="center">
      <div
        style={{
          width: 180,
          height: 180,
          borderRadius: "50%",
          background: `conic-gradient(${stops})`,
          boxShadow: "0 1px 4px rgba(0,0,0,0.12)",
        }}
        role="img"
        aria-label="Traffic split pie chart"
      />
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "6px 16px",
          justifyContent: "center",
        }}
      >
        {slices.map((s) => (
          <InlineStack key={s.label} gap="150" blockAlign="center" wrap={false}>
            <span
              style={{
                width: 10,
                height: 10,
                borderRadius: "50%",
                background: s.color,
                flexShrink: 0,
              }}
            />
            <Text as="span" variant="bodySm">
              {s.label} {Math.round(s.weight)}%
            </Text>
          </InlineStack>
        ))}
      </div>
    </BlockStack>
  );
}

export function TrafficAllocationManager({
  groups,
  onGroupsChange,
  trafficAllocation,
  onTrafficAllocationChange,
  onReset,
  onSave,
  saving,
  dirty,
}: {
  groups: Group[];
  onGroupsChange: (groups: Group[]) => void;
  /** Campaign inclusion %, 0–100 (the experiment's trafficAllocation). */
  trafficAllocation: number;
  onTrafficAllocationChange: (n: number) => void;
  onReset: () => void;
  /** Provide to render a Save button (detail page). Omit on the create form. */
  onSave?: () => void;
  saving?: boolean;
  dirty?: boolean;
}) {
  const control = groups.find((g) => g.isControl) ?? groups[0];
  const controlKey = control?.key ?? "control";
  const controlWeight = control?.weight ?? 0;
  const variations = groups.filter((g) => !g.isControl);
  const variationsSum = variations.reduce((s, g) => s + g.weight, 0);

  const colorFor = (key: string) => {
    const idx = groups.findIndex((g) => g.key === key);
    return GROUP_COLORS[idx % GROUP_COLORS.length];
  };

  function setControlWeight(v: number) {
    onGroupsChange(rebalanceWeights(groups, controlKey, v));
  }
  function setVariationsTotal(v: number) {
    // Variations get `v`; control takes the rest. Equivalent to pinning control.
    onGroupsChange(rebalanceWeights(groups, controlKey, 100 - v));
  }
  function setVariationWeight(key: string, v: number) {
    onGroupsChange(rebalanceWeights(groups, key, v));
  }

  const pieSlices = groups.map((g) => ({
    label: g.isControl ? "Original" : g.name,
    weight: g.weight,
    color: colorFor(g.key),
  }));

  return (
    <Card>
      <BlockStack gap="400">
        <InlineStack align="space-between" blockAlign="start" gap="300" wrap={false}>
          <BlockStack gap="050">
            <InlineStack gap="200" blockAlign="center">
              <Text as="h2" variant="headingMd">
                Traffic allocation
              </Text>
              <Badge tone="info">Optional</Badge>
            </InlineStack>
            <Text as="p" variant="bodySm" tone="subdued">
              Split the traffic within the test and choose what share of visitors
              to include in your campaign.
            </Text>
          </BlockStack>
          <InlineStack gap="200" blockAlign="center" wrap={false}>
            <Button onClick={onReset} disabled={saving}>
              Reset
            </Button>
            {onSave ? (
              <Button
                variant="primary"
                onClick={onSave}
                loading={saving}
                disabled={!dirty}
              >
                Save
              </Button>
            ) : null}
          </InlineStack>
        </InlineStack>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(0, 1.4fr) minmax(220px, 1fr)",
            gap: 24,
            alignItems: "start",
          }}
        >
          <BlockStack gap="400">
            {/* Global traffic */}
            <BlockStack gap="200">
              <Text as="h3" variant="headingSm">
                Global traffic
              </Text>
              <SliderRow
                label="Traffic sent to variations"
                value={variationsSum}
                onChange={setVariationsTotal}
              />
              <SliderRow
                label="Original version"
                dotColor={colorFor(controlKey)}
                value={controlWeight}
                onChange={setControlWeight}
              />
            </BlockStack>

            {/* Variations traffic */}
            {variations.length > 0 ? (
              <BlockStack gap="200">
                <Text as="h3" variant="headingSm">
                  Variations traffic
                </Text>
                {variations.map((g) => (
                  <SliderRow
                    key={g.key}
                    label={g.name}
                    dotColor={colorFor(g.key)}
                    value={g.weight}
                    onChange={(v) => setVariationWeight(g.key, v)}
                  />
                ))}
              </BlockStack>
            ) : null}

            {/* Ramp-up */}
            <BlockStack gap="150">
              <InlineStack gap="200" blockAlign="center">
                <Text as="h3" variant="headingSm">
                  Traffic ramp-up
                </Text>
                <Text as="span" variant="bodySm" tone="subdued">
                  Including {Math.round(trafficAllocation)}% of eligible visitors
                </Text>
              </InlineStack>
              <Text as="p" variant="bodySm" tone="subdued">
                Start small and increase exposure as you gain confidence.
              </Text>
              <InlineStack gap="150" wrap>
                {RAMP_STEPS.map((step) => {
                  const active = Math.round(trafficAllocation) === step;
                  return (
                    <button
                      key={step}
                      type="button"
                      onClick={() => onTrafficAllocationChange(step)}
                      style={{
                        padding: "6px 16px",
                        borderRadius: 999,
                        border: active
                          ? "1px solid #2563eb"
                          : "1px solid var(--p-color-border)",
                        background: active ? "#2563eb" : "white",
                        color: active ? "white" : "var(--p-color-text)",
                        fontSize: 13,
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      {step}%
                    </button>
                  );
                })}
              </InlineStack>
              <Box paddingBlockStart="100">
                <SliderRow
                  label="Custom %"
                  value={trafficAllocation}
                  onChange={(v) => onTrafficAllocationChange(Math.max(1, v))}
                />
              </Box>
            </BlockStack>
          </BlockStack>

          <Box
            background="bg-surface-secondary"
            borderRadius="300"
            padding="400"
          >
            <TrafficPie slices={pieSlices} />
          </Box>
        </div>
      </BlockStack>
    </Card>
  );
}
