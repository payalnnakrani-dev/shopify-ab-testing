import type { LoaderFunctionArgs } from "@remix-run/node";
import { authenticate, REQUIRED_SCOPES } from "../shopify.server";

// Triggers Shopify's grant-scopes flow for the full required scope set.
// Linked from error states (e.g. the Theme chooser "Couldn't load themes"
// panel) so merchants whose install predates a newly-added scope can
// re-authorize in one click.
//
// scopes.request() does the work: if every listed scope is already granted
// it returns silently (which we reload the Themes page from), otherwise it
// throws a 401 Response carrying the App Bridge reauth header — the embedded
// app's App Bridge client then performs a top-level redirect to Shopify's
// grant page.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { scopes } = await authenticate.admin(request);
  await scopes.request(REQUIRED_SCOPES);
  // All scopes already granted — go back to the experiments page.
  return new Response(null, {
    status: 302,
    headers: { Location: "/app/experiments/new" },
  });
};
