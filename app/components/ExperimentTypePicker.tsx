import { useState } from "react";
import { BlockStack, Box, Text } from "@shopify/polaris";

export interface ExperienceCard {
  id: string;
  type: string;
  title: string;
  description: string;
  category: string;
  badge?: "AI" | "Beta";
  /** CTA shown on the dark-green card (e.g. "Create Visual Editor"). */
  cta: string;
}

export const EXPERIENCE_CARDS: ExperienceCard[] = [
  // Content Testing
  {
    id: "visual_editor",
    type: "product_page",
    title: "Visual Editor",
    description: "Easily edit or hide page elements without making changes to your theme.",
    category: "Content Testing",
    badge: "Beta",
    cta: "Create Visual Editor",
  },
  {
    id: "theme_change",
    type: "theme",
    title: "Theme Test",
    description:
      "Test different themes on your store, or duplicate and edit current theme to find winning variations",
    category: "Content Testing",
    cta: "Create Theme Test",
  },
  {
    id: "template_changes",
    type: "product_page",
    title: "Template Test",
    description:
      "Test multiple pages using the same template on your store to find winning variations",
    category: "Content Testing",
    cta: "Create Template Test",
  },
  {
    id: "split_url",
    type: "landing_page",
    title: "URL Redirect Test",
    description: "Test redirecting users to different landing pages on your store",
    category: "Content Testing",
    cta: "Create URL Redirect Test",
  },
  {
    id: "styles_js",
    type: "product_page",
    title: "Custom Code Test",
    description:
      "Test your own CSS and JavaScript changes across your store without editing your theme.",
    category: "Content Testing",
    cta: "Create Custom Code Test",
  },

  // Price Testing
  {
    id: "price_test",
    type: "pricing",
    title: "Price Test",
    description:
      "Test product prices, including charm prices, price anchors, bundle prices and more.",
    category: "Price Testing",
    cta: "Create Price Test",
  },
  {
    id: "shipping_rates",
    type: "shipping",
    title: "Shipping Test",
    description:
      "Test shipping rates, free shipping thresholds, shipping names, delivery speed and more.",
    category: "Price Testing",
    cta: "Create Shipping Test",
  },
];

const SECTIONS: { key: string; title: string; subtitle: string }[] = [
  {
    key: "Content Testing",
    title: "Content Testing",
    subtitle: "Test content and design elements, such as images, texts, positioning, messaging and more.",
  },
  {
    key: "Price Testing",
    title: "Price Testing",
    subtitle: "Test product prices, shipping rates, and free shipping thresholds.",
  },
];

interface Props {
  selectedId: string;
  onSelect: (card: ExperienceCard) => void;
  /** Card ids that are already used in the current experiment — rendered as dimmed "Used". */
  disabledIds?: string[];
}

export function ExperimentTypePicker({ selectedId, onSelect, disabledIds = [] }: Props) {
  return (
    <BlockStack gap="500">
      <Text as="h2" variant="headingMd">
        Choose which type of test you&apos;d like to create
      </Text>

      {SECTIONS.map((section) => {
        const cards = EXPERIENCE_CARDS.filter((c) => c.category === section.key);
        if (cards.length === 0) return null;
        return (
          <div
            key={section.key}
            style={{
              background:
                "linear-gradient(180deg, #f0fdfa 0%, #f8fafc 100%)",
              border: "1px solid #e2e8f0",
              borderRadius: 16,
              padding: 20,
            }}
          >
            <BlockStack gap="400">
              <div
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 12,
                }}
              >
                <div
                  aria-hidden
                  style={{
                    width: 4,
                    alignSelf: "stretch",
                    minHeight: 32,
                    borderRadius: 999,
                    background:
                      "linear-gradient(180deg, #0d9488 0%, #10b981 100%)",
                  }}
                />
                <BlockStack gap="050">
                  <Text as="h3" variant="headingSm">
                    {section.title}
                  </Text>
                  <Text as="p" variant="bodySm" tone="subdued">
                    {section.subtitle}
                  </Text>
                </BlockStack>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
                  gap: 14,
                }}
              >
                {cards.map((card) => (
                  <TestTypeCard
                    key={card.id}
                    card={card}
                    selected={card.id === selectedId}
                    disabled={disabledIds.includes(card.id)}
                    onSelect={() => onSelect(card)}
                  />
                ))}
              </div>
            </BlockStack>
          </div>
        );
      })}
    </BlockStack>
  );
}

// Per-card accent palette — matches dashboard's pastel chip style.
const ACCENT_BY_ID: Record<
  string,
  { bg: string; icon: string }
> = {
  visual_editor: { bg: "#ede9fe", icon: "#7c3aed" },
  theme_change: { bg: "#fef3c7", icon: "#d97706" },
  template_changes: { bg: "#e0f2fe", icon: "#0284c7" },
  split_url: { bg: "#ffe4e6", icon: "#e11d48" },
  styles_js: { bg: "#e0e7ff", icon: "#4f46e5" },
  price_test: { bg: "#d1fae5", icon: "#059669" },
  shipping_rates: { bg: "#ccfbf1", icon: "#0d9488" },
};

