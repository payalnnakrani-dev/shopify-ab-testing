import "@shopify/shopify-app-remix/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-remix/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";

// Must match shopify.app.toml exactly. Previously this was sourced from the
// SCOPES env var which could (and did) drift from the TOML — causing OAuth to
// request only the old scope set, so new installs received tokens without
// read_themes, read_content, or read_shipping and the Themes API returned 403.
const APP_SCOPES = [
  "read_products",
  "write_products",
  "read_orders",
  "read_customers",
  "read_price_rules",
  "write_price_rules",
  "read_discounts",
  "write_discounts",
  "read_themes",
  "read_content",
  "read_shipping",
];

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.January25,
  scopes: APP_SCOPES,
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  future: {
    unstable_newEmbeddedAuthStrategy: true,
    removeRest: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.January25;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;

// Scopes required by the app. Kept separate from APP_SCOPES so loaders can
// opt into a subset (e.g. the themes page only needs read_themes) without
// forcing every page to re-prompt for every scope.
export const REQUIRED_SCOPES = APP_SCOPES;

/**
 * Guarantees the current merchant session has the given scopes granted.
 *
 * Why this exists: shopify-app-remix's token-exchange strategy skips re-exchange
 * whenever a stored session is unexpired (session.isActive(undefined)). If scopes
 * were added to shopify.app.toml AFTER the merchant installed, their stored
 * access token still has the old scope set — subsequent Admin API calls return
 * 403 for the new scopes (read_themes etc.).
 *
 * The fast path is a string compare against session.scope. Only when a scope
 * looks missing do we hit Shopify to confirm (scopes.request internally runs a
 * GraphQL query against app.installation.accessScopes; if actually granted it
 * returns silently and we update session.scope so we don't recheck next time;
 * if truly missing it throws a Response that redirects to the install/grant
 * page via App Bridge).
 */
export async function ensureScopes(
  session: { id: string; scope?: string | null },
  scopesApi: { request: (s: string[]) => Promise<void> },
  required: string[],
): Promise<void> {
  const granted = new Set(
    (session.scope ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const missing = required.filter((s) => !granted.has(s));
  if (missing.length === 0) return;

  // Throws a redirect Response if any `missing` scope isn't actually granted.
  // If Shopify says they ARE granted (our session.scope was stale), returns
  // without throwing — refresh session.scope in the DB so we skip this check
  // on the next request.
  await scopesApi.request(missing);

  try {
    const refreshed = Array.from(new Set([...granted, ...missing])).join(",");
    await prisma.session.update({
      where: { id: session.id },
      data: { scope: refreshed },
    });
  } catch (err) {
    // Non-fatal — worst case we re-run the scope check next request.
    console.warn("[ensureScopes] failed to refresh session.scope", {
      shop: (session as any).shop,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
