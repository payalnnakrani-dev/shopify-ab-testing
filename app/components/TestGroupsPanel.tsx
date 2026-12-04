import { useState } from "react";
import { Form } from "@remix-run/react";
import {
  Badge,
  BlockStack,
  Box,
  Button,
  Card,
  InlineStack,
  RangeSlider,
  Text,
  TextField,
} from "@shopify/polaris";

interface Variant {
  id: string;
  key: string;
  name: string;
  isControl: boolean;
  weight: number;
}

interface Props {
  variants: Variant[];
  canEdit: boolean;
}

const GROUP_COLORS = ["#2563eb", "#059669", "#d97706", "#db2777", "#7c3aed"];

export function TestGroupsPanel({ variants, canEdit }: Props) {
  const [groups, setGroups] = useState(
    variants.map((v) => ({ id: v.id, key: v.key, name: v.name, isControl: v.isControl, weight: v.weight })),
  );
  const [dirty, setDirty] = useState(false);

  function setWeight(idx: number, value: number) {
    // Rebalance proportionally among the other groups so total stays 100.
    const next = [...groups];
    const prev = next[idx].weight;
    const delta = value - prev;
    next[idx].weight = value;
    const othersTotal = next.reduce((sum, g, i) => (i === idx ? sum : sum + g.weight), 0);
    if (othersTotal > 0) {
      for (let i = 0; i < next.length; i++) {
        if (i === idx) continue;
        const share = next[i].weight / othersTotal;
        next[i].weight = Math.max(0, Math.round(next[i].weight - delta * share));
      }
      // Fix rounding drift
      const total = next.reduce((s, g) => s + g.weight, 0);
      const diff = 100 - total;
      if (diff !== 0) {
        const firstOther = next.findIndex((_, i) => i !== idx);
        if (firstOther >= 0) next[firstOther].weight = Math.max(0, next[firstOther].weight + diff);
      }
    }
    setGroups(next);
    setDirty(true);
  }

  function setName(idx: number, name: string) {
    const next = [...groups];
    next[idx].name = name;
    setGroups(next);
    setDirty(true);
  }

  function addGroup() {
    if (groups.length >= 5) return;
    const letter = String.fromCharCode("a".charCodeAt(0) + groups.filter((g) => !g.isControl).length);
    const even = Math.floor(100 / (groups.length + 1));
    const next = groups.map((g) => ({ ...g, weight: even }));
    next.push({
      id: `new-${Date.now()}`,
      key: letter,
      name: `New Group ${groups.length}`,
      isControl: false,
      weight: 100 - even * groups.length,
    });
    setGroups(next);
    setDirty(true);
  }

  function removeGroup(idx: number) {
    if (groups.length <= 2) return;
    if (groups[idx].isControl) return;
    const next = groups.filter((_, i) => i !== idx);
    const even = Math.floor(100 / next.length);
    const rebalanced = next.map((g, i) => ({
      ...g,
      weight: i === next.length - 1 ? 100 - even * (next.length - 1) : even,
    }));
    setGroups(rebalanced);
    setDirty(true);
  }

  // Build the horizontal stacked segment bar
  let offset = 0;
  const segments = groups.map((g, i) => {
    const seg = { color: GROUP_COLORS[i % GROUP_COLORS.length], left: offset, width: g.weight };
    offset += g.weight;
    return seg;
  });

  return (
    <Card>
      <BlockStack gap="500">
        <InlineStack align="space-between" blockAlign="center">
          <BlockStack gap="100">
            <Text as="h2" variant="headingMd">
              Test Groups
            </Text>
            <Text as="p" variant="bodySm" tone="subdued">
              Add up to 5 test groups, naming each one, and allocate a percent of traffic to each.
            </Text>
          </BlockStack>
          {canEdit ? (
            <Button onClick={addGroup} disabled={groups.length >= 5}>
              + Add group
            </Button>
          ) : null}
        </InlineStack>

        {/* Circle allocations */}
        <InlineStack gap="500" align="center" blockAlign="center" wrap>
          {groups.map((g, i) => {
            const color = GROUP_COLORS[i % GROUP_COLORS.length];
            return (
              <BlockStack key={g.key} gap="200" inlineAlign="center">
                <Text as="p" variant="bodyMd" fontWeight="semibold" alignment="center">
                  {g.name}
                </Text>
                <div
                  style={{
                    width: 140,
                    height: 140,
                    borderRadius: "50%",
                    border: `6px solid ${color}`,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexDirection: "column",
                    background: "#fff",
                  }}
                >
                  <div style={{ fontSize: 38, fontWeight: 700, color }}>{g.weight}%</div>
                  <div style={{ fontSize: 13, color: "var(--p-color-text-subdued)" }}>
                    {g.isControl ? "Control" : "Variant"}
                  </div>
                </div>
                {canEdit && !g.isControl && groups.length > 2 ? (
                  <Button variant="plain" tone="critical" onClick={() => removeGroup(i)}>
                    Remove
                  </Button>
                ) : null}
              </BlockStack>
            );
          })}
        </InlineStack>

        {/* Stacked segment bar */}
        <Box>
          <div
            style={{
              position: "relative",
              height: 10,
              borderRadius: 999,
              background: "#eee",
              overflow: "hidden",
              marginBottom: 12,
            }}
          >
            {segments.map((s, i) => (
              <div
                key={i}
                style={{
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  left: `${s.left}%`,
                  width: `${s.width}%`,
                  background: s.color,
                }}
              />
            ))}
          </div>
          <InlineStack align="space-between">
            {groups.map((g, i) => (
              <Text
                key={g.key}
                as="span"
                variant="bodySm"
                tone="subdued"
              >
                <span style={{ color: GROUP_COLORS[i % GROUP_COLORS.length] }}>{g.name}</span>
              </Text>
            ))}
          </InlineStack>
        </Box>

        {/* Per-group editors */}
        {canEdit ? (
          <BlockStack gap="300">
            {groups.map((g, i) => (
              <Box
                key={g.key}
                padding="300"
                borderWidth="025"
                borderColor="border"
                borderRadius="200"
              >
                <BlockStack gap="300">
                  <InlineStack gap="300" blockAlign="center">
                    <div
                      style={{
                        width: 12,
                        height: 12,
                        borderRadius: "50%",
                        background: GROUP_COLORS[i % GROUP_COLORS.length],
                      }}
                    />
                    <TextField
                      label=""
                      labelHidden
                      value={g.name}
                      onChange={(v) => setName(i, v)}
                      autoComplete="off"
                    />
                    {g.isControl ? <Badge tone="info">Control</Badge> : null}
                  </InlineStack>
                  <RangeSlider
                    label={`${g.name} allocation`}
                    labelHidden
                    value={g.weight}
                    min={0}
                    max={100}
                    onChange={(v) => setWeight(i, Array.isArray(v) ? v[0] : v)}
                    output
                  />
                </BlockStack>
              </Box>
            ))}
          </BlockStack>
        ) : null}

        {canEdit ? (
          <Form method="post">
            <input type="hidden" name="intent" value="update-groups" />
            <input type="hidden" name="groups" value={JSON.stringify(groups)} />
            <InlineStack align="end">
              <Button submit variant="primary" disabled={!dirty}>
                Save test groups
              </Button>
            </InlineStack>
          </Form>
        ) : null}
      </BlockStack>
    </Card>
  );
}
