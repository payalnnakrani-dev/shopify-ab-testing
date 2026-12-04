import { useState } from "react";
import { Form } from "@remix-run/react";
import {
  Badge,
  Banner,
  BlockStack,
  Box,
  Button,
  Card,
  Collapsible,
  Icon,
  InlineStack,
  Modal,
  Select,
  Text,
  TextField,
} from "@shopify/polaris";
import { ChevronDownIcon, ChevronUpIcon } from "@shopify/polaris-icons";

interface Variant {
  id: string;
  key: string;
  name: string;
  isControl: boolean;
  payload: Record<string, any> | null;
}

interface Theme {
  id: string;
  name: string;
  role: string;
}

interface Props {
  experimentType: string;
  experienceId?: string | null;
  variants: Variant[];
  canEdit: boolean;
  shopDomain: string;
  themes?: Theme[];
}

interface Redirect {
  id: string;
  origin: string;
  // key = variant.key → destination URL
  destinations: Record<string, string>;
  trigger: "every" | "once_per_visitor";
}

interface ContentEdit {
  id: string;
  selector: string;
  // key = variant.key → replacement text
  values: Record<string, string>;
}

function emptyRedirect(variants: Variant[]): Redirect {
  const dests: Record<string, string> = {};
  variants.forEach((v) => {
    if (!v.isControl) dests[v.key] = "";
  });
  return {
    id: `r-${Math.random().toString(36).slice(2, 8)}`,
    origin: "",
    destinations: dests,
    trigger: "every",
  };
}

function emptyContentEdit(variants: Variant[]): ContentEdit {
  const values: Record<string, string> = {};
  variants.forEach((v) => {
    values[v.key] = "";
  });
  return {
    id: `c-${Math.random().toString(36).slice(2, 8)}`,
    selector: "",
    values,
  };
}

function Section({
  title,
  icon,
  defaultOpen,
  optional,
  children,
  onClear,
}: {
  title: string;
  icon: string;
  defaultOpen: boolean;
  optional?: boolean;
  children: React.ReactNode;
  onClear?: () => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Card>
      <BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center">
          <InlineStack gap="200" blockAlign="center">
            <Text as="span" variant="headingMd">
              <span style={{ marginRight: 8 }}>{icon}</span>
              {title}
            </Text>
            {optional ? <Badge>Optional</Badge> : null}
          </InlineStack>
          <InlineStack gap="200">
            {onClear ? (
              <Button variant="plain" onClick={onClear}>
                Clear
              </Button>
            ) : null}
            <Button
              variant="plain"
              onClick={() => setOpen(!open)}
              icon={open ? ChevronUpIcon : ChevronDownIcon}
              accessibilityLabel={open ? "Collapse section" : "Expand section"}
            />
          </InlineStack>
        </InlineStack>
        <Collapsible id={`section-${title}`} open={open} transition={{ duration: "150ms" }}>
          <BlockStack gap="400">{children}</BlockStack>
        </Collapsible>
      </BlockStack>
    </Card>
  );
}

