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

  const body = {
    shop: session.shop,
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
