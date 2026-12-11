import type { LoaderFunctionArgs } from "@remix-run/node";
import { authenticate, REQUIRED_SCOPES } from "../shopify.server";

// Serialize whatever admin.graphql threw/returned into something readable.
async function describe(label: string, run: () => Promise<Response>) {
  try {
    const res = await run();
    let json: unknown = null;
    let text: string | null = null;
    try {
      // clone so we can fall back to text if json parse fails
      json = await res.clone().json();
    } catch {
      try {
        text = await res.text();
      } catch {
        text = "(could not read body)";
      }
    }
    return { label, ok: res.ok, status: res.status, json, text };
  } catch (err) {
    if (err instanceof Response) {
      let body: string | null = null;
      try {
        body = await err.clone().text();
      } catch {
        body = "(could not read thrown-response body)";
      }
      return {
        label,
        threw: "Response",
        status: err.status,
        statusText: err.statusText,
        reauthHeader:
          err.headers.get("X-Shopify-API-Request-Failure-Reauthorize-Url") ??
          err.headers.get("x-shopify-api-request-failure-reauthorize-url"),
        body,
      };
    }
    return {
      label,
      threw: "Error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);

  const rawApiKey = process.env.SHOPIFY_API_KEY ?? "";
  const apiKeyMasked = rawApiKey
    ? `${rawApiKey.slice(0, 6)}…${rawApiKey.slice(-4)} (len ${rawApiKey.length})`
    : "(SHOPIFY_API_KEY not set!)";

  // Run the actual themes query the same way the experiments loader does,
  // bypassing all caching and the ensureScopes helper, so we see the raw
  // result for the current token.
  const themesResult = await describe("themes(first:5)", () =>
    admin.graphql(`#graphql
      query DebugThemes {
        themes(first: 5) { nodes { id name role } }
      }`),
  );

  // A control query that needs no special scope — if this ALSO fails the
  // token itself is bad, not the scope.
  const shopResult = await describe("shop.name", () =>
    admin.graphql(`#graphql
      query DebugShop { shop { name myshopifyDomain } }`),
  );

  const body = {
    shop: session.shop,
    runningAsApiKey: apiKeyMasked,
    expectedApiKeyEndsWith: "b363",
    sessionScope: session.scope ?? null,
    sessionHasAccessToken: Boolean((session as any).accessToken),
    isOnlineToken: Boolean((session as any).isOnline),
    codeExpectsRequiredScopes: REQUIRED_SCOPES,
    themesQuery: themesResult,
    shopQuery: shopResult,
  };

  return new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
};
