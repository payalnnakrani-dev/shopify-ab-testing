import { BlockStack, Button, InlineStack, Text } from "@shopify/polaris";

interface Props {
  onBrowseExamples?: () => void;
}

/** Gradient hero matching the Intelligems "Welcome" state. */
export function WelcomeHero({ onBrowseExamples }: Props) {
  return (
    <div
      style={{
        position: "relative",
        borderRadius: 16,
        padding: "64px 32px",
        overflow: "hidden",
        background:
          "linear-gradient(135deg, #e0e7ff 0%, #c7d2fe 25%, #a5b4fc 55%, #93c5fd 100%)",
        textAlign: "center",
      }}
    >
      {/* Sparkle decorations */}
      {[
        { top: 24, left: 60, size: 22 },
        { top: 60, right: 80, size: 14 },
        { top: 180, left: 180, size: 16 },
        { bottom: 80, left: 80, size: 20 },
        { bottom: 40, right: 100, size: 26 },
        { top: 100, right: 200, size: 10 },
        { bottom: 120, right: 260, size: 12 },
      ].map((s, i) => (
        <div
          key={i}
          style={{
            position: "absolute",
            top: (s as any).top,
            bottom: (s as any).bottom,
            left: (s as any).left,
            right: (s as any).right,
            width: s.size,
            height: s.size,
            color: "#6366f1",
            opacity: 0.55,
            pointerEvents: "none",
            fontSize: s.size,
            lineHeight: 1,
          }}
        >
          ✦
        </div>
      ))}

      <BlockStack gap="500" inlineAlign="center">
        <div
          style={{
            display: "inline-flex",
            padding: "6px 14px",
            borderRadius: 999,
            background: "rgba(255,255,255,0.6)",
            color: "#3730a3",
            fontWeight: 600,
            fontSize: 12,
            letterSpacing: 1,
          }}
        >
          WELCOME TO CONVERTLAB
        </div>

        <div
          style={{
            fontSize: 38,
            fontWeight: 700,
            lineHeight: 1.15,
            maxWidth: 820,
            color: "#111827",
          }}
        >
          Run your first Experience.
          <br />
          See what actually moves revenue.
        </div>

        <div
          style={{
            fontSize: 16,
            lineHeight: 1.5,
            maxWidth: 640,
            color: "#374151",
          }}
        >
          Choose what to change: content, pricing, shipping, merchandising, or checkout. We'll
          walk you through setting up the test.
        </div>

        <InlineStack gap="300">
          <Button variant="primary" size="large" url="/app/experiments/new">
            + Create your first Experience
          </Button>
          <Button size="large" onClick={onBrowseExamples}>
            Browse examples →
          </Button>
        </InlineStack>
      </BlockStack>
    </div>
  );
}

interface AskAtlasProps {
  onSubmit?: (prompt: string) => void;
}

/** "Ask Atlas" AI prompt panel. Non-functional stub matching Intelligems'. */
export function AskAtlasPanel({ onSubmit }: AskAtlasProps) {
  return (
    <div
      style={{
        borderRadius: 12,
        padding: 20,
        background: "#fff",
        border: "1px solid var(--p-color-border)",
      }}
    >
      <BlockStack gap="300">
        <InlineStack gap="200" blockAlign="center">
          <div
            style={{
              width: 28,
              height: 28,
              borderRadius: "50%",
              background:
                "linear-gradient(135deg, #a78bfa 0%, #60a5fa 100%)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#fff",
              fontWeight: 700,
              fontSize: 14,
            }}
          >
            ✦
          </div>
          <Text as="p" variant="bodyMd" fontWeight="semibold">
            Ask Atlas
          </Text>
          <Text as="p" variant="bodyMd" tone="subdued">
            to build an experience
          </Text>
          <div
            style={{
              padding: "2px 8px",
              borderRadius: 999,
              background: "#ede9fe",
              color: "#5b21b6",
              fontSize: 11,
              fontWeight: 600,
            }}
          >
            Beta
          </div>
        </InlineStack>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const input = (e.currentTarget.elements.namedItem("atlas") as HTMLInputElement);
            onSubmit?.(input?.value ?? "");
          }}
          style={{ display: "flex", gap: 8, alignItems: "center" }}
        >
          <input
            name="atlas"
            placeholder="Test a free-shipping threshold…"
            style={{
              flex: 1,
              padding: "10px 12px",
              borderRadius: 8,
              border: "1px solid var(--p-color-border)",
              fontSize: 14,
              outline: "none",
            }}
          />
          <Button submit variant="primary">
            Build experience
          </Button>
        </form>
      </BlockStack>
    </div>
  );
}
