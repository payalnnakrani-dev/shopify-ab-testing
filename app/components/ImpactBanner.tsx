import { BlockStack, Box, Card, InlineStack, Text } from "@shopify/polaris";

interface ImpactBannerProps {
  impactCents: number;
  attributedRevenueCents: number;
  activeExperiments: number;
  windowDays: number;
  currency: string;
}

function money(cents: number, currency: string) {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      maximumFractionDigits: 0,
    }).format(cents / 100);
  } catch {
    return `${currency} ${(cents / 100).toFixed(0)}`;
  }
}

export function ImpactBanner({
  impactCents,
  attributedRevenueCents,
  activeExperiments,
  windowDays,
  currency,
}: ImpactBannerProps) {
  const headline = impactCents > 0 ? money(impactCents, currency) : "—";
  const supporting =
    impactCents > 0
      ? `Incremental revenue from winning variants over the last ${windowDays} days`
      : `Run experiments to start measuring revenue impact. ${activeExperiments} active now.`;

  return (
    <Card background="bg-surface-emphasis" padding="600">
      <InlineStack align="space-between" blockAlign="start" wrap={false} gap="600">
        <BlockStack gap="200">
          <Text as="p" variant="bodySm" tone="text-inverse-secondary">
            Revenue uplift · last {windowDays} days
          </Text>
          <Text as="h2" variant="heading3xl" tone="text-inverse">
            {headline}
          </Text>
          <Text as="p" variant="bodyMd" tone="text-inverse-secondary">
            {supporting}
          </Text>
        </BlockStack>
        <Box minWidth="220px">
          <BlockStack gap="300">
            <Stat
              label="Revenue in experiments"
              value={money(attributedRevenueCents, currency)}
            />
            <Stat label="Active experiments" value={String(activeExperiments)} />
          </BlockStack>
        </Box>
      </InlineStack>
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <BlockStack gap="050">
      <Text as="p" variant="bodySm" tone="text-inverse-secondary">
        {label}
      </Text>
      <Text as="p" variant="headingLg" tone="text-inverse">
        {value}
      </Text>
    </BlockStack>
  );
}
