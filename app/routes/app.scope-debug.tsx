import type { LoaderFunctionArgs } from "@remix-run/node";
import { authenticate, REQUIRED_SCOPES } from "../shopify.server";

// Diagnostic: visit /app/scope-debug in the embedded app to see exactly what
// Shopify reports about this install's scopes. Compares three things:
//   - session.scope      : what our stored token thinks it has
//   - scopes.query()     : what Shopify's installation actually has (granted),
//                          what the app config declares (required/optional)
//   - REQUIRED_SCOPES    : what the app code expects
// If `granted` is missing read_themes, the merchant has NOT consented — a
// reinstall / grant flow is needed. If `required` is missing read_themes, the
// Partner Dashboard config is stale — `shopify app deploy` has not landed.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, scopes } = await authenticate.admin(request);

  let queried: unknown = null;
  let queryError: string | null = null;
  try {
    queried = await scopes.query();
  } catch (err) {
    queryError = err instanceof Error ? err.message : String(err);
  }

  // Masked so we can confirm WHICH app Railway is authenticating as without
  // exposing the full key. Must match the client_id in shopify.app.toml
  // (d40e82a3d2b20924e29e8a79c67ab363) — if it starts with anything else,
  // Railway is running as a different app than the one `shopify app deploy`
  // updated, so installs never pick up the newly-declared scopes.
  const rawApiKey = process.env.SHOPIFY_API_KEY ?? "";
  const apiKeyMasked = rawApiKey
    ? `${rawApiKey.slice(0, 6)}…${rawApiKey.slice(-4)} (len ${rawApiKey.length})`
    : "(SHOPIFY_API_KEY not set!)";

  const body = {
    shop: session.shop,
    runningAsApiKey: apiKeyMasked,
    expectedApiKeyPrefix: "d40e82…c363",
    sessionScope: session.scope ?? null,
    codeExpectsRequiredScopes: REQUIRED_SCOPES,
    shopifyReports: queried,
    shopifyQueryError: queryError,
  };

  return new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
};
