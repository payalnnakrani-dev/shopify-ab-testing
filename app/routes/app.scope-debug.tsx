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

  // Is the STORED token expiring (has an expiry + refresh token) or the old
  // non-expiring kind? This is the crux of the migration.
  const storedTokenShape = {
    expires: (first.session as any).expires ?? null,
    hasRefreshToken: Boolean((first.session as any).refreshToken),
    refreshTokenExpires: (first.session as any).refreshTokenExpires ?? null,
  };

  const attempt1 = await describe("themes#1 (stored token)", () =>
    first.admin.graphql(THEMES_Q),
  );

  // If the stored token is forbidden, purge it and force a brand-new token
  // exchange in the SAME request, then retry. This tells us whether a fresh
  // token works (→ stale-token problem, already fixed by the loader self-heal)
  // or still fails (→ credentials / API-version / store-level problem).
  let purged = false;
  let freshSessionScope: string | null = null;
  let freshTokenShape: unknown = null;
  let attempt2: unknown = null;
  let attempt2Shop: unknown = null;
  let reExchangeError: string | null = null;

  // Raw probe: hit the GraphQL endpoint directly with the access token across
  // several API versions, bypassing the shopify-api client's pinned version.
  // If an old version 403s but a current one (2026-10) returns 200, the bug is
  // purely the API version in the URL.
  let apiVersionProbe: unknown = null;

  if (attempt1 && "status" in attempt1 && (attempt1.status === 401 || attempt1.status === 403)) {
    await purgeShopSessions(first.session.shop);
    purged = true;
    try {
      const second = await authenticate.admin(request);
      freshSessionScope = second.session.scope ?? null;
      // CRUCIAL: did the fresh exchange (with expiring=1) actually return an
      // EXPIRING token? If expires is null and there's no refresh token, Shopify
      // ignored expiring=1 — which usually means `shopify app deploy` wasn't run.
      freshTokenShape = {
        expires: (second.session as any).expires ?? null,
        hasRefreshToken: Boolean((second.session as any).refreshToken),
        refreshTokenExpires: (second.session as any).refreshTokenExpires ?? null,
      };
      attempt2 = await describe("themes#2 (fresh token)", () => second.admin.graphql(THEMES_Q));
      attempt2Shop = await describe("shop#2 (fresh token, no scope needed)", () =>
        second.admin.graphql(SHOP_Q),
      );

      const token = (second.session as any).accessToken as string | undefined;
      const shop = second.session.shop;
      if (token) {
        const rawFetch = async (version: string) => {
          try {
            const r = await fetch(`https://${shop}/admin/api/${version}/graphql.json`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Shopify-Access-Token": token,
              },
              body: JSON.stringify({ query: "{ shop { name } }" }),
            });
            const text = await r.text();
            return { version, status: r.status, body: text.slice(0, 200) };
          } catch (err) {
            return { version, error: err instanceof Error ? err.message : String(err) };
          }
        };
        apiVersionProbe = await Promise.all([
          rawFetch("2025-01"),
          rawFetch("2025-10"),
          rawFetch("2026-01"),
          rawFetch("2026-10"),
        ]);
      } else {
        apiVersionProbe = "no access token on fresh session";
      }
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
    storedTokenShape,
    codeExpectsRequiredScopes: REQUIRED_SCOPES,
    attempt1_storedToken: attempt1,
    purgedStaleSession: purged,
    freshSessionScope,
    freshTokenShape,
    attempt2_freshToken: attempt2,
    attempt2_freshToken_shop: attempt2Shop,
    apiVersionProbe,
    reExchangeError,
  };

  return new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
};
