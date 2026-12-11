import crypto from "node:crypto";

/**
 * The storefront preview proxy (`/preview-proxy`) re-serves a shop's storefront
 * from our own origin so the Visual Editor can embed it in an iframe — Shopify
 * now sends `X-Frame-Options: DENY` + `frame-ancestors 'none'` on every
 * storefront page, which blocks direct framing.
 *
 * Because the proxy fetches an arbitrary URL on the server, we must make sure a
 * caller can only ever target the shop they're authenticated for — otherwise it
 * becomes an open proxy. The admin page (which IS authenticated) signs the shop
 * domain with the app secret; the proxy verifies that signature before fetching.
 */
function secret(): string {
  return process.env.SHOPIFY_API_SECRET || "";
}

export function signShop(shop: string): string {
  return crypto
    .createHmac("sha256", secret())
    .update(shop.toLowerCase())
    .digest("hex");
}

export function verifyShopSig(shop: string, sig: string): boolean {
  if (!shop || !sig) return false;
  const expected = signShop(shop);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}
