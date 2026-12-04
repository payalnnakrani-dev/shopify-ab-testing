import { BlockStack, Box, Card, InlineStack, Text } from "@shopify/polaris";

interface MetricTileProps {
  label: string;
  value: string;
  sublabel?: string;
  trend?: { direction: "up" | "down" | "flat"; text: string };
}

export function MetricTile({ label, value, sublabel, trend }: MetricTileProps) {
  const trendColor =
    trend?.direction === "up"
      ? "success"
      : trend?.direction === "down"
      ? "critical"
      : "subdued";
  return (
    <Card>
      <BlockStack gap="200">
        <Text as="p" variant="bodySm" tone="subdued">
          {label}
        </Text>
        <Text as="p" variant="heading2xl">
          {value}
        </Text>
        <InlineStack gap="200">
          {sublabel ? (
            <Text as="p" variant="bodySm" tone="subdued">
              {sublabel}
            </Text>
          ) : null}
          {trend ? (
            <Box>
              <Text as="span" variant="bodySm" tone={trendColor as any}>
                {trend.direction === "up" ? "▲ " : trend.direction === "down" ? "▼ " : "— "}
                {trend.text}
              </Text>
            </Box>
          ) : null}
        </InlineStack>
      </BlockStack>
    </Card>
  );
}
