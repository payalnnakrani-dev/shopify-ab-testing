import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import prisma from "../db.server";
import {
  isEligibleByTraffic,
  matchesTargeting,
  pickVariant,
  type VisitorContext,
} from "../lib/assignment";

// Public, CORS-open endpoint called by the theme extension on page load.
// GET /api/assign?shop=foo.myshopify.com&v=<visitorId>&url=<landing url>&device=mobile&country=US

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  // Older deployed builds of the theme extension's convertlab.js still send the
  // dev-only `ngrok-skip-browser-warning` header. It's harmless but must be
  // allow-listed or the browser's preflight rejects the whole request. Keep it
  // here even after redeploying the extension (the current script omits it).
  "Access-Control-Allow-Headers": "Content-Type, ngrok-skip-browser-warning",
  "Cache-Control": "no-store",
};

// Crawlers, link unfurlers, uptime checks and preview bots that execute JS also
// hit this endpoint. We don't want them bucketed into an experiment or counted
// as visitors (it pads the denominators and never converts), so we detect them
// by User-Agent and return an empty assignment set without touching the DB.
// Pattern is a trimmed version of the widely used `isbot` list.
const BOT_UA =
  /bot|crawl|spider|slurp|mediapartners|bingpreview|facebookexternalhit|facebot|ia_archiver|embedly|quora link preview|showyoubot|outbrain|pinterest|vkshare|w3c_validator|whatsapp|telegrambot|discordbot|slackbot|linkedinbot|twitterbot|applebot|google-inspectiontool|google page speed|lighthouse|headlesschrome|phantomjs|puppeteer|playwright|monitor|uptime|pingdom|statuscake|site24x7|gtmetrix|screaming frog|semrush|ahrefs|mj12bot|dotbot|petalbot|yandex|baiduspider|duckduckbot|sogou|exabot|archive\.org_bot|curl|wget|python-requests|axios|go-http-client|okhttp|java\/|node-fetch|libwww-perl/i;

function isBot(request: Request): boolean {
  const ua = request.headers.get("user-agent") || "";
  if (!ua) return true; // real browsers always send a UA; empty = automated
  return BOT_UA.test(ua);
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

  const url = new URL(request.url);
  const shop = url.searchParams.get("shop");
  const visitorId = url.searchParams.get("v");
  if (!shop || !visitorId) {
    return json({ error: "shop and v required" }, { status: 400, headers: CORS });
  }

  // Bot traffic: respond normally (so the storefront script doesn't error) but
  // don't assign a variant or persist anything. Keeps "Visitors in test" to
  // real browsers. Preview requests from the merchant are always let through.
  const isPreview = url.searchParams.has("preview_exp");
  if (!isPreview && isBot(request)) {
    return json({ visitorId, assignments: [] }, { headers: CORS });
  }

  const ctx: VisitorContext = {
    country: url.searchParams.get("country") || undefined,
    device: (url.searchParams.get("device") as any) || undefined,
    utmSource: url.searchParams.get("utm_source") || undefined,
    landingUrl: url.searchParams.get("url") || undefined,
    isNewVisitor: url.searchParams.get("new") === "1",
  };

  const previewExp = url.searchParams.get("preview_exp") || null;
  const previewVar = url.searchParams.get("preview_var") || null;

  // 1. Candidate experiments: running + for this shop.
  //    In preview mode we also include the one being previewed, even if it's
  //    not running — merchants need to test drafts.
  const candidates = await prisma.experiment.findMany({
    where: {
      shopDomain: shop,
      OR: [
        { status: "running" },
        ...(previewExp ? [{ id: previewExp }] : []),
      ],
    },
    include: { variants: true },
  });

  // 2. Existing assignments for this visitor (so we don't reroll).
  const existing = await prisma.assignment.findMany({
    where: { shopDomain: shop, visitorId, experimentId: { in: candidates.map((e) => e.id) } },
  });
  const existingMap = new Map(existing.map((a) => [a.experimentId, a]));

  const assignments: Array<{
    experimentId: string;
    experimentType: string;
    variantId: string;
    variantKey: string;
    payload: unknown;
  }> = [];

  for (const exp of candidates) {
    // Preview override: force the requested variant, skip persistence so the
    // merchant's visit doesn't skew real metrics.
    if (previewExp && previewVar && exp.id === previewExp) {
      const forced = exp.variants.find((v) => v.key === previewVar);
      if (forced) {
        assignments.push({
          experimentId: exp.id,
          experimentType: exp.type,
          variantId: forced.id,
          variantKey: forced.key,
          payload: forced.payload,
        });
      }
      continue;
    }

    const prior = existingMap.get(exp.id);
    if (prior) {
      const variant = exp.variants.find((v) => v.id === prior.variantId);
      if (variant) {
        assignments.push({
          experimentId: exp.id,
          experimentType: exp.type,
          variantId: variant.id,
          variantKey: variant.key,
          payload: variant.payload,
        });
      }
      continue;
    }
    // Targeting
    if (!matchesTargeting(exp.targeting as any, ctx)) continue;
    // Traffic allocation
    if (!isEligibleByTraffic(visitorId, exp.id, exp.trafficAllocation)) continue;
    // Pick a variant
    const pool = exp.variants.map((v) => ({ id: v.id, key: v.key, weight: v.weight }));
    if (pool.length === 0) continue;
    const chosen = pickVariant(visitorId, exp.id, pool);
    // Persist (best-effort; ignore duplicate inserts from concurrent requests).
    try {
      await prisma.assignment.create({
        data: {
          shopDomain: shop,
          experimentId: exp.id,
          variantId: chosen.id,
          visitorId,
          device: ctx.device,
          country: ctx.country,
          source: ctx.utmSource,
        },
      });
    } catch {
      // Unique violation — another request got there first; fine.
    }
    const variantFull = exp.variants.find((v) => v.id === chosen.id)!;
    assignments.push({
      experimentId: exp.id,
      experimentType: exp.type,
      variantId: variantFull.id,
      variantKey: variantFull.key,
      payload: variantFull.payload,
    });
  }

  return json({ visitorId, assignments }, { headers: CORS });
};

export const action = loader;
