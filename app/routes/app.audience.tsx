import { BlockStack, Card, Page, Text } from "@shopify/polaris";

export default function Audience() {
  return (
    <Page title="Audience">
      <Card>
        <BlockStack gap="300">
          <Text as="h2" variant="headingMd">
            Targeting
          </Text>
          <Text as="p">
            Experiments carry their own targeting config. Supported dimensions: country, device
            type, UTM source, landing-URL pattern (string or regex), new vs returning visitor,
            and excluded customer tags. Configure these on an individual experiment.
          </Text>
        </BlockStack>
      </Card>
    </Page>
  );
}