function TestTypeCard({
  card,
  selected,
  disabled,
  onSelect,
}: {
  card: ExperienceCard;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  const [hover, setHover] = useState(false);
  const accent = ACCENT_BY_ID[card.id] ?? { bg: "#ccfbf1", icon: "#0d9488" };
  const borderColor = selected
    ? "#0d9488"
    : hover
      ? "#99f6e4"
      : "#e5e7eb";

  return (
    <div
      onMouseEnter={() => !disabled && setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        position: "relative",
        background: "white",
        borderRadius: 12,
        padding: 20,
        color: "#111827",
        border: `1px solid ${borderColor}`,
        boxShadow: hover
          ? "0 10px 24px rgba(13, 148, 136, 0.12)"
          : selected
            ? "0 6px 18px rgba(13, 148, 136, 0.14)"
            : "0 1px 2px rgba(0,0,0,0.04)",
        minHeight: 196,
        overflow: "hidden",
        opacity: disabled ? 0.6 : 1,
        pointerEvents: disabled ? "none" : "auto",
        filter: disabled ? "grayscale(0.3)" : "none",
        transform: hover ? "translateY(-2px)" : "translateY(0)",
        transition:
          "transform 160ms ease, box-shadow 180ms ease, border-color 180ms ease",
        display: "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      {/* Selected-state teal glow in corner */}
      {selected ? (
        <div
          aria-hidden
          style={{
            position: "absolute",
            right: -60,
            top: -60,
            width: 160,
            height: 160,
            borderRadius: "50%",
            background:
              "radial-gradient(closest-side, rgba(13,148,136,0.14), rgba(13,148,136,0) 70%)",
            pointerEvents: "none",
          }}
        />
      ) : null}

      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <div
          style={{
            width: 38,
            height: 38,
            borderRadius: 10,
            background: accent.bg,
            color: accent.icon,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <IconFor id={card.id} color={accent.icon} />
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <span
            style={{
              fontSize: 15,
              fontWeight: 600,
              letterSpacing: -0.1,
              color: "#111827",
            }}
          >
            {card.title}
          </span>
          {card.badge ? (
            <span
              style={{
                background: "#f1f5f9",
                color: "#475569",
                padding: "1px 8px",
                borderRadius: 999,
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: 0.3,
                textTransform: "uppercase",
              }}
            >
              {card.badge}
            </span>
          ) : null}
          {disabled ? (
            <span
              style={{
                background: "#f1f5f9",
                color: "#64748b",
                padding: "1px 8px",
                borderRadius: 999,
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: 0.3,
                textTransform: "uppercase",
              }}
            >
              Used
            </span>
          ) : null}
        </div>
      </div>

      <div
        style={{
          fontSize: 13,
          color: "#6b7280",
          lineHeight: 1.5,
          flex: 1,
        }}
      >
        {card.description}
      </div>

      <button
        type="button"
        onClick={onSelect}
        disabled={disabled}
        style={{
          background: disabled
            ? "#e5e7eb"
            : hover || selected
              ? "linear-gradient(135deg, #0d9488 0%, #10b981 100%)"
              : "#111827",
          color: disabled ? "#9ca3af" : "white",
          border: "none",
          padding: "8px 14px",
          borderRadius: 999,
          fontSize: 12,
          fontWeight: 600,
          cursor: disabled ? "not-allowed" : "pointer",
          alignSelf: "flex-start",
          boxShadow:
            (hover || selected) && !disabled
              ? "0 4px 12px rgba(13, 148, 136, 0.28)"
              : "none",
          transition: "box-shadow 160ms ease, background 160ms ease",
        }}
      >
        {disabled ? "Added" : selected ? "Selected ✓" : card.cta}
      </button>
    </div>
  );
}

function IconFor({ id, color }: { id: string; color?: string }) {
  const stroke = color ?? "rgba(255,255,255,0.75)";
  const common = { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none" } as const;
  switch (id) {
    case "visual_editor":
      return (
        <svg {...common} aria-hidden>
          <path
            d="M14 4.5 L19.5 10 L10 19.5 L4 20 L4.5 14 L14 4.5 Z"
            stroke={stroke}
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "theme_change":
      return (
        <svg {...common} aria-hidden>
          <circle cx="12" cy="12" r="8" stroke={stroke} strokeWidth="1.6" />
          <circle cx="8.5" cy="10" r="1.2" fill={stroke} />
          <circle cx="12" cy="7.5" r="1.2" fill={stroke} />
          <circle cx="15.5" cy="10" r="1.2" fill={stroke} />
          <circle cx="15" cy="14" r="1.2" fill={stroke} />
        </svg>
      );
    case "template_changes":
      return (
        <svg {...common} aria-hidden>
          <rect x="3" y="4" width="8" height="16" rx="1.5" stroke={stroke} strokeWidth="1.6" />
          <rect x="13" y="4" width="8" height="16" rx="1.5" stroke={stroke} strokeWidth="1.6" />
        </svg>
      );
    case "split_url":
      return (
        <svg {...common} aria-hidden>
          <path
            d="M7 17 L17 7 M11 7 H17 V13"
            stroke={stroke}
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "styles_js":
      return (
        <svg {...common} aria-hidden>
          <path
            d="M9 7 L4 12 L9 17 M15 7 L20 12 L15 17"
            stroke={stroke}
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "price_test":
      return (
        <svg {...common} aria-hidden>
          <path
            d="M12 4 V20 M15.5 7.5 C15.5 6 14 5 12 5 S8.5 6 8.5 7.5 S10 10 12 10 S15.5 11 15.5 12.5 S14 15 12 15 S8.5 14 8.5 12.5"
            stroke={stroke}
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      );
    case "shipping_rates":
      return (
        <svg {...common} aria-hidden>
          <rect x="2" y="7" width="12" height="9" rx="1" stroke={stroke} strokeWidth="1.6" />
          <path d="M14 10 H18 L21 13 V16 H14" stroke={stroke} strokeWidth="1.6" strokeLinejoin="round" />
          <circle cx="6.5" cy="17.5" r="1.6" stroke={stroke} strokeWidth="1.6" />
          <circle cx="16.5" cy="17.5" r="1.6" stroke={stroke} strokeWidth="1.6" />
        </svg>
      );
    default:
      return <span style={{ color: stroke }} aria-hidden>·</span>;
  }
}

