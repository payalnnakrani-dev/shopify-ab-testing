-- AlterTable
-- Expiring offline access tokens (Shopify migration): the shopify-app-remix
-- library stores the refresh token and its expiry here so it can refresh the
-- access token automatically. Both nullable: existing rows and online sessions
-- have no refresh token.
ALTER TABLE "public"."Session" ADD COLUMN     "refreshToken" TEXT,
ADD COLUMN     "refreshTokenExpires" TIMESTAMP(3);

-- One-time purge of all existing sessions. Every stored token right now is a
-- legacy NON-expiring offline token, which Shopify rejects with 403 on every
-- Admin API call and which the refresh logic won't renew (it has no expiry to
-- trigger on). Deleting them forces a fresh token exchange on each shop's next
-- request, which — with expiringOfflineAccessTokens enabled — mints an
-- EXPIRING token. Token exchange is silent (no merchant consent needed, scopes
-- are already granted), so this does not interrupt merchants.
DELETE FROM "public"."Session";
