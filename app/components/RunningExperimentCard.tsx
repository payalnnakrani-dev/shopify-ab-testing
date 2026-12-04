import { Link } from "@remix-run/react";
import { Badge, BlockStack, Box, InlineStack, ProgressBar, Text } from "@shopify/polaris";
import { StatusBadge } from "./StatusBadge";

interface RunningExperimentCardProps {
  id: string;
  name: string;
  type: string;
  status: string;
  daysRunning: number;
  totalVisitors: number;
  controlKey: string | null;
  leaderKey: string | null;
  liftVsControl: number | null;
  isSignificant: boolean;
  minSampleSize?: number;
}

const TYPE_LABEL: Record<string, string> = {
  pricing: "Pricing",
  product_page: "Product page",
  landing_page: "Landing page",
  theme: "Theme",
  discount: "Discount",
  shipping: "Shipping",
  cart: "Cart",
  checkout: "Checkout",
};

export function RunningExperimentCard({
  id,
  name,
  type,
  status,
  daysRunning,
  totalVisitors,
  controlKey,
  leaderKey,
  liftVsControl,
  isSignificant,
  minSampleSize = 1000,
}: RunningExperimentCardProps) {
  const progressPct = Math.min(100, Math.round((totalVisitors / minSampleSize) * 100));
  const liftText =
    liftVsControl === null
      ? "No data yet"
      : `${liftVsControl > 0 ? "+" : ""}${(liftVsControl * 100).toFixed(1)}% vs ${controlKey ?? "control"}`;
  const liftTone: "success" | "critical" | "subdued" =
    liftVsControl === null
      ? "subdued"
      : liftVsControl > 0
      ? "success"
      : liftVsControl < 0
      ? "critical"
      : "subdued";

  return (
    <Link
      to={`/app/experiments/${id}`}
      style={{ textDecoration: "none", color: "inherit", display: "block" }}
    >
      <Box
        padding="400"
        background="bg-surface"
        borderWidth="025"
        borderColor="border"
        borderRadius="300"
      >
        <BlockStack gap="300">
          <InlineStack align="space-between" blockAlign="start" wrap={false} gap="400">
            <BlockStack gap="100">
              <InlineStack gap="200" blockAlign="center">
                <Text as="h3" variant="headingMd">
                  {name}
                </Text>
                <StatusBadge status={status} />
                {isSignificant ? <Badge tone="success">Winner</Badge> : null}
              </InlineStack>
              <Text as="p" variant="bodySm" tone="subdued">
                {TYPE_LABEL[type] ?? type} · {daysRunning} day{daysRunning === 1 ? "" : "s"} running · {totalVisitors.toLocaleString()} visitors
              </Text>
            </BlockStack>
            <BlockStack gap="050" align="end">
              <Text as="p" variant="bodySm" tone="subdued">
                Current leader {leaderKey ? `(${leaderKey})` : ""}
              </Text>
              <Text as="p" variant="headingLg" tone={liftTone}>
                {liftText}
              </Text>
            </BlockStack>
          </InlineStack>
          <BlockStack gap="100">
            <InlineStack align="space-between">
              <Text as="p" variant="bodySm" tone="subdued">
                Sample size progress
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                {totalVisitors.toLocaleString()} / {minSampleSize.toLocaleString()}
              </Text>
            </InlineStack>
            <ProgressBar progress={progressPct} size="small" tone={isSignificant ? "success" : "primary"} />
          </BlockStack>
        </BlockStack>
      </Box>
    </Link>
  );
}
