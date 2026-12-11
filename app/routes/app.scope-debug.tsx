import type { LoaderFunctionArgs } from "@remix-run/node";
import { authenticate, purgeShopSessions, REQUIRED_SCOPES } from "../shopify.server";

const THEMES_Q = `#graphql
  query DebugThemes { themes(first: 5) { nodes { id name role } } }`;
const SHOP_Q = `#graphql
  query DebugShop { shop { name myshopifyDomain } }`;

async function describe(label: string, run: () => Promise<Response>) {
  try {
    const res = await run();
    let json: unknown = null;
    try {
      json = await res.clone().json();
    } catch {
      json = "(non-json body)";
    }
    return { label, ok: res.ok, status: res.status, json };
  } catch (err) {
    if (err instanceof Response) {
      let body: string | null = null;
      try {
        body = await err.clone().text();
      } catch {
        body = "(unreadable)";
      }
      return {
        label,
        threw: "Response",
        status: err.status,
        statusText: err.statusText,
        reauthHeader:
          err.headers.get("x-shopify-api-request-failure-reauthorize-url") ?? null,
        body,
      };
    }
    return { label, threw: "Error", message: err instanceof Error ? err.message : String(err) };
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const rawApiKey = process.env.SHOPIFY_API_KEY ?? "";
  const apiKeyMasked = rawApiKey
    ? `${rawApiKey.slice(0, 6)}…${rawApiKey.slice(-4)} (len ${rawApiKey.length})`
    : "(SHOPIFY_API_KEY not set!)";

  const first = await authenticate.admin(request);
  const attempt1 = await describe("themes#1 (stored token)", () =>
    first.admin.graphql(THEMES_Q),
  );

  // If the stored token is forbidden, purge it and force a brand-new token
  // exchange in the SAME request, then retry. This tells us whether a fresh
  // token works (→ stale-token problem, already fixed by the loader self-heal)
  // or still fails (→ credentials / API-version / store-level problem).
  let purged = false;
  let freshSessionScope: string | null = null;
  let attempt2: unknown = null;
  let attempt2Shop: unknown = null;
  let reExchangeError: string | null = null;

  if (attempt1 && "status" in attempt1 && (attempt1.status === 401 || attempt1.status === 403)) {
    await purgeShopSessions(first.session.shop);
    purged = true;
    try {
      const second = await authenticate.admin(request);
      freshSessionScope = second.session.scope ?? null;
      attempt2 = await describe("themes#2 (fresh token)", () => second.admin.graphql(THEMES_Q));
      attempt2Shop = await describe("shop#2 (fresh token, no scope needed)", () =>
        second.admin.graphql(SHOP_Q),
      );
    } catch (err) {
      reExchangeError =
        err instanceof Response
          ? `Response ${err.status} ${err.statusText}`
          : err instanceof Error
            ? err.message
            : String(err);
    }
  }

  const body = {
    shop: first.session.shop,
    runningAsApiKey: apiKeyMasked,
    apiVersionInUse: (first.admin as any)?.graphql ? "see code: ApiVersion.January25 (2025-01)" : "?",
    storedSessionScope: first.session.scope ?? null,
    codeExpectsRequiredScopes: REQUIRED_SCOPES,
    attempt1_storedToken: attempt1,
    purgedStaleSession: purged,
    freshSessionScope,
    attempt2_freshToken: attempt2,
    attempt2_freshToken_shop: attempt2Shop,
    reExchangeError,
  };

  return new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
};
