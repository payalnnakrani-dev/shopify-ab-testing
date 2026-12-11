import "@shopify/shopify-app-remix/adapters/node";
import { redirect } from "@remix-run/node";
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
  apiVersion: ApiVersion.July26,
  scopes: APP_SCOPES,
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  future: {
    unstable_newEmbeddedAuthStrategy: true,
    // Shopify stopped accepting legacy non-expiring offline tokens for the
    // Admin API (every call 403s with "Non-expiring access tokens are no
    // longer accepted"). This flag makes token exchange request EXPIRING
    // offline tokens (sends expiring=1) and auto-refreshes them using the
    // refresh token stored on the session. Requires shopify-app-remix >= 4.1,
    // Prisma session storage, and the refreshToken/refreshTokenExpires columns
    // on the Session model. Must be paired with `shopify app deploy`.
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.July26;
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
 * Deletes every stored session for a shop so the next request is forced
 * through a fresh token exchange.
 *
 * Needed because the token-exchange strategy skips re-exchange whenever a
 * stored offline session looks active — and offline tokens never carry an
 * expiry, so a token that Shopify revoked on uninstall stays "active" in our
 * DB forever and gets reused on reinstall, returning 403 on every Admin API
 * call (even scope-free ones like `shop { name }`).
 */
export async function purgeShopSessions(shop: string): Promise<number> {
  const { count } = await prisma.session.deleteMany({ where: { shop } });
  console.warn("[purgeShopSessions] deleted sessions", { shop, count });
  return count;
}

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
  request: Request,
  session: { id: string; shop?: string; scope?: string | null },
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

  // Loop guard: after we redirect once, the retried request carries this flag.
  // If the fresh token exchange still couldn't give us the scopes, the Partner
  // Dashboard genuinely doesn't have them — stop looping and let the caller's
  // own error path render so the user sees the diagnostic.
  const url = new URL(request.url);
  if (url.searchParams.get("__cl_scope_retry") === "1") {
    console.warn("[ensureScopes] scopes still missing after retry — giving up", {
      shop: session.shop,
      missing,
      had: Array.from(granted),
    });
    return;
  }

  console.warn("[ensureScopes] session missing scopes", {
    shop: session.shop,
    missing,
    had: Array.from(granted),
  });

  // Wipe the stale session so the next request to authenticate.admin() has
  // nothing to resume, which forces shopify-app-remix's token-exchange strategy
  // to mint a fresh access token. The new token carries whatever scopes are in
  // the Partner Dashboard right now (including read_themes after `shopify app
  // deploy`).
  try {
    await prisma.session.delete({ where: { id: session.id } });
  } catch (err) {
    console.warn("[ensureScopes] could not delete stale session", {
      shop: session.shop,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Ask Shopify to grant the scopes. If they aren't granted at the installation
  // yet, this throws a 401 Response with the App Bridge reauth header, which
  // Remix will surface via the parent app's ErrorBoundary / boundary.error —
  // App Bridge then performs a top-level redirect to Shopify's grant page.
  await scopesApi.request(missing);

  // If we reach here, scopes.request returned silently — Shopify says the
  // installation DOES have the scopes, and our session.scope was just out of
  // date. The current request's `admin` client, however, was built from the
  // stale access token in memory, so any further Admin API call in this same
  // loader would still 403. Force a reload with a retry flag so the next
  // request token-exchanges a fresh token and the loader re-runs cleanly.
  url.searchParams.set("__cl_scope_retry", "1");
  throw redirect(url.pathname + url.search);
}