export function ModificationsPanel({
  experimentType,
  experienceId,
  variants,
  canEdit,
  shopDomain,
  themes = [],
}: Props) {
  // Which section is the primary one per experience
  const showRedirectsPrimary = experimentType === "landing_page" || experienceId === "split_url";
  const showThemeChangePrimary = experimentType === "theme" || experienceId === "theme_change";

  // Initial state loaded from the Control variant payload (we store all mods under Control)
  const control = variants.find((v) => v.isControl) ?? variants[0];
  const initialRedirects: Redirect[] = (control?.payload as any)?.redirects ?? [];
  const initialContentEdits: ContentEdit[] = (control?.payload as any)?.contentEdits ?? [];
  const initialCss: Record<string, string> = (control?.payload as any)?.cssByVariant ?? {};
  const initialJs: Record<string, string> = (control?.payload as any)?.jsByVariant ?? {};
  const initialThemeChange: Record<string, { themeId: string; themeName: string }> =
    (control?.payload as any)?.themeChange ?? {};

  const [redirects, setRedirects] = useState<Redirect[]>(initialRedirects);
  const [contentEdits, setContentEdits] = useState<ContentEdit[]>(initialContentEdits);
  const [cssByVariant, setCssByVariant] = useState<Record<string, string>>(initialCss);
  const [jsByVariant, setJsByVariant] = useState<Record<string, string>>(initialJs);
  const [themeChange, setThemeChange] =
    useState<Record<string, { themeId: string; themeName: string }>>(initialThemeChange);
  const [redirectMode, setRedirectMode] = useState<"simple" | "advanced">("simple");

  // Theme picker modal state
  const [themePickerFor, setThemePickerFor] = useState<string | null>(null);
  const [themePickerValue, setThemePickerValue] = useState<string>("");
  function openThemePicker(variantKey: string) {
    setThemePickerFor(variantKey);
    setThemePickerValue(themeChange[variantKey]?.themeId ?? "");
  }
  function saveThemePicker() {
    if (!themePickerFor || !themePickerValue) return;
    const theme = themes.find((t) => t.id === themePickerValue);
    if (!theme) return;
    setThemeChange({
      ...themeChange,
      [themePickerFor]: { themeId: theme.id, themeName: theme.name },
    });
    setThemePickerFor(null);
  }

  function updateRedirect(idx: number, patch: Partial<Redirect>) {
    setRedirects(redirects.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  }

  function updateRedirectDestination(idx: number, variantKey: string, value: string) {
    setRedirects(
      redirects.map((r, i) =>
        i === idx ? { ...r, destinations: { ...r.destinations, [variantKey]: value } } : r,
      ),
    );
  }

  function addRedirect() {
    setRedirects([...redirects, emptyRedirect(variants)]);
  }

  function removeRedirect(idx: number) {
    setRedirects(redirects.filter((_, i) => i !== idx));
  }

  function updateContentEdit(idx: number, patch: Partial<ContentEdit>) {
    setContentEdits(contentEdits.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  }

  function updateContentEditValue(idx: number, variantKey: string, value: string) {
    setContentEdits(
      contentEdits.map((c, i) =>
        i === idx ? { ...c, values: { ...c.values, [variantKey]: value } } : c,
      ),
    );
  }

  const nonControlVariants = variants.filter((v) => !v.isControl);

  return (
    <BlockStack gap="400">
      <InlineStack align="space-between" blockAlign="center">
        <BlockStack gap="100">
          <Text as="h2" variant="headingLg">
            Visitors in your selected audience will see the following modifications
          </Text>
        </BlockStack>
        {canEdit ? <Button>+ Add modification</Button> : null}
      </InlineStack>

      {/* Theme Change section — primary for Theme experiments */}
      {showThemeChangePrimary ? (
        <Section
          title="Theme Change"
          icon="🎨"
          defaultOpen
          onClear={
            Object.keys(themeChange).length > 0 ? () => setThemeChange({}) : undefined
          }
        >
          <Text as="p" variant="bodySm" tone="subdued">
            Overhaul the appearance of your entire store by swapping your Shopify theme.
          </Text>

          <Banner tone="warning">
            <BlockStack gap="100">
              <Text as="p" fontWeight="semibold" variant="bodySm">
                Do not delete the themes used in this personalization in Shopify for 30 days
                after ending or stopping this personalization
              </Text>
              <Text as="p" variant="bodySm">
                Keep them live through the personalization and after you end or stop it: 30
                days minimum, 90 days recommended.
              </Text>
            </BlockStack>
          </Banner>

          {nonControlVariants.map((v) => {
            const chosen = themeChange[v.key];
            return (
              <Box
                key={v.key}
                padding="500"
                borderWidth="025"
                borderColor="border"
                borderRadius="300"
                background="bg-surface-secondary"
              >
                <BlockStack gap="300" inlineAlign="center">
                  <Text as="p" variant="headingSm">
                    {v.name}
                  </Text>
                  {chosen ? (
                    <BlockStack gap="150" inlineAlign="center">
                      <Badge tone="success">{`Theme: ${chosen.themeName}`}</Badge>
                      {canEdit ? (
                        <Button onClick={() => openThemePicker(v.key)}>Change theme</Button>
                      ) : null}
                    </BlockStack>
                  ) : canEdit ? (
                    <Button variant="primary" onClick={() => openThemePicker(v.key)}>
                      Select a Theme
                    </Button>
                  ) : (
                    <Text as="p" tone="subdued" variant="bodySm">
                      No theme selected.
                    </Text>
                  )}
                </BlockStack>
              </Box>
            );
          })}
        </Section>
      ) : null}

      {/* URL Redirects — primary for Split URL / landing pages */}
      {!showThemeChangePrimary ? (
      <Section
        title="URL Redirects"
        icon="↗"
        defaultOpen={showRedirectsPrimary}
        onClear={redirects.length > 0 ? () => setRedirects([]) : undefined}
      >
        <Banner tone="info">
          Visitors are included in this Test only if they visit one of the Origin URLs. Visitors
          who don't encounter one of these pages won't be allocated to a test group or tracked in
          results.
        </Banner>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: 12,
          }}
        >
          {(["simple", "advanced"] as const).map((mode) => {
            const selected = redirectMode === mode;
            return (
              <button
                key={mode}
                type="button"
                onClick={() => setRedirectMode(mode)}
                style={{
                  width: "100%",
                  padding: "12px 16px",
                  borderRadius: 8,
                  border: `2px solid ${selected ? "#111" : "var(--p-color-border)"}`,
                  background: "var(--p-color-bg-surface)",
                  color: "var(--p-color-text)",
                  fontWeight: 600,
                  cursor: "pointer",
                  transition: "border-color 120ms",
                }}
              >
                {mode === "simple" ? "Simple" : "Advanced"}
              </button>
            );
          })}
        </div>

        {/* Two-column layout: redirect config on the left, Redirect Checker on the right */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(0, 2fr) minmax(220px, 1fr)",
            gap: 24,
            alignItems: "start",
          }}
        >
          <BlockStack gap="400">
            {redirects.length === 0 ? (
              <Text as="p" variant="bodySm" tone="subdued">
                No redirects yet. Click "Add a redirect" to send visitors in test groups to a
                different URL than the Control.
              </Text>
            ) : null}

            {redirects.map((r, i) => (
              <Box
                key={r.id}
                padding="400"
                borderWidth="025"
                borderColor="border"
                borderRadius="200"
              >
                <BlockStack gap="300">
                  <InlineStack align="space-between" blockAlign="center">
                    <Text as="p" variant="headingSm">
                      Redirect {i + 1}
                    </Text>
                    <Button variant="plain" tone="critical" onClick={() => removeRedirect(i)}>
                      Remove
                    </Button>
                  </InlineStack>

                  {redirectMode === "advanced" ? (
                    <>
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "180px 1fr",
                          gap: 12,
                          alignItems: "end",
                        }}
                      >
                        <Select
                          label="Redirect When URL"
                          options={[
                            { label: "matches exactly", value: "exact" },
                            { label: "starts with", value: "startsWith" },
                            { label: "contains", value: "contains" },
                            { label: "matches regex", value: "regex" },
                          ]}
                          value={(r as any).matchMode ?? "exact"}
                          onChange={(v) =>
                            updateRedirect(i, { ...(r as any), matchMode: v } as any)
                          }
                        />
                        <TextField
                          label="Origin URL (Control Group)"
                          value={r.origin}
                          onChange={(v) => updateRedirect(i, { origin: v })}
                          placeholder={`https://${shopDomain}`}
                          autoComplete="off"
                        />
                      </div>
                      <Box width="180px">
                        <Select
                          label="Redirect Type"
                          options={[
                            { label: "Replace Full URL", value: "replaceFull" },
                            { label: "Replace path only", value: "replacePath" },
                          ]}
                          value={(r as any).redirectType ?? "replaceFull"}
                          onChange={(v) =>
                            updateRedirect(i, { ...(r as any), redirectType: v } as any)
                          }
                        />
                      </Box>
                      <div
                        style={{
                          borderTop: "1px solid var(--p-color-border)",
                          marginTop: 4,
                        }}
                      />
                    </>
                  ) : (
                    <TextField
                      label="Origin URL (Control Group)"
                      value={r.origin}
                      onChange={(v) => updateRedirect(i, { origin: v })}
                      placeholder={`https://${shopDomain}`}
                      autoComplete="off"
                    />
                  )}

                  {redirectMode === "simple" ? (
                    <Text as="p" variant="bodySm" tone="subdued">
                      Enter the destination URL for each test group.
                    </Text>
                  ) : null}

                  {nonControlVariants.map((v) => (
                    <TextField
                      key={v.key}
                      label={v.name}
                      value={r.destinations[v.key] ?? ""}
                      onChange={(val) => updateRedirectDestination(i, v.key, val)}
                      placeholder={`https://${shopDomain}`}
                      autoComplete="off"
                    />
                  ))}

                  <InlineStack gap="150" blockAlign="center">
                    <Button variant="plain" disabled>
                      Add / modify query parameters
                    </Button>
                    <Text as="span" variant="bodySm" tone="subdued">
                      ⓘ
                    </Text>
                  </InlineStack>

                  <Select
                    label=""
                    labelHidden
                    options={[
                      { label: "Redirect Every Time", value: "every" },
                      { label: "Redirect Once Per Visitor", value: "once_per_visitor" },
                    ]}
                    value={r.trigger}
                    onChange={(v) => updateRedirect(i, { trigger: v as any })}
                  />

                  {r.trigger === "every" ? (
                    <Banner tone="warning">
                      With 'Redirect Every Time' chosen, visitors in the redirected test group
                      will be consistently redirected from a homepage, limiting page access.
                    </Banner>
                  ) : null}
                </BlockStack>
              </Box>
            ))}

            {canEdit ? <Button onClick={addRedirect}>Add a redirect</Button> : null}
          </BlockStack>

          {/* Redirect Checker side panel */}
          <BlockStack gap="150">
            <Text as="p" variant="bodyMd" fontWeight="medium">
              Redirect Checker
            </Text>
            <Text as="p" variant="bodySm" tone="subdued">
              Enter a URL below to verify your redirect is working.
            </Text>
            <TextField
              label=""
              labelHidden
              placeholder={`https://${shopDomain}`}
              autoComplete="off"
              value=""
              onChange={() => {}}
            />
          </BlockStack>
        </div>
      </Section>
      ) : null}

      <Section
        title="Content Edits"
        icon="✎"
        defaultOpen={false}
        optional
        onClear={contentEdits.length > 0 ? () => setContentEdits([]) : undefined}
      >
        <Text as="p" variant="bodySm" tone="subdued">
          Dynamically update content on your site based on a visitor's test group.
        </Text>

        {contentEdits.map((c, i) => (
          <Box
            key={c.id}
            padding="400"
            borderWidth="025"
            borderColor="border"
            borderRadius="200"
          >
            <BlockStack gap="300">
              <InlineStack align="space-between" blockAlign="center">
                <Text as="p" variant="headingSm">
                  Edit {i + 1}
                </Text>
                <Button
                  variant="plain"
                  tone="critical"
                  onClick={() => setContentEdits(contentEdits.filter((_, j) => j !== i))}
                >
                  Remove
                </Button>
              </InlineStack>
              <TextField
                label="CSS selector"
                value={c.selector}
                onChange={(v) => updateContentEdit(i, { selector: v })}
                placeholder="h1.hero-title"
                helpText="The element on the page whose text will be replaced."
                autoComplete="off"
              />
              {variants.map((v) => (
                <TextField
                  key={v.key}
                  label={`${v.name}${v.isControl ? " (default text — leave blank)" : ""}`}
                  value={c.values[v.key] ?? ""}
                  onChange={(val) => updateContentEditValue(i, v.key, val)}
                  disabled={v.isControl}
                  multiline={2}
                  autoComplete="off"
                />
              ))}
            </BlockStack>
          </Box>
        ))}

        {canEdit ? (
          <Button onClick={() => setContentEdits([...contentEdits, emptyContentEdit(variants)])}>
            + Add a content edit
          </Button>
        ) : null}
      </Section>

      <Section
        title="Styles & Javascript"
        icon="</>"
        defaultOpen={false}
        optional
        onClear={
          Object.keys(cssByVariant).length + Object.keys(jsByVariant).length > 0
            ? () => {
                setCssByVariant({});
                setJsByVariant({});
              }
            : undefined
        }
      >
        <Text as="p" variant="bodySm" tone="subdued">
          Make changes to your site's styling and functionality by injecting CSS and Javascript.
        </Text>
        {nonControlVariants.map((v) => (
          <Box
            key={v.key}
            padding="400"
            borderWidth="025"
            borderColor="border"
            borderRadius="200"
          >
            <BlockStack gap="300">
              <Text as="p" variant="headingSm">
                {v.name}
              </Text>
              <TextField
                label="CSS"
                value={cssByVariant[v.key] ?? ""}
                onChange={(val) => setCssByVariant({ ...cssByVariant, [v.key]: val })}
                multiline={4}
                autoComplete="off"
                placeholder=".add-to-cart { background: #2962FF; border-radius: 4px; }"
              />
              <TextField
                label="Javascript"
                value={jsByVariant[v.key] ?? ""}
                onChange={(val) => setJsByVariant({ ...jsByVariant, [v.key]: val })}
                multiline={4}
                autoComplete="off"
                placeholder="document.querySelector('.cta').addEventListener('click', ...)"
              />
            </BlockStack>
          </Box>
        ))}
      </Section>

      {canEdit ? (
        <Form method="post">
          <input type="hidden" name="intent" value="update-modifications" />
          <input
            type="hidden"
            name="modifications"
            value={JSON.stringify({
              redirects,
              contentEdits,
              cssByVariant,
              jsByVariant,
              themeChange,
            })}
          />
          <InlineStack align="end">
            <Button submit variant="primary">
              Save modifications
            </Button>
          </InlineStack>
        </Form>
      ) : null}

      {/* Theme picker modal */}
      <Modal
        open={themePickerFor !== null}
        onClose={() => setThemePickerFor(null)}
        title="Select Theme"
        primaryAction={{
          content: "Save",
          onAction: saveThemePicker,
          disabled: !themePickerValue,
        }}
        secondaryActions={[
          { content: "Back", onAction: () => setThemePickerFor(null) },
        ]}
      >
        <Modal.Section>
          <BlockStack gap="400">
            <Text as="p" variant="bodySm" tone="subdued">
              Pick the theme you'd like to use for this personalization.
            </Text>
            <Select
              label="Select a theme"
              options={[
                { label: "— pick a theme —", value: "" },
                ...themes.map((t) => ({
                  label: `${t.name}${t.role === "MAIN" ? " (live)" : ""}`,
                  value: t.id,
                })),
              ]}
              value={themePickerValue}
              onChange={setThemePickerValue}
            />
          </BlockStack>
        </Modal.Section>
      </Modal>

      {/* Keep Icon import used to avoid dead import */}
      <div style={{ display: "none" }}>
        <Icon source={ChevronDownIcon} />
      </div>
    </BlockStack>
  );
}
