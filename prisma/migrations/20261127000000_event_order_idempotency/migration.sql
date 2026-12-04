-- Purchase-event idempotency against Shopify's at-least-once webhook delivery.
-- Adds a nullable order id to Event and a unique key on
-- (shopDomain, shopifyOrderId, experimentId). Existing rows keep NULL
-- shopifyOrderId; Postgres treats NULLs as distinct, so this is a safe,
-- data-preserving migration (no existing storefront events collide).

-- AlterTable
ALTER TABLE "Event" ADD COLUMN "shopifyOrderId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Event_shopDomain_shopifyOrderId_experimentId_key" ON "Event"("shopDomain", "shopifyOrderId", "experimentId");
