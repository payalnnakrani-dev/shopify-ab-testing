import { redirect, type LoaderFunctionArgs } from "@remix-run/node";
import { authenticate, purgeShopSessions } from "../shopify.server";

// Recovery entry point, linked from the Theme chooser error panel.
//
// The failure it fixes: the stored offline token is stale (revoked on a prior
// uninstall) so every Admin API call 403s, but the token-exchange strategy
// keeps reusing it because offline tokens never expire in the DB. We can't ask
// Shopify for scopes with that token (the request itself 403s), so instead we
// purge the shop's sessions and bounce back — the next request has no session,
// forcing a fresh token exchange that mints a working token.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  await purgeShopSessions(session.shop);
  // Next request → no session → token exchange → fresh valid token.
  return redirect("/app/experiments/new");
};
