import type { ActionFunctionArgs } from "@remix-run/node";
import { authenticate, purgeShopSessions } from "../shopify.server";
import prisma from "../db.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);
  console.log(`webhook: ${topic} for ${shop}`);
  // Purge unconditionally. The previous `if (session)` guard skipped the
  // delete whenever the webhook arrived without a resolvable session (common,
  // since the token is already revoked by uninstall time) — which left a dead
  // offline token in the DB that the token-exchange strategy then reused on
  // reinstall, 403-ing every Admin API call.
  await purgeShopSessions(shop);
  await prisma.shop.updateMany({
    where: { domain: shop },
    data: { uninstalledAt: new Date() },
  });
  return new Response();
};
