import type { ActionFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  // Reserved for refund/fulfillment-driven revenue corrections.
  await authenticate.webhook(request);
  return new Response();
};
