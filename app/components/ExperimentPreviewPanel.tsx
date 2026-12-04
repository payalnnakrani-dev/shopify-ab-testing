import { useState } from "react";
import {
  Badge,
  BlockStack,
  Box,
  Button,
  Card,
  Divider,
  InlineGrid,
  InlineStack,
  Select,
  Text,
} from "@shopify/polaris";

interface Variant {
  id: string;
  key: string;
  name: string;
  isControl: boolean;
}

interface Theme {
  id: string;
  name: string;
  role: string;
}

interface Scope {
  productTitles?: string[];
  productIds?: string[];
  urlPattern?: string;
}

interface Props {
  experimentId: string;
  shopDomain: string;
  themes: Theme[];
  variants: Variant[];
  scope?: Scope;
}

function themeNumericId(gid: string) {
  const m = gid.match(/(\d+)$/);
  return m ? m[1] : "";
}

function buildPreviewUrl(opts: {
  shopDomain: string;
  themeId: string;
  path: string;
  experimentId: string;
  variantKey: string;
}) {
  const url = new URL(`https://${opts.shopDomain}${opts.path || "/"}`);
  const numeric = themeNumericId(opts.themeId);
  if (numeric) url.searchParams.set("preview_theme_id", numeric);
  url.searchParams.set("cvt_preview_exp", opts.experimentId);
  url.searchParams.set("cvt_preview_var", opts.variantKey);
  return url.toString();
}

function qrCodeUrl(data: string, size = 180) {
  return `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&margin=4&data=${encodeURIComponent(
    data,
  )}`;
}

export function ExperimentPreviewPanel({
  experimentId,
  shopDomain,
  themes,
  variants,
  scope,
}: Props) {
  const defaultTheme = themes.find((t) => t.role === "MAIN")?.id ?? themes[0]?.id ?? "";
  const [themeId, setThemeId] = useState(defaultTheme);

  const defaultPath = (() => {
    if (scope?.urlPattern) {
      // Strip trailing wildcard so we land on a real page
      return scope.urlPattern.replace(/\*+$/, "").replace(/^\//, "/") || "/";
    }
    return "/";
  })();
  const [path, setPath] = useState(defaultPath);

  return (
    <BlockStack gap="500">
      <Card>
        <BlockStack gap="400">
          <BlockStack gap="150">
            <Text as="h2" variant="headingMd">
              Preview this experiment
            </Text>
            <Text as="p" tone="subdued" variant="bodySm">
              Open a storefront preview with a variant forced, or scan the QR codes to test on
              your phone. The preview applies the chosen variant only for your browser session —
              shoppers are not affected.
            </Text>
          </BlockStack>

          <InlineGrid columns={{ xs: 1, md: 2 }} gap="400">
            <Select
              label="Theme"
              options={themes.map((t) => ({
                label: `${t.name}${t.role === "MAIN" ? " (live)" : ""}`,
                value: t.id,
              }))}
              value={themeId}
              onChange={setThemeId}
              helpText="Preview against the live theme or an unpublished one."
            />
            <Box>
              <BlockStack gap="100">
                <Text as="p" variant="bodyMd" fontWeight="medium">
                  Storefront path
                </Text>
                <input
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                  placeholder="/"
                  style={{
                    padding: "6px 10px",
                    borderRadius: 6,
                    border: "1px solid rgba(0,0,0,0.15)",
                    fontSize: 14,
                    width: "100%",
                  }}
                />
                <Text as="p" variant="bodySm" tone="subdued">
                  Starts with /. Example: /products/your-handle
                </Text>
              </BlockStack>
            </Box>
          </InlineGrid>
        </BlockStack>
      </Card>

      <Card>
        <BlockStack gap="400">
          <Text as="h2" variant="headingMd">
            Open preview per variant
          </Text>
          <BlockStack gap="300">
            {variants.map((v) => {
              const url = buildPreviewUrl({
                shopDomain,
                themeId,
                path,
                experimentId,
                variantKey: v.key,
              });
              return (
                <Box
                  key={v.id}
                  padding="300"
                  borderWidth="025"
                  borderColor="border"
                  borderRadius="200"
                >
                  <InlineStack align="space-between" blockAlign="center" wrap={false} gap="300">
                    <BlockStack gap="050">
                      <InlineStack gap="200" blockAlign="center">
                        <Text as="p" fontWeight="semibold" variant="bodyMd">
                          {v.name}
                        </Text>
                        {v.isControl ? <Badge tone="info">Control</Badge> : null}
                      </InlineStack>
                      <Text as="p" variant="bodySm" tone="subdued">
                        key: <code>{v.key}</code>
                      </Text>
                    </BlockStack>
                    <InlineStack gap="200">
                      <Button
                        onClick={() => {
                          navigator.clipboard?.writeText(url);
                        }}
                      >
                        Copy link
                      </Button>
                      <Button
                        variant="primary"
                        onClick={() => window.open(url, "_blank", "noopener")}
                      >
                        Open preview
                      </Button>
                    </InlineStack>
                  </InlineStack>
                </Box>
              );
            })}
          </BlockStack>
        </BlockStack>
      </Card>

      <Card>
        <BlockStack gap="400">
          <BlockStack gap="150">
            <Text as="h2" variant="headingMd">
              Preview on mobile
            </Text>
            <Text as="p" tone="subdued" variant="bodySm">
              Scan a QR code with your phone's camera to open that variant directly. One QR per
              variant.
            </Text>
          </BlockStack>
          <Divider />
          <InlineGrid columns={{ xs: 1, sm: 2, md: Math.min(4, variants.length) as 1 | 2 | 3 | 4 }} gap="400">
            {variants.map((v) => {
              const url = buildPreviewUrl({
                shopDomain,
                themeId,
                path,
                experimentId,
                variantKey: v.key,
              });
              return (
                <Box
                  key={v.id}
                  padding="300"
                  borderWidth="025"
                  borderColor="border"
                  borderRadius="200"
                >
                  <BlockStack gap="200" align="center">
                    <img
                      src={qrCodeUrl(url)}
                      alt={`QR code for ${v.name}`}
                      width={180}
                      height={180}
                      style={{ display: "block", margin: "0 auto" }}
                    />
                    <BlockStack gap="050">
                      <InlineStack gap="150" align="center" blockAlign="center">
                        <Text as="p" fontWeight="semibold" variant="bodyMd">
                          {v.name}
                        </Text>
                        {v.isControl ? <Badge tone="info">Control</Badge> : null}
                      </InlineStack>
                      <Text as="p" variant="bodySm" tone="subdued" alignment="center">
                        {v.key}
                      </Text>
                    </BlockStack>
                  </BlockStack>
                </Box>
              );
            })}
          </InlineGrid>
        </BlockStack>
      </Card>
    </BlockStack>
  );
}
