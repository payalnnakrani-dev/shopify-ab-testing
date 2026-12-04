-- CreateEnum
CREATE TYPE "public"."ExperimentStatus" AS ENUM ('draft', 'scheduled', 'running', 'paused', 'completed', 'archived');

-- CreateEnum
CREATE TYPE "public"."ExperimentType" AS ENUM ('pricing', 'product_page', 'landing_page', 'theme', 'discount', 'shipping', 'cart', 'checkout');

-- CreateEnum
CREATE TYPE "public"."PrimaryKpi" AS ENUM ('conversion_rate', 'revenue_per_visitor', 'average_order_value', 'add_to_cart_rate', 'profit_per_visitor');

-- CreateEnum
CREATE TYPE "public"."EventKind" AS ENUM ('page_view', 'product_view', 'add_to_cart', 'cart_view', 'checkout_start', 'purchase', 'custom');

-- CreateTable
CREATE TABLE "public"."Session" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "isOnline" BOOLEAN NOT NULL DEFAULT false,
    "scope" TEXT,
    "expires" TIMESTAMP(3),
    "accessToken" TEXT NOT NULL,
    "userId" BIGINT,
    "firstName" TEXT,
    "lastName" TEXT,
    "email" TEXT,
    "accountOwner" BOOLEAN NOT NULL DEFAULT false,
    "locale" TEXT,
    "collaborator" BOOLEAN DEFAULT false,
    "emailVerified" BOOLEAN DEFAULT false,

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."Shop" (
    "id" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "plan" TEXT NOT NULL DEFAULT 'starter',
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "attributionWindow" INTEGER NOT NULL DEFAULT 7,
    "dataRetentionDays" INTEGER NOT NULL DEFAULT 365,
    "consentRequired" BOOLEAN NOT NULL DEFAULT false,
    "installedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "uninstalledAt" TIMESTAMP(3),

    CONSTRAINT "Shop_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."Experiment" (
    "id" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "type" "public"."ExperimentType" NOT NULL,
    "status" "public"."ExperimentStatus" NOT NULL DEFAULT 'draft',
    "primaryKpi" "public"."PrimaryKpi" NOT NULL DEFAULT 'conversion_rate',
    "secondaryKpis" JSONB NOT NULL DEFAULT '[]',
    "trafficAllocation" INTEGER NOT NULL DEFAULT 100,
    "targeting" JSONB NOT NULL DEFAULT '{}',
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "stoppedAt" TIMESTAMP(3),
    "winningVariantId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdBy" TEXT,

    CONSTRAINT "Experiment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."Variant" (
    "id" TEXT NOT NULL,
    "experimentId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isControl" BOOLEAN NOT NULL DEFAULT false,
    "weight" INTEGER NOT NULL DEFAULT 50,
    "payload" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "Variant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."Assignment" (
    "id" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "experimentId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "visitorId" TEXT NOT NULL,
    "customerId" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "device" TEXT,
    "country" TEXT,
    "source" TEXT,

    CONSTRAINT "Assignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."Event" (
    "id" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "experimentId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "visitorId" TEXT NOT NULL,
    "sessionId" TEXT,
    "kind" "public"."EventKind" NOT NULL,
    "revenueCents" INTEGER,
    "discountCents" INTEGER,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."OrderAttribution" (
    "id" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "shopifyOrderId" TEXT NOT NULL,
    "experimentId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "visitorId" TEXT,
    "grossRevenueCents" INTEGER NOT NULL,
    "discountsCents" INTEGER NOT NULL DEFAULT 0,
    "refundsCents" INTEGER NOT NULL DEFAULT 0,
    "shippingCents" INTEGER NOT NULL DEFAULT 0,
    "taxesCents" INTEGER NOT NULL DEFAULT 0,
    "costOfGoodsCents" INTEGER NOT NULL DEFAULT 0,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderAttribution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."ProductCost" (
    "id" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "shopifyProductId" TEXT NOT NULL,
    "shopifyVariantId" TEXT,
    "unitCostCents" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductCost_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."AuditLog" (
    "id" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "actor" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Session_shop_idx" ON "public"."Session"("shop");

-- CreateIndex
CREATE UNIQUE INDEX "Shop_domain_key" ON "public"."Shop"("domain");

-- CreateIndex
CREATE INDEX "Experiment_shopDomain_status_idx" ON "public"."Experiment"("shopDomain", "status");

-- CreateIndex
CREATE INDEX "Experiment_shopDomain_type_idx" ON "public"."Experiment"("shopDomain", "type");

-- CreateIndex
CREATE UNIQUE INDEX "Variant_experimentId_key_key" ON "public"."Variant"("experimentId", "key");

-- CreateIndex
CREATE INDEX "Assignment_shopDomain_visitorId_idx" ON "public"."Assignment"("shopDomain", "visitorId");

-- CreateIndex
CREATE INDEX "Assignment_experimentId_variantId_idx" ON "public"."Assignment"("experimentId", "variantId");

-- CreateIndex
CREATE UNIQUE INDEX "Assignment_experimentId_visitorId_key" ON "public"."Assignment"("experimentId", "visitorId");

-- CreateIndex
CREATE INDEX "Event_experimentId_variantId_kind_idx" ON "public"."Event"("experimentId", "variantId", "kind");

-- CreateIndex
CREATE INDEX "Event_shopDomain_occurredAt_idx" ON "public"."Event"("shopDomain", "occurredAt");

-- CreateIndex
CREATE INDEX "Event_visitorId_idx" ON "public"."Event"("visitorId");

-- CreateIndex
CREATE INDEX "OrderAttribution_experimentId_variantId_idx" ON "public"."OrderAttribution"("experimentId", "variantId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderAttribution_shopDomain_shopifyOrderId_experimentId_key" ON "public"."OrderAttribution"("shopDomain", "shopifyOrderId", "experimentId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductCost_shopDomain_shopifyProductId_shopifyVariantId_key" ON "public"."ProductCost"("shopDomain", "shopifyProductId", "shopifyVariantId");

-- CreateIndex
CREATE INDEX "AuditLog_shopDomain_createdAt_idx" ON "public"."AuditLog"("shopDomain", "createdAt");

-- AddForeignKey
ALTER TABLE "public"."Experiment" ADD CONSTRAINT "Experiment_shopDomain_fkey" FOREIGN KEY ("shopDomain") REFERENCES "public"."Shop"("domain") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."Variant" ADD CONSTRAINT "Variant_experimentId_fkey" FOREIGN KEY ("experimentId") REFERENCES "public"."Experiment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."Assignment" ADD CONSTRAINT "Assignment_experimentId_fkey" FOREIGN KEY ("experimentId") REFERENCES "public"."Experiment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."Assignment" ADD CONSTRAINT "Assignment_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "public"."Variant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."Event" ADD CONSTRAINT "Event_experimentId_fkey" FOREIGN KEY ("experimentId") REFERENCES "public"."Experiment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."Event" ADD CONSTRAINT "Event_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "public"."Variant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."OrderAttribution" ADD CONSTRAINT "OrderAttribution_experimentId_fkey" FOREIGN KEY ("experimentId") REFERENCES "public"."Experiment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."OrderAttribution" ADD CONSTRAINT "OrderAttribution_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "public"."Variant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."ProductCost" ADD CONSTRAINT "ProductCost_shopDomain_fkey" FOREIGN KEY ("shopDomain") REFERENCES "public"."Shop"("domain") ON DELETE CASCADE ON UPDATE CASCADE;
