import { redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { Form, useActionData, useFetcher, useLoaderData, useNavigation, useRevalidator } from "@remix-run/react";
import {
  ActionList,
  Badge,
  Banner,
  BlockStack,
  Box,
  Button,
  ButtonGroup,
  Card,
  Collapsible,
  Icon,
  InlineStack,
  Modal,
  Page,
  Popover,
  Select,
  Tabs,
  Tag,
  Text,
  TextField,
} from "@shopify/polaris";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  DeleteIcon,
  DesktopIcon,
  EditIcon,
  ExternalIcon,
  MenuHorizontalIcon,
  MobileIcon,
  PlusIcon,
  RedoIcon,
  RefreshIcon,
  UndoIcon,
} from "@shopify/polaris-icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate, ensureScopes, purgeShopSessions } from "../shopify.server";
import prisma from "../db.server";
import {
  ExperimentTypePicker,
  EXPERIENCE_CARDS,
  type ExperienceCard,
} from "../components/ExperimentTypePicker";
import { TestGroupsBar, GROUP_COLORS, MAX_GROUPS, type Group } from "../components/TestGroupsBar";
import { SampleSizeCalculator } from "../components/SampleSizePlanner";
import { TrafficAllocationManager } from "../components/TrafficAllocationManager";
import { cached, invalidate } from "../lib/server-cache";
import { signShop } from "../utils/preview-proxy.server";

/** A single element edit captured in the Visual Editor for one variant. */
type VisualEdit = {
  selector: string;
  mode: "text" | "html";
  text?: string;
  html?: string;
  hide?: boolean;
  label?: string;
  /** Original text, kept for the saved-edits list / reference. */
  originalText?: string;
};

function describeThrown(err: unknown): string {
  // @shopify/shopify-app-remix wraps upstream 4xx/5xx by `throw new Response(...)`,
  // so the thrown value is often a Response, not an Error. Stringifying a Response
  // yields "[object Response]" — pull status + statusText instead. Do NOT read
  // the body: consuming the Response's stream interferes with shopify-app-remix's
  // re-auth flow (which can replay the thrown Response), and caused /app/experiments/new.data
  // to return a malformed turbo-stream.
  if (err instanceof Response) {
    const hint =
      err.status === 401
        ? " (Unauthorized — install token is invalid or lacks read_themes scope)"
        : err.status === 403
          ? " (Forbidden — read_themes scope not granted to this install)"
          : err.status >= 500
            ? " (Shopify server error)"
            : "";
    return `HTTP ${err.status} ${err.statusText || ""}${hint}`;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

async function loadNewExperimentShopData(admin: any) {
  // Captured so the client can show the real reason the Themes query failed
  // instead of a generic "no themes" message. Set below.
  let themesDiagnostic: string | null = null;
  // Set when a query comes back 401/403 — signals a dead/revoked access token
  // (not a scope problem), which the loader self-heals by purging the session.
  let tokenForbidden = false;
  const [themesRes, templatesRes, pagesRes, productsRes, collectionsRes, blogsRes, deliveryRes] =
    await Promise.all([
      admin.graphql(`#graphql
        query Themes {
          themes(first: 50) {
            nodes { id name role processing createdAt }
          }
        }`).catch((err: unknown) => {
        const msg = describeThrown(err);
        console.error("[app.experiments.new] themes query threw", { error: msg });
        if (err instanceof Response && (err.status === 401 || err.status === 403)) {
          tokenForbidden = true;
        }
        themesDiagnostic = `Request threw: ${msg}`;
        return null;
      }),
      admin.graphql(`#graphql
        query MainThemeTemplates {
          themes(first: 1, roles: [MAIN]) {
            nodes {
              id
              files(filenames: ["templates/*.json", "templates/*.liquid"], first: 100) {
                nodes { filename createdAt }
              }
            }
          }
        }`).catch(() => null),
      admin.graphql(`#graphql
        query Pages {
          pages(first: 50, sortKey: TITLE) {
            nodes { id title handle }
          }
        }`).catch(() => null),
      admin.graphql(`#graphql
        query Products {
          products(first: 100, sortKey: TITLE) {
            nodes {
              id
              title
              handle
              status
              productType
              vendor
              tags
              featuredImage { url altText }
              priceRangeV2 { minVariantPrice { amount currencyCode } }
              compareAtPriceRange { minVariantCompareAtPrice { amount currencyCode } }
              collections(first: 20) { nodes { id title } }
            }
          }
        }`).catch(() => null),
      admin.graphql(`#graphql
        query Collections {
          collections(first: 50, sortKey: TITLE) {
            nodes { id title handle }
          }
        }`).catch(() => null),
      admin.graphql(`#graphql
        query Blogs {
          blogs(first: 20) {
            nodes { id title handle }
          }
        }`).catch(() => null),
      admin.graphql(`#graphql
        query DeliveryProfiles {
          deliveryProfiles(first: 10) {
            nodes {
              id
              name
              default
              profileLocationGroups {
                locationGroupZones(first: 20) {
                  nodes {
                    zone {
                      id
                      name
                      countries { code { countryCode } }
                    }
                    methodDefinitions(first: 20) {
                      nodes {
                        id
                        name
                        active
                        rateProvider {
                          __typename
                          ... on DeliveryRateDefinition {
                            price { amount currencyCode }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }`).catch(() => null),
    ]);

  let themes: Array<{ id: string; name: string; role: string; createdAt: string }> = [];
  try {
    if (themesRes) {
      const themesJson = (await themesRes.json()) as {
        data?: {
          themes?: {
            nodes: Array<{ id: string; name: string; role: string; createdAt: string }>;
          };
        };
        errors?: Array<{
          message: string;
          extensions?: { code?: string; requestId?: string };
        }>;
      };
      if (themesJson.errors?.length) {
        console.error("[app.experiments.new] themes query returned GraphQL errors", {
          errors: themesJson.errors,
        });
        themesDiagnostic = themesJson.errors
          .map((e) => `${e.extensions?.code ?? "ERROR"}: ${e.message}`)
          .join(" | ");
      }
      themes = themesJson.data?.themes?.nodes ?? [];
      if (themes.length === 0 && !themesJson.errors?.length && !themesDiagnostic) {
        console.warn("[app.experiments.new] themes query returned empty nodes without errors");
        themesDiagnostic =
          "Shopify returned data.themes.nodes = [] with no errors. The access token likely lacks read_themes.";
      }
    } else if (!themesDiagnostic) {
      console.warn("[app.experiments.new] themesRes is null — query failed upstream");
      themesDiagnostic = "Themes query returned null response.";
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[app.experiments.new] themes response parse failed", { error: msg });
    themes = [];
    themesDiagnostic = `Response parse failed: ${msg}`;
  }

  // Pull template files from the main theme and bucket them by resource.
  type ThemeTemplate = { name: string; filename: string; createdAt: string; category: string };
  const CATEGORY_FOR_PREFIX: Record<string, string> = {
    index: "Homepage",
    page: "Pages",
    product: "Products",
    collection: "Collections",
    "list-collections": "Collections",
    blog: "Blogs",
    article: "Blogposts",
  };
  let themeTemplates: ThemeTemplate[] = [];
  try {
    const j = templatesRes ? ((await (templatesRes as any).json()) as any) : null;
    const nodes: Array<{ filename: string; createdAt: string }> =
      j?.data?.themes?.nodes?.[0]?.files?.nodes ?? [];
    themeTemplates = nodes
      .map((n) => {
        // "templates/product.alternate.json" → { prefix: "product", name: "product.alternate" }
        const base = n.filename.replace(/^templates\//, "").replace(/\.(json|liquid)$/, "");
        const prefix = base.split(".")[0];
        const category = CATEGORY_FOR_PREFIX[prefix];
        if (!category) return null;
        return {
          name: base,
          filename: n.filename,
          createdAt: n.createdAt,
          category,
        };
      })
      .filter((x): x is ThemeTemplate => x !== null)
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    themeTemplates = [];
  }

  // Build storefront page list — common roots + resolved resources from Admin API.
  type NodeHandle = { id: string; title: string; handle: string };
  async function safeNodes(res: Response | null, key: string): Promise<NodeHandle[]> {
    if (!res) return [];
    try {
      const j = (await res.json()) as any;
      return j?.data?.[key]?.nodes ?? [];
    } catch {
      return [];
    }
  }
  const [pages, products, collections, blogs] = await Promise.all([
    safeNodes(pagesRes as any, "pages"),
    safeNodes(productsRes as any, "products"),
    safeNodes(collectionsRes as any, "collections"),
    safeNodes(blogsRes as any, "blogs"),
  ]);

  const storefrontPaths: Array<{ path: string; label: string; group: string }> = [
    { path: "/", label: "/ (Home Page)", group: "Root" },
    { path: "/products/", label: "/products/", group: "Root" },
    { path: "/collections/", label: "/collections/", group: "Root" },
    { path: "/pages/", label: "/pages/", group: "Root" },
    { path: "/blogs/", label: "/blogs/", group: "Root" },
    { path: "/cart", label: "/cart", group: "Root" },
    { path: "/search", label: "/search", group: "Root" },
    ...products.map((p) => ({
      path: `/products/${p.handle}`,
      label: `/products/${p.handle} — ${p.title}`,
      group: "Products",
    })),
    ...collections.map((c) => ({
      path: `/collections/${c.handle}`,
      label: `/collections/${c.handle} — ${c.title}`,
      group: "Collections",
    })),
    ...pages.map((p) => ({
      path: `/pages/${p.handle}`,
      label: `/pages/${p.handle} — ${p.title}`,
      group: "Pages",
    })),
    ...blogs.map((b) => ({
      path: `/blogs/${b.handle}`,
      label: `/blogs/${b.handle} — ${b.title}`,
      group: "Blogs",
    })),
  ];

  // Build a slim product list for the Price Test picker. Includes the data the
  // UI needs to render rows (image, price, compare-at, status) and to filter
  // (product type, vendor, tags).
  // Shipping profiles → flatten to the shape the UI needs.
  // If the `read_shipping` scope isn't granted yet, deliveryRes will be null
  // or GraphQL will return an access error — we return [] + a scopeMissing flag.
  let shippingProfiles: Array<{
    id: string;
    name: string;
    isDefault: boolean;
    zones: Array<{
      id: string;
      name: string;
      countryCodes: string[];
      rates: Array<{ id: string; name: string; active: boolean; price: string; currency: string }>;
    }>;
  }> = [];
  let shippingScopeMissing = false;
  try {
    if (deliveryRes) {
      const dj = (await (deliveryRes as any).json()) as any;
      if (dj?.errors?.some((e: any) => /access denied|scope/i.test(e?.message || ""))) {
        shippingScopeMissing = true;
      }
      const profNodes: any[] = dj?.data?.deliveryProfiles?.nodes ?? [];
      shippingProfiles = profNodes.map((p) => {
        const zoneMap = new Map<
          string,
          {
            id: string;
            name: string;
            countryCodes: string[];
            rates: Array<{ id: string; name: string; active: boolean; price: string; currency: string }>;
          }
        >();
        for (const lg of p.profileLocationGroups ?? []) {
          for (const lgz of lg?.locationGroupZones?.nodes ?? []) {
            const z = lgz?.zone;
            if (!z?.id) continue;
            if (!zoneMap.has(z.id)) {
              zoneMap.set(z.id, {
                id: String(z.id),
                name: String(z.name || "Zone"),
                countryCodes: Array.isArray(z.countries)
                  ? z.countries
                      .map((c: any) => String(c?.code?.countryCode || ""))
                      .filter(Boolean)
                  : [],
                rates: [],
              });
            }
            const entry = zoneMap.get(z.id)!;
            for (const md of lgz?.methodDefinitions?.nodes ?? []) {
              const prov = md?.rateProvider;
              const price =
                prov?.__typename === "DeliveryRateDefinition" && prov?.price?.amount
                  ? String(prov.price.amount)
                  : "0";
              const currency =
                prov?.__typename === "DeliveryRateDefinition" && prov?.price?.currencyCode
                  ? String(prov.price.currencyCode)
                  : "USD";
              entry.rates.push({
                id: String(md.id || ""),
                name: String(md.name || "Rate"),
                active: Boolean(md.active),
                price,
                currency,
              });
            }
          }
        }
        return {
          id: String(p.id),
          name: String(p.name || "Profile"),
          isDefault: Boolean(p.default),
          zones: Array.from(zoneMap.values()),
        };
      });
    } else {
      shippingScopeMissing = true;
    }
  } catch {
    shippingScopeMissing = true;
  }

  const pricingProducts = (products as any[]).map((p) => ({
    id: String(p.id || ""),
    title: String(p.title || ""),
    handle: String(p.handle || ""),
    status: String(p.status || "ACTIVE"),
    productType: String(p.productType || ""),
    vendor: String(p.vendor || ""),
    tags: Array.isArray(p.tags) ? p.tags.map((t: any) => String(t)) : [],
    collections: Array.isArray(p.collections?.nodes)
      ? p.collections.nodes.map((c: any) => String(c?.title || "")).filter(Boolean)
      : [],
    image: p.featuredImage?.url ? String(p.featuredImage.url) : null,
    price: p.priceRangeV2?.minVariantPrice?.amount
      ? String(p.priceRangeV2.minVariantPrice.amount)
      : "0.00",
    comparePrice: p.compareAtPriceRange?.minVariantCompareAtPrice?.amount
      ? String(p.compareAtPriceRange.minVariantCompareAtPrice.amount)
      : "0.00",
    currency: p.priceRangeV2?.minVariantPrice?.currencyCode || "USD",
  }));

  return {
    themes,
    themesDiagnostic: themes.length === 0 ? themesDiagnostic : null,
    tokenForbidden,
    themeTemplates,
    storefrontPaths,
    pricingProducts,
    shippingProfiles,
    shippingScopeMissing,
  };
}

const EMPTY_BULK = {
  themes: [] as Array<{ id: string; name: string; role: string; createdAt: string }>,
  themesDiagnostic: null as string | null,
  tokenForbidden: false,
  themeTemplates: [] as Array<{ name: string; filename: string; createdAt: string; category: string }>,
  storefrontPaths: [] as Array<{ path: string; label: string; group: string }>,
  pricingProducts: [] as PricingProduct[],
  shippingProfiles: [] as ShippingProfile[],
  shippingScopeMissing: false,
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session, scopes } = await authenticate.admin(request);

  // If the merchant installed before these scopes were added to the TOML, their
  // stored access token doesn't have them and the Admin API returns 403 for the
  // themes / shipping / content queries below. ensureScopes checks the stored
  // session scope and, if any are missing, redirects the embedded app to the
  // Shopify grant page via App Bridge. Throws a Response — Remix will follow it.
  try {
    await ensureScopes(request, session, scopes, [
      "read_themes",
      "read_content",
      "read_shipping",
    ]);
  } catch (err) {
    // A thrown Response means "redirect to grant page" — let Remix handle it.
    if (err instanceof Response) throw err;
    // Any other failure (e.g. Shopify unreachable during the scope check) is
    // non-fatal: fall through and let the themes query surface the real error.
    console.warn("[app.experiments.new] ensureScopes failed", {
      shop: session.shop,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Everything below is best-effort. The Shopify Admin iframe renders a bare
  // "403" page if any throw escapes this loader (shopify-app-remix turns an
  // upstream Admin-API 4xx into a thrown Response that Remix surfaces through
  // the error boundary). So each data source is isolated and errors are
  // logged to Railway instead of propagated.
  const bulkCacheKey = `new-exp:${session.shop}:bulk-v2`;
  let bulk = EMPTY_BULK;
  try {
    bulk = await cached(
      bulkCacheKey,
      5 * 60_000,
      () => loadNewExperimentShopData(admin),
    );
  } catch (err) {
    console.error("[app.experiments.new] bulk shop-data load failed", {
      shop: session.shop,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  // Self-heal a dead access token. If a query came back 401/403 even though
  // the session has scopes, the stored offline token is stale (e.g. revoked on
  // a prior uninstall and reused by the token-exchange strategy). Purge the
  // session so the next request mints a fresh token, then reload once. The
  // __cl_reauth guard stops an infinite loop if the fresh token still fails.
  {
    const u = new URL(request.url);
    if (bulk.tokenForbidden && u.searchParams.get("__cl_reauth") !== "1") {
      invalidate(bulkCacheKey);
      await purgeShopSessions(session.shop);
      u.searchParams.set("__cl_reauth", "1");
      throw redirect(u.pathname + u.search);
    }
  }

  // Don't let an empty themes list (likely a transient auth/scope issue right
  // after reinstall) stay cached for 5 minutes — invalidate so the next
  // request retries fresh.
  if (bulk.themes.length === 0) {
    invalidate(bulkCacheKey);
  }

  const rawName = session.shop.split(".")[0] ?? session.shop;
  const shopName = rawName
    .split(/[-_]/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");

  // Fetch other experiments in this shop so we can derive existing
  // mutually-exclusive groups and offer them in the group picker.
  let otherExperiments: Array<{
    id: string;
    name: string;
    type: string;
    status: string;
    trafficAllocation: number;
    targeting: unknown;
  }> = [];
  try {
    otherExperiments = await prisma.experiment.findMany({
      where: { shopDomain: session.shop },
      select: {
        id: true,
        name: true,
        type: true,
        status: true,
        trafficAllocation: true,
        targeting: true,
      },
      orderBy: { createdAt: "desc" },
    });
  } catch (err) {
    console.error("[app.experiments.new] prisma.experiment.findMany failed", {
      shop: session.shop,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Derive groups from experiments' targeting blobs. We dedupe by NAME (not id)
  // so that stale duplicates from older sessions (which minted a new id under
  // the same name) collapse into one tile. The first seen id wins and becomes
  // the canonical id for that name going forward.
  const byName = new Map<string, { id: string; name: string; experimentIds: string[] }>();
  for (const e of otherExperiments) {
    const g = (e.targeting as any)?.exclusiveGroup;
    if (g?.id && g?.name) {
      const key = String(g.name).trim();
      if (!key) continue;
      const cur = byName.get(key) ?? { id: g.id, name: g.name, experimentIds: [] as string[] };
      cur.experimentIds.push(e.id);
      byName.set(key, cur);
    }
  }
  const exclusiveGroups = Array.from(byName.values());

  // Rough daily-traffic estimate to prefill the sample-size planner: assignments
  // created in the last 30 days, averaged per day. Best-effort — a failure here
  // just leaves the planner's "visitors per day" field blank.
  let avgDailyVisitors = 0;
  try {
    const since = new Date(Date.now() - 30 * 86400000);
    const recent = await prisma.assignment.count({
      where: { shopDomain: session.shop, firstSeenAt: { gte: since } },
    });
    avgDailyVisitors = Math.round(recent / 30);
  } catch (err) {
    console.warn("[app.experiments.new] daily-traffic estimate failed", {
      shop: session.shop,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    ...bulk,
    shopName,
    shopDomain: session.shop,
    storefrontUrl: `https://${session.shop}`,
    avgDailyVisitors,
    // Signed shop for the storefront preview proxy (/preview-proxy). Lets the
    // Visual Editor embed the storefront despite Shopify's frame-ancestors 'none'.
    previewSig: signShop(session.shop),
    otherExperiments: otherExperiments.map((e) => ({
      id: e.id,
      name: e.name,
      type: e.type as string,
      status: e.status as string,
      trafficAllocation: e.trafficAllocation,
    })),
    exclusiveGroups,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();

  const name = String(form.get("name") || "").trim();
  const primaryType = String(form.get("type") || "product_page");
  const primaryCardId = String(form.get("cardId") || "");
  if (!name) return { error: "Name is required." };

  // Campaign inclusion % — clamp to 1–100 (0 would make the test eligible to
  // no one). Defaults to 100 when the field is absent.
  let trafficAllocation = parseInt(String(form.get("trafficAllocation") || "100"), 10);
  if (!Number.isFinite(trafficAllocation)) trafficAllocation = 100;
  trafficAllocation = Math.max(1, Math.min(100, trafficAllocation));

  let groups: Group[] = [];
  try {
    groups = JSON.parse(String(form.get("groups") || "[]"));
  } catch {
    groups = [];
  }
  if (groups.length < 2) {
    groups = [
      { key: "control", name: "Control Group", isControl: true, weight: 50 },
      { key: "a", name: "Test Group A", isControl: false, weight: 50 },
    ];
  }
  if (!groups.some((g) => g.isControl)) groups[0].isControl = true;

  let testTypeConfigs: Record<string, any> = {};
  try {
    testTypeConfigs = JSON.parse(String(form.get("testTypeConfigs") || "{}"));
  } catch {
    testTypeConfigs = {};
  }

  let targeting: any = {};
  try {
    targeting = JSON.parse(String(form.get("targeting") || "{}"));
  } catch {
    targeting = {};
  }

  // Staged mutex edits from the picker — detach specific experiments or
  // dissolve whole groups. Applied before the new experiment is created so
  // the group state is consistent by the time this test joins (if it does).
  let mutexRemovals: Record<string, string[]> = {};
  try {
    mutexRemovals = JSON.parse(String(form.get("mutexRemovals") || "{}"));
  } catch {
    mutexRemovals = {};
  }
  let mutexDissolved: string[] = [];
  try {
    mutexDissolved = JSON.parse(String(form.get("mutexDissolved") || "[]"));
  } catch {
    mutexDissolved = [];
  }

  // Collect the ids of every experiment whose exclusiveGroup should be cleared.
  const detachIds = new Set<string>();
  for (const [, ids] of Object.entries(mutexRemovals)) {
    for (const id of ids) detachIds.add(id);
  }
  if (mutexDissolved.length > 0) {
    const dissolvedMembers = await prisma.experiment.findMany({
      where: { shopDomain: session.shop },
      select: { id: true, targeting: true },
    });
    for (const exp of dissolvedMembers) {
      const gid = (exp.targeting as any)?.exclusiveGroup?.id;
      if (gid && mutexDissolved.includes(gid)) detachIds.add(exp.id);
    }
  }
  if (detachIds.size > 0) {
    const toDetach = await prisma.experiment.findMany({
      where: { id: { in: Array.from(detachIds) }, shopDomain: session.shop },
    });
    for (const exp of toDetach) {
      const prev = (exp.targeting as Record<string, unknown> | null) ?? {};
      const { exclusiveGroup: _eg, mutuallyExclusive: _me, ...rest } = prev as any;
      await prisma.experiment.update({
        where: { id: exp.id },
        data: { targeting: rest as any },
      });
    }
  }

  await prisma.shop.upsert({
    where: { domain: session.shop },
    update: {},
    create: { domain: session.shop },
  });

  const exp = await prisma.experiment.create({
    data: {
      shopDomain: session.shop,
      name,
      type: primaryType as any,
      primaryKpi: "conversion_rate",
      trafficAllocation,
      targeting: { ...targeting, cardId: primaryCardId } as any,
      variants: {
        create: groups.map((g) => ({
          key: g.key,
          name: g.name,
          isControl: g.isControl,
          weight: g.weight,
          payload: g.isControl
            ? ({ testTypes: testTypeConfigs } as any)
            : ({ testTypes: pickForGroup(testTypeConfigs, g.key) } as any),
        })),
      },
    },
  });

  invalidate(`dash:${session.shop}`);
  invalidate(`exp-list:${session.shop}`);

  return redirect(`/app/experiments/${exp.id}`);
};

function pickForGroup(allConfigs: Record<string, any>, groupKey: string) {
  const out: Record<string, any> = {};
  for (const [cardId, cfg] of Object.entries(allConfigs)) {
    if (cfg && typeof cfg === "object" && "byGroup" in cfg && cfg.byGroup?.[groupKey] !== undefined) {
      out[cardId] = cfg.byGroup[groupKey];
    }
  }
  return out;
}

export default function NewExperiment() {
  const {
    themes,
    themesDiagnostic,
    themeTemplates,
    shopName,
    storefrontUrl,
    storefrontPaths,
    pricingProducts,
    shippingProfiles,
    shippingScopeMissing,
    otherExperiments,
    exclusiveGroups,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const nav = useNavigation();
  const submitting = nav.state === "submitting";
  const shopify = useAppBridge();

  const [primaryCardId, setPrimaryCardId] = useState<string | null>(null);
  const primaryCard = primaryCardId
    ? EXPERIENCE_CARDS.find((c) => c.id === primaryCardId) ?? null
    : null;

  if (!primaryCard) {
    return (
      <Page fullWidth>
        <BlockStack gap="400">
          <InlineStack align="space-between" blockAlign="center" gap="400" wrap={false}>
            <BlockStack gap="100">
              <Text as="h1" variant="headingLg">
                Welcome to {shopName} 🎉
              </Text>
              <Text as="p" variant="bodyMd" tone="subdued">
                Make more profit from every visitor with A/B testing
              </Text>
            </BlockStack>
          </InlineStack>
          <Card>
            <ExperimentTypePicker
              selectedId=""
              onSelect={(c) => setPrimaryCardId(c.id)}
            />
          </Card>
        </BlockStack>
      </Page>
    );
  }

  return (
    <Builder
      primaryCard={primaryCard}
      resetPrimary={() => setPrimaryCardId(null)}
      themes={themes}
      themesDiagnostic={themesDiagnostic}
      themeTemplates={themeTemplates}
      actionError={actionData?.error}
      submitting={submitting}
      shopify={shopify}
      storefrontUrl={storefrontUrl}
      storefrontPaths={storefrontPaths}
      pricingProducts={pricingProducts}
      shippingProfiles={shippingProfiles}
      shippingScopeMissing={shippingScopeMissing}
      otherExperiments={otherExperiments}
      exclusiveGroups={exclusiveGroups}
    />
  );
}

export type PricingProduct = {
  id: string;
  title: string;
  handle: string;
  status: string;
  productType: string;
  vendor: string;
  tags: string[];
  collections: string[];
  image: string | null;
  price: string;
  comparePrice: string;
  currency: string;
};

export type ShippingRate = {
  id: string;
  name: string;
  active: boolean;
  price: string;
  currency: string;
  description?: string;
  rateType?: "flat" | "carrier";
  shippingType?: "custom" | "standard" | "express";
  // conditional pricing — null / undefined means no condition
  conditional?: {
    basedOn: "weight" | "price";
    min: string;
    max: string;
  } | null;
};
export type ShippingZone = {
  id: string;
  name: string;
  countryCodes: string[];
  rates: ShippingRate[];
};
export type ShippingProfile = {
  id: string;
  name: string;
  isDefault: boolean;
  zones: ShippingZone[];
};

function Builder({
  primaryCard,
  resetPrimary,
  themes,
  themesDiagnostic,
  themeTemplates,
  actionError,
  submitting,
  shopify,
  storefrontUrl,
  storefrontPaths,
  pricingProducts,
  shippingProfiles,
  shippingScopeMissing,
  otherExperiments,
  exclusiveGroups,
}: {
  primaryCard: ExperienceCard;
  resetPrimary: () => void;
  themes: Array<{ id: string; name: string; role: string; createdAt: string }>;
  themesDiagnostic: string | null;
  themeTemplates: Array<{ name: string; filename: string; createdAt: string; category: string }>;
  actionError?: string;
  submitting: boolean;
  shopify: ReturnType<typeof useAppBridge>;
  storefrontUrl: string;
  storefrontPaths: Array<{ path: string; label: string; group: string }>;
  pricingProducts: PricingProduct[];
  shippingProfiles: ShippingProfile[];
  shippingScopeMissing: boolean;
  otherExperiments: Array<{
    id: string;
    name: string;
    type: string;
    status: string;
    trafficAllocation: number;
  }>;
  exclusiveGroups: Array<{ id: string; name: string; experimentIds: string[] }>;
}) {
  // Store's recent daily traffic, for the sample-size planner's duration
  // estimate. Read straight from the route loader (same pattern as VisualEditor).
  const { avgDailyVisitors } = useLoaderData<typeof loader>();
  const [name, setName] = useState(primaryCard.title);
  const [editingName, setEditingName] = useState(false);

  const [groups, setGroups] = useState<Group[]>([
    { key: "control", name: "Control Group", isControl: true, weight: 50 },
    { key: "a", name: "Test Group A", isControl: false, weight: 50 },
  ]);

  // Campaign inclusion % (the experiment's trafficAllocation). 100 = every
  // eligible visitor enters the test; lower values ramp exposure up gradually.
  const [trafficAllocation, setTrafficAllocation] = useState(100);

  // Which test types are stacked onto this experiment (primary + any added)
  const [stackedCardIds, setStackedCardIds] = useState<string[]>([primaryCard.id]);
  const stackedCards = useMemo(
    () => stackedCardIds.map((id) => EXPERIENCE_CARDS.find((c) => c.id === id)!).filter(Boolean),
    [stackedCardIds],
  );

  const [addTypeOpen, setAddTypeOpen] = useState(false);

  // Per-card config, shaped as { byGroup: { groupKey: value } }
  const [configs, setConfigs] = useState<Record<string, { byGroup: Record<string, any> }>>({
    [primaryCard.id]: { byGroup: {} },
  });

  // Audience state — each column holds the selected option VALUES (not labels).
  // The sentinel "all" means "All X" is active.
  const [visitorTypes, setVisitorTypes] = useState<string[]>(["all"]);
  const [countries, setCountries] = useState<string[]>(["all"]);
  const [trafficSources, setTrafficSources] = useState<string[]>(["all"]);
  const [deviceTypes, setDeviceTypes] = useState<string[]>(["all"]);

  // Mutually exclusive + Styles&JS collapsibles
  const [exclusiveGroupId, setExclusiveGroupId] = useState<string | null>(null);
  const [exclusiveGroupName, setExclusiveGroupName] = useState<string | null>(null);
  const selectedGroupName = exclusiveGroupName ?? "";
  // Staged edits for the mutex picker — persisted only when the test is saved.
  // stagedRemovals: groupId -> experimentIds to detach from that group.
  // stagedDissolved: group ids to delete entirely (their remaining members
  // get ungrouped on save).
  const [stagedRemovals, setStagedRemovals] = useState<Record<string, string[]>>({});
  const [stagedDissolved, setStagedDissolved] = useState<string[]>([]);
  // Collect every test type the current draft touches so we can filter the
  // group's existing tests to only those in the same type family.
  const currentTypeFamily = useMemo(() => {
    const set = new Set<string>();
    stackedCards.forEach((c) => {
      if (c?.type) set.add(c.type);
    });
    return set;
  }, [stackedCards]);
  const [stylesOpen, setStylesOpen] = useState(false);
  const [stylesByGroup, setStylesByGroup] = useState<Record<string, { css: string; js: string }>>({});
  const [stylesActiveGroupKey, setStylesActiveGroupKey] = useState<string>("control");
  const [stylesActiveTab, setStylesActiveTab] = useState<"css" | "js">("css");

  // Theme-picker modal
  const [themeModalFor, setThemeModalFor] = useState<string | null>(null);
  const [draftThemeId, setDraftThemeId] = useState<string>("");

  // Visual editor overlay
  const [visualEditorGroup, setVisualEditorGroup] = useState<string | null>(null);
  // Open the editor AND request full screen from inside this click (a genuine
  // user gesture, which the browser requires for the Fullscreen API). The editor
  // element isn't mounted yet, so we fullscreen the whole page; the editor
  // overlay (position:fixed inset:0) then fills it.
  const openVisualEditor = (groupKey: string) => {
    try {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(() => {});
      }
    } catch {
      /* fullscreen blocked by host — the in-editor button still works */
    }
    setVisualEditorGroup(groupKey);
  };
  // Element edits captured in the Visual Editor, keyed by variant (group) key.
  // Serialized into testTypeConfigs.visual_editor.byGroup on submit.
  const [visualEdits, setVisualEdits] = useState<Record<string, VisualEdit[]>>({});
  function saveVisualEdit(groupKey: string, edit: VisualEdit) {
    setVisualEdits((prev) => {
      const list = (prev[groupKey] ?? []).filter((e) => e.selector !== edit.selector);
      return { ...prev, [groupKey]: [...list, edit] };
    });
  }
  function removeVisualEdit(groupKey: string, selector: string) {
    setVisualEdits((prev) => ({
      ...prev,
      [groupKey]: (prev[groupKey] ?? []).filter((e) => e.selector !== selector),
    }));
  }

  function addGroup() {
    if (groups.length >= MAX_GROUPS) return;
    const letterIdx = groups.filter((g) => !g.isControl).length;
    const nextKey = String.fromCharCode("a".charCodeAt(0) + letterIdx);
    const nextLen = groups.length + 1;
    const even = Math.floor(100 / nextLen);
    const next: Group[] = groups.map((g) => ({ ...g, weight: even }));
    next.push({
      key: nextKey,
      name: `Test Group ${String.fromCharCode("A".charCodeAt(0) + letterIdx)}`,
      isControl: false,
      weight: 100 - even * (nextLen - 1),
    });
    setGroups(next);
  }
  function removeGroup(key: string) {
    if (groups.length <= 2) return;
    const g = groups.find((x) => x.key === key);
    if (g?.isControl) return;
    const remaining = groups.filter((x) => x.key !== key);
    const even = Math.floor(100 / remaining.length);
    const rebalanced = remaining.map((x, i) => ({
      ...x,
      weight: i === remaining.length - 1 ? 100 - even * (remaining.length - 1) : even,
    }));
    setGroups(rebalanced);
  }
  function renameGroup(key: string, name: string) {
    setGroups(groups.map((g) => (g.key === key ? { ...g, name } : g)));
  }

  function setConfigForGroup(cardId: string, groupKey: string, value: any) {
    setConfigs((prev) => ({
      ...prev,
      [cardId]: {
        byGroup: { ...(prev[cardId]?.byGroup ?? {}), [groupKey]: value },
      },
    }));
  }

  function removeTestType(cardId: string) {
    if (cardId === primaryCard.id) return; // can't remove primary
    setStackedCardIds(stackedCardIds.filter((id) => id !== cardId));
    setConfigs((prev) => {
      const next = { ...prev };
      delete next[cardId];
      return next;
    });
  }

  function addStackedCard(card: ExperienceCard) {
    if (stackedCardIds.includes(card.id)) return;
    setStackedCardIds([...stackedCardIds, card.id]);
    setConfigs((prev) => ({ ...prev, [card.id]: { byGroup: {} } }));
    setAddTypeOpen(false);
  }

  // Apply staged removals + dissolves on top of the loader-provided groups so
  // the picker UI reflects the user's pending edits.
  const exclusiveGroupsForPicker = useMemo(() => {
    return exclusiveGroups
      .filter((g) => !stagedDissolved.includes(g.id))
      .map((g) => {
        const removed = new Set(stagedRemovals[g.id] ?? []);
        return {
          ...g,
          experimentIds: g.experimentIds.filter((id) => !removed.has(id)),
        };
      });
  }, [exclusiveGroups, stagedDissolved, stagedRemovals]);

  const payload = {
    type: primaryCard.type,
    cardId: primaryCard.id,
    name,
    trafficAllocation: String(trafficAllocation),
    groups: JSON.stringify(groups),
    testTypeConfigs: JSON.stringify(
      // Fold the Visual Editor's element edits into the stored config under a
      // dedicated card key so convertlab.js can apply them per variant at runtime.
      Object.values(visualEdits).some((list) => list.length)
        ? { ...configs, visual_editor: { byGroup: visualEdits } }
        : configs,
    ),
    targeting: JSON.stringify({
      audience: { visitorTypes, countries, trafficSources, deviceTypes },
      stylesJs: { byGroup: stylesByGroup },
      stackedCards: stackedCardIds,
    }),
  };

  return (
    <Page
      backAction={{ content: "Back", onAction: resetPrimary }}
      title=""
    >
      <Form method="post">
        {/* Hidden inputs that carry all the builder state to the action */}
        {Object.entries(payload).map(([k, v]) => (
          <input key={k} type="hidden" name={k} value={v ?? ""} />
        ))}

        <BlockStack gap="400">
          {/* Editable title bar */}
          <InlineStack gap="200" blockAlign="center">
            {editingName ? (
              <div style={{ minWidth: 280 }}>
                <TextField
                  label=""
                  labelHidden
                  value={name}
                  onChange={setName}
                  autoFocus
                  onBlur={() => setEditingName(false)}
                  autoComplete="off"
                />
              </div>
            ) : (
              <>
                <Text as="h1" variant="headingLg">
                  {name}
                </Text>
                <Button
                  variant="plain"
                  icon={EditIcon}
                  onClick={() => setEditingName(true)}
                  accessibilityLabel="Rename test"
                />
              </>
            )}
          </InlineStack>

          {actionError ? <Banner tone="critical">{actionError}</Banner> : null}

          {/* Test groups card */}
          <Card>
            <BlockStack gap="300">
              <BlockStack gap="050">
                <Text as="h2" variant="headingMd">
                  Choose the number of test groups
                </Text>
                <InlineStack gap="150" blockAlign="start">
                  <InfoDot />
                  <Text as="p" variant="bodySm" tone="subdued">
                    Choose how many different {primaryCard.title.toLowerCase()}s you would like to test. We recommend one
                    test group by default, but you can choose up to four.
                  </Text>
                </InlineStack>
              </BlockStack>
              <TestGroupsBar
                groups={groups}
                onAdd={addGroup}
                onRemove={removeGroup}
                onRename={renameGroup}
              />
            </BlockStack>
          </Card>

          {/* Traffic Allocation Manager */}
          <TrafficAllocationManager
            groups={groups}
            onGroupsChange={setGroups}
            trafficAllocation={trafficAllocation}
            onTrafficAllocationChange={setTrafficAllocation}
            onReset={() => {
              const even = Math.floor(100 / groups.length);
              setGroups(
                groups.map((g, i) => ({
                  ...g,
                  weight:
                    i === groups.length - 1
                      ? 100 - even * (groups.length - 1)
                      : even,
                })),
              );
              setTrafficAllocation(100);
            }}
          />

          {/* Per-stacked-card configuration */}
          {stackedCards.map((card) => (
            <TestTypeSection
              key={card.id}
              card={card}
              groups={groups}
              config={configs[card.id] ?? { byGroup: {} }}
              setConfigForGroup={(groupKey, value) =>
                setConfigForGroup(card.id, groupKey, value)
              }
              themes={themes}
              themeTemplates={themeTemplates}
              canRemove={card.id !== primaryCard.id}
              onRemove={() => removeTestType(card.id)}
              onPickTheme={(groupKey) => {
                setDraftThemeId(configs[card.id]?.byGroup?.[groupKey]?.themeId ?? "");
                setThemeModalFor(`${card.id}::${groupKey}`);
              }}
              onOpenVisualEditor={openVisualEditor}
              storefrontPaths={storefrontPaths}
              storefrontUrl={storefrontUrl}
              pricingProducts={pricingProducts}
              shippingProfiles={shippingProfiles}
              shippingScopeMissing={shippingScopeMissing}
            />
          ))}

          {/* Add Test Type */}
          <Card>
            <InlineStack align="space-between" blockAlign="center">
              <Text as="p" variant="bodyMd">
                Want to test more changes? Combine different test types into one experiment.
              </Text>
              <Button icon={PlusIcon} onClick={() => setAddTypeOpen(true)}>
                Add Test Type
              </Button>
            </InlineStack>
          </Card>

          {/* Target audience */}
          <Card>
            <BlockStack gap="300">
              <InlineStack gap="200" blockAlign="center">
                <Text as="h2" variant="headingMd">
                  Set target audience
                </Text>
                <Badge tone="info">Optional</Badge>
              </InlineStack>
              <InlineStack gap="150" blockAlign="start">
                <InfoDot />
                <Text as="p" variant="bodySm" tone="subdued">
                  Choose whether you would like to run the test only for specific types of audiences
                </Text>
              </InlineStack>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
                  gap: 16,
                }}
              >
                <MultiSelectField
                  label="Visitor types"
                  placeholder="Search visitor types"
                  options={VISITOR_TYPE_OPTIONS}
                  selected={visitorTypes}
                  onChange={setVisitorTypes}
                />
                <MultiSelectField
                  label="Countries"
                  placeholder="Search countries"
                  options={COUNTRY_OPTIONS}
                  selected={countries}
                  onChange={setCountries}
                />
                <MultiSelectField
                  label="Traffic sources"
                  placeholder="Search traffic sources"
                  options={TRAFFIC_SOURCE_OPTIONS}
                  selected={trafficSources}
                  onChange={setTrafficSources}
                />
                <MultiSelectField
                  label="Device type"
                  placeholder="Search device type"
                  options={DEVICE_TYPE_OPTIONS}
                  selected={deviceTypes}
                  onChange={setDeviceTypes}
                />
              </div>
            </BlockStack>
          </Card>

          {/* Sample-size & duration planner */}
          <SampleSizeCalculator
            defaultDailyVisitors={avgDailyVisitors}
            variants={groups.length}
          />

          {/* Styles & Javascript — collapsible */}
          <Card>
            <BlockStack gap="200">
              <InlineStack align="space-between" blockAlign="center">
                <InlineStack gap="200" blockAlign="center">
                  <Text as="h2" variant="headingMd">
                    Styles &amp; Javascript
                  </Text>
                  <Badge tone="info">Optional</Badge>
                </InlineStack>
                <Button
                  variant="plain"
                  icon={stylesOpen ? ChevronUpIcon : ChevronDownIcon}
                  onClick={() => setStylesOpen(!stylesOpen)}
                  accessibilityLabel="Toggle"
                />
              </InlineStack>
              <InlineStack gap="150" blockAlign="start">
                <InfoDot />
                <Text as="p" variant="bodySm" tone="subdued">
                  Use custom CSS and JavaScript to modify your site&apos;s look and behavior.
                </Text>
              </InlineStack>
              <Collapsible id="styles" open={stylesOpen}>
                <Box paddingBlockStart="200">
                  <StylesJsEditor
                    groups={groups}
                    byGroup={stylesByGroup}
                    setByGroup={setStylesByGroup}
                    activeGroupKey={stylesActiveGroupKey}
                    setActiveGroupKey={setStylesActiveGroupKey}
                    activeTab={stylesActiveTab}
                    setActiveTab={setStylesActiveTab}
                  />
                </Box>
              </Collapsible>
            </BlockStack>
          </Card>

          <InlineStack align="end" gap="200">
            <Button onClick={resetPrimary}>Cancel</Button>
            <Button submit variant="primary" loading={submitting}>
              Create test
            </Button>
          </InlineStack>
        </BlockStack>
      </Form>

      {/* Add Test Type modal */}
      <Modal
        open={addTypeOpen}
        onClose={() => setAddTypeOpen(false)}
        title="Add test type"
        size="large"
      >
        <Modal.Section>
          <ExperimentTypePicker
            selectedId=""
            onSelect={(c) => addStackedCard(c)}
            disabledIds={stackedCardIds}
          />
        </Modal.Section>
      </Modal>

      {/* Theme picker modal */}
      {themeModalFor !== null ? (
        <ThemeChooserModal
          themes={themes}
          themesDiagnostic={themesDiagnostic}
          initialThemeId={draftThemeId}
          onClose={() => setThemeModalFor(null)}
          onPick={(theme) => {
            const [cardId, groupKey] = themeModalFor.split("::");
            setConfigForGroup(cardId, groupKey, {
              themeId: theme.id,
              themeName: theme.name,
            });
            setThemeModalFor(null);
          }}
        />
      ) : null}

      {visualEditorGroup !== null ? (
        <VisualEditor
          groups={groups}
          activeGroupKey={visualEditorGroup}
          setActiveGroupKey={setVisualEditorGroup}
          testName={name}
          storefrontUrl={storefrontUrl}
          storefrontPaths={storefrontPaths}
          themes={themes}
          visualEdits={visualEdits}
          onSaveEdit={saveVisualEdit}
          onRemoveEdit={removeVisualEdit}
          onClose={() => setVisualEditorGroup(null)}
        />
      ) : null}
    </Page>
  );
}

function TestTypeSection({
  card,
  groups,
  config,
  setConfigForGroup,
  themes,
  themeTemplates,
  canRemove,
  onRemove,
  onPickTheme,
  onOpenVisualEditor,
  storefrontPaths,
  storefrontUrl,
  pricingProducts,
  shippingProfiles,
  shippingScopeMissing,
}: {
  card: ExperienceCard;
  groups: Group[];
  config: { byGroup: Record<string, any> };
  setConfigForGroup: (groupKey: string, value: any) => void;
  themes: Array<{ id: string; name: string; role: string; createdAt: string }>;
  themeTemplates: Array<{ name: string; filename: string; createdAt: string; category: string }>;
  canRemove: boolean;
  onRemove: () => void;
  onPickTheme: (groupKey: string) => void;
  onOpenVisualEditor: (groupKey: string) => void;
  storefrontPaths: Array<{ path: string; label: string; group: string }>;
  storefrontUrl: string;
  pricingProducts: PricingProduct[];
  shippingProfiles: ShippingProfile[];
  shippingScopeMissing: boolean;
}) {
  const [open, setOpen] = useState(true);
  // For price_test / shipping_rates the "done" badge reflects whether the per-group
  // overrides are populated; for everything else we keep the old per-group scalar check.
  const filled =
    card.id === "price_test"
      ? (() => {
          const testGroups = groups.filter((g) => !g.isControl);
          return testGroups.length > 0 && testGroups.every((g) => {
            const v = config.byGroup?.[g.key];
            if (!v || typeof v !== "object") return false;
            const prices = (v as any).prices as Record<string, { price?: string; comparePrice?: string }> | undefined;
            if (!prices) return false;
            return Object.values(prices).some((p) => (p?.price ?? "").toString().trim() !== "");
          });
        })()
      : card.id === "shipping_rates"
      ? (() => {
          const controlKey = groups.find((g) => g.isControl)?.key ?? "control";
          const ids = config.byGroup?.[controlKey]?.zoneIds;
          return Array.isArray(ids) && ids.length > 0;
        })()
      : groups.every((g) => config.byGroup?.[g.key] !== undefined && config.byGroup?.[g.key] !== "");

  return (
    <Card>
      <BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center">
          <InlineStack gap="200" blockAlign="center">
            <Text as="h2" variant="headingMd">
              {card.title}
            </Text>
            {filled ? <Badge tone="success">Done</Badge> : null}
          </InlineStack>
          <InlineStack gap="100">
            {canRemove ? (
              <Button
                variant="plain"
                tone="critical"
                icon={DeleteIcon}
                onClick={onRemove}
                accessibilityLabel="Remove test type"
              />
            ) : null}
            <Button
              variant="plain"
              icon={open ? ChevronUpIcon : ChevronDownIcon}
              onClick={() => setOpen(!open)}
              accessibilityLabel="Toggle"
            />
          </InlineStack>
        </InlineStack>

        <Collapsible id={`tt-${card.id}`} open={open}>
          <Box paddingBlockStart="200">
            <TestTypeBody
              card={card}
              groups={groups}
              config={config}
              setConfigForGroup={setConfigForGroup}
              themes={themes}
              themeTemplates={themeTemplates}
              onPickTheme={onPickTheme}
              onOpenVisualEditor={onOpenVisualEditor}
              storefrontPaths={storefrontPaths}
              storefrontUrl={storefrontUrl}
              pricingProducts={pricingProducts}
              shippingProfiles={shippingProfiles}
              shippingScopeMissing={shippingScopeMissing}
            />
          </Box>
        </Collapsible>
      </BlockStack>
    </Card>
  );
}

function TestTypeBody({
  card,
  groups,
  config,
  setConfigForGroup,
  themes,
  themeTemplates,
  onPickTheme,
  onOpenVisualEditor,
  storefrontPaths,
  storefrontUrl,
  pricingProducts,
  shippingProfiles,
  shippingScopeMissing,
}: {
  card: ExperienceCard;
  groups: Group[];
  config: { byGroup: Record<string, any> };
  setConfigForGroup: (groupKey: string, value: any) => void;
  themes: Array<{ id: string; name: string; role: string; createdAt: string }>;
  themeTemplates: Array<{ name: string; filename: string; createdAt: string; category: string }>;
  onPickTheme: (groupKey: string) => void;
  onOpenVisualEditor: (groupKey: string) => void;
  storefrontPaths: Array<{ path: string; label: string; group: string }>;
  storefrontUrl: string;
  pricingProducts: PricingProduct[];
  shippingProfiles: ShippingProfile[];
  shippingScopeMissing: boolean;
}) {
  // Theme test — grid of theme-slot cards per group + embed-status check
  if (card.id === "theme_change") {
    return (
      <ThemeTestBody
        groups={groups}
        config={config}
        themes={themes}
        storefrontUrl={storefrontUrl}
        onPickTheme={onPickTheme}
      />
    );
  }

  // Split URL / URL Redirect — rule-based UI with Simple/Advanced modal
  if (card.id === "split_url") {
    return (
      <UrlRedirectBody
        groups={groups}
        config={config}
        setConfigForGroup={setConfigForGroup}
        storefrontPaths={storefrontPaths}
        storefrontUrl={storefrontUrl}
      />
    );
  }

  // Custom Code / Styles & JS — group dropdown + CSS/JS pill tabs + single textarea
  if (card.id === "styles_js") {
    return (
      <CustomCodeBody
        groups={groups}
        config={config}
        setConfigForGroup={setConfigForGroup}
      />
    );
  }

  // Template changes — card-per-group with "Select a Template" button that opens a tabbed modal
  if (card.id === "template_changes") {
    return (
      <TemplateTestBody
        groups={groups}
        config={config}
        setConfigForGroup={setConfigForGroup}
        themeTemplates={themeTemplates}
      />
    );
  }

  // Price Test — Intelligems-style product picker + per-group pricing table
  if (card.id === "price_test") {
    return (
      <PriceTestBody
        groups={groups}
        config={config}
        setConfigForGroup={setConfigForGroup}
        pricingProducts={pricingProducts}
      />
    );
  }

  // Shipping — profile picker + per-group rate editor, Intelligems-style
  if (card.id === "shipping_rates") {
    return (
      <ShippingTestBody
        groups={groups}
        config={config}
        setConfigForGroup={setConfigForGroup}
        shippingProfiles={shippingProfiles}
        shippingScopeMissing={shippingScopeMissing}
      />
    );
  }

  // Visual Editor — placeholder with per-group open buttons
  if (card.id === "visual_editor") {
    return (
      <BlockStack gap="300">
        <Text as="p" variant="bodySm" tone="subdued">
          You can edit each variant using the Visual Editor.
        </Text>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
            gap: 10,
          }}
        >
          {groups.map((g, i) => (
            <InlineStack
              key={g.key}
              align="space-between"
              blockAlign="center"
              gap="200"
            >
              <InlineStack gap="150" blockAlign="center">
                <div
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: 4,
                    background: GROUP_COLORS[i % GROUP_COLORS.length],
                    color: "white",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: 12,
                    fontWeight: 700,
                  }}
                >
                  {g.isControl ? "C" : g.key.toUpperCase()}
                </div>
                <Text as="span" fontWeight="semibold">
                  {g.name}
                </Text>
              </InlineStack>
              {!g.isControl ? (
                <Button onClick={() => onOpenVisualEditor(g.key)}>
                  Open Visual Editor
                </Button>
              ) : null}
            </InlineStack>
          ))}
        </div>
      </BlockStack>
    );
  }

  return (
    <Text as="p" variant="bodySm" tone="subdued">
      Configuration for {card.title} coming soon.
    </Text>
  );
}

function PriceTestBody({
  groups,
  config,
  setConfigForGroup,
  pricingProducts,
}: {
  groups: Group[];
  config: { byGroup: Record<string, any> };
  setConfigForGroup: (groupKey: string, value: any) => void;
  pricingProducts: PricingProduct[];
}) {
  const controlKey = groups.find((g) => g.isControl)?.key ?? "control";
  const testGroups = groups.filter((g) => !g.isControl);

  const selectedIds: string[] = useMemo(() => {
    const raw = config.byGroup?.[controlKey]?.productIds;
    return Array.isArray(raw) ? raw.map(String) : [];
  }, [config.byGroup, controlKey]);

  const selectedProducts = useMemo(
    () => pricingProducts.filter((p) => selectedIds.includes(p.id)),
    [pricingProducts, selectedIds],
  );

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string | null>("active");
  const [productTypeFilter, setProductTypeFilter] = useState<string | null>(null);
  const [vendorFilter, setVendorFilter] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [collectionFilter, setCollectionFilter] = useState<string | null>(null);
  const [autofillGroupKey, setAutofillGroupKey] = useState<string | null>(null);

  function setGroupConfig(groupKey: string, next: any) {
    setConfigForGroup(groupKey, next);
  }

  function toggleProduct(id: string) {
    const next = selectedIds.includes(id)
      ? selectedIds.filter((x) => x !== id)
      : [...selectedIds, id];
    setGroupConfig(controlKey, {
      ...(config.byGroup?.[controlKey] ?? {}),
      productIds: next,
    });
    if (!next.includes(id)) {
      for (const g of testGroups) {
        const gcfg = config.byGroup?.[g.key] ?? {};
        if (gcfg.prices?.[id]) {
          const nextPrices = { ...gcfg.prices };
          delete nextPrices[id];
          setGroupConfig(g.key, { ...gcfg, prices: nextPrices });
        }
      }
    }
  }

  function setTestPrice(
    groupKey: string,
    pid: string,
    field: "price" | "comparePrice",
    value: string,
  ) {
    const gcfg = config.byGroup?.[groupKey] ?? {};
    const prices = { ...(gcfg.prices ?? {}) };
    prices[pid] = { ...(prices[pid] ?? { price: "", comparePrice: "" }), [field]: value };
    setGroupConfig(groupKey, { ...gcfg, prices });
  }

  function applyAutofill(
    groupKey: string,
    rule: AutofillRule,
  ) {
    const gcfg = config.byGroup?.[groupKey] ?? {};
    const prices: Record<string, { price: string; comparePrice: string }> = { ...(gcfg.prices ?? {}) };
    for (const p of selectedProducts) {
      const basePrice = parseFloat(p.price || "0") || 0;
      const baseCmp = parseFloat(p.comparePrice || "0") || 0;
      const nextPrice = applyRule(basePrice, rule.priceDir, rule.priceAmount, rule.priceUnit, rule.priceRound);
      const nextCmp = applyRule(baseCmp, rule.cmpDir, rule.cmpAmount, rule.cmpUnit, rule.cmpRound);
      prices[p.id] = {
        price: nextPrice.toFixed(2),
        comparePrice: nextCmp.toFixed(2),
      };
    }
    setGroupConfig(groupKey, { ...gcfg, prices });
  }

  const productTypes = useMemo(
    () => Array.from(new Set(pricingProducts.map((p) => p.productType).filter(Boolean))).sort(),
    [pricingProducts],
  );
  const vendors = useMemo(
    () => Array.from(new Set(pricingProducts.map((p) => p.vendor).filter(Boolean))).sort(),
    [pricingProducts],
  );
  const tagValues = useMemo(
    () => Array.from(new Set(pricingProducts.flatMap((p) => p.tags))).sort(),
    [pricingProducts],
  );
  const collectionValues = useMemo(
    () => Array.from(new Set(pricingProducts.flatMap((p) => p.collections))).sort(),
    [pricingProducts],
  );

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return pricingProducts.filter((p) => {
      if (statusFilter === "active" && p.status !== "ACTIVE") return false;
      if (productTypeFilter && p.productType !== productTypeFilter) return false;
      if (vendorFilter && p.vendor !== vendorFilter) return false;
      if (tagFilter && !p.tags.includes(tagFilter)) return false;
      if (collectionFilter && !p.collections.includes(collectionFilter)) return false;
      if (q && !p.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [pricingProducts, search, statusFilter, productTypeFilter, vendorFilter, tagFilter, collectionFilter]);

  const groupsWithMissing = testGroups.filter((g) => {
    const gcfg = config.byGroup?.[g.key];
    const prices = gcfg?.prices ?? {};
    return selectedProducts.some((p) => !(prices[p.id]?.price ?? "").toString().trim());
  });
  const missingWarning = selectedProducts.length > 0 && groupsWithMissing.length > 0;

  const currency = selectedProducts[0]?.currency ?? pricingProducts[0]?.currency ?? "USD";

  const colTemplate = `minmax(260px, 2fr) minmax(110px, 1fr) minmax(110px, 1fr) ${testGroups
    .map(() => "minmax(140px, 1fr) minmax(140px, 1fr)")
    .join(" ")}`;

  return (
    <BlockStack gap="400">
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "2fr 1fr",
          gap: 16,
          alignItems: "flex-start",
        }}
      >
          <BlockStack gap="300">
            <BlockStack gap="100">
              <Text as="h3" variant="headingSm">
                Choose the products you would like to test
              </Text>
              <InlineStack gap="100" blockAlign="start">
                <InfoDot />
                <Text as="p" variant="bodySm" tone="subdued">
                  Choose as many products as you would like to test. You can filter products by tags
                  or collections to search for them more easily.
                </Text>
              </InlineStack>
            </BlockStack>

            <TextField
              label="Search"
              labelHidden
              value={search}
              onChange={setSearch}
              placeholder="Searching in all products"
              prefix="🔍"
              autoComplete="off"
            />

            <InlineStack gap="100" wrap>
              {statusFilter ? (
                <Tag onRemove={() => setStatusFilter(null)}>Status is {statusFilter}</Tag>
              ) : null}
              <PriceFilterChip
                label="Product type"
                options={productTypes}
                value={productTypeFilter}
                onChange={setProductTypeFilter}
              />
              <PriceFilterChip
                label="Collection"
                options={collectionValues}
                value={collectionFilter}
                onChange={setCollectionFilter}
              />
              <PriceFilterChip
                label="Tagged with"
                options={tagValues}
                value={tagFilter}
                onChange={setTagFilter}
              />
              <PriceFilterChip
                label="Vendor"
                options={vendors}
                value={vendorFilter}
                onChange={setVendorFilter}
              />
              {statusFilter || productTypeFilter || tagFilter || vendorFilter || collectionFilter ? (
                <Button
                  variant="plain"
                  onClick={() => {
                    setStatusFilter(null);
                    setProductTypeFilter(null);
                    setTagFilter(null);
                    setVendorFilter(null);
                    setCollectionFilter(null);
                  }}
                >
                  Clear all
                </Button>
              ) : null}
            </InlineStack>

            <div
              style={{
                border: "1px solid var(--p-color-border)",
                borderRadius: 8,
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "28px 48px 1fr 120px 100px",
                  gap: 8,
                  padding: "8px 10px",
                  borderBottom: "1px solid var(--p-color-border)",
                  background: "var(--p-color-bg-surface-secondary)",
                }}
              >
                <div></div>
                <div></div>
                <Text as="span" variant="bodySm" fontWeight="semibold">
                  Product
                </Text>
                <Text as="span" variant="bodySm" fontWeight="semibold">
                  Price
                </Text>
                <Text as="span" variant="bodySm" fontWeight="semibold">
                  Status
                </Text>
              </div>
              <div style={{ maxHeight: 360, overflow: "auto" }}>
                {filteredProducts.length === 0 ? (
                  <div
                    style={{
                      padding: 20,
                      textAlign: "center",
                      color: "var(--p-color-text-subdued)",
                    }}
                  >
                    No products found.
                  </div>
                ) : (
                  filteredProducts.map((p) => {
                    const checked = selectedIds.includes(p.id);
                    const statusLabel = p.status === "ACTIVE" ? "Active" : "Unsupported";
                    return (
                      <div
                        key={p.id}
                        style={{
                          display: "grid",
                          gridTemplateColumns: "28px 48px 1fr 120px 100px",
                          gap: 8,
                          padding: "10px",
                          alignItems: "center",
                          borderBottom: "1px solid var(--p-color-border)",
                        }}
                      >
                        <label style={{ display: "inline-flex", cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleProduct(p.id)}
                          />
                        </label>
                        <div
                          style={{
                            width: 40,
                            height: 40,
                            borderRadius: 6,
                            overflow: "hidden",
                            background: "#f4f4f4",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          {p.image ? (
                            <img
                              src={p.image}
                              alt=""
                              style={{ width: "100%", height: "100%", objectFit: "cover" }}
                            />
                          ) : (
                            <span style={{ fontSize: 10, color: "#999" }}>—</span>
                          )}
                        </div>
                        <Text as="span" variant="bodySm">
                          {p.title}
                        </Text>
                        <Text as="span" variant="bodySm">
                          {p.currency} {parseFloat(p.price).toFixed(3)}
                        </Text>
                        <Badge tone={p.status === "ACTIVE" ? "success" : "warning"}>
                          {statusLabel}
                        </Badge>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </BlockStack>

          <div
            style={{
              border: "1px solid var(--p-color-border)",
              borderRadius: 8,
              padding: 12,
              maxHeight: 520,
              overflow: "auto",
            }}
          >
            <Text as="h4" variant="headingSm">
              Selected products ({selectedProducts.length})
            </Text>
            <div style={{ marginTop: 8 }}>
              {selectedProducts.length === 0 ? (
                <Text as="p" variant="bodySm" tone="subdued">
                  None yet.
                </Text>
              ) : (
                <BlockStack gap="150">
                  {selectedProducts.map((p) => (
                    <InlineStack
                      key={p.id}
                      align="space-between"
                      blockAlign="center"
                      wrap={false}
                      gap="100"
                    >
                      <InlineStack gap="150" blockAlign="center" wrap={false}>
                        <div
                          style={{
                            width: 28,
                            height: 28,
                            borderRadius: 4,
                            overflow: "hidden",
                            background: "#f4f4f4",
                          }}
                        >
                          {p.image ? (
                            <img
                              src={p.image}
                              alt=""
                              style={{ width: "100%", height: "100%", objectFit: "cover" }}
                            />
                          ) : null}
                        </div>
                        <Text as="span" variant="bodySm">
                          {p.title}
                        </Text>
                      </InlineStack>
                      <Button
                        variant="plain"
                        icon={DeleteIcon}
                        onClick={() => toggleProduct(p.id)}
                        accessibilityLabel="Remove"
                      />
                    </InlineStack>
                  ))}
                </BlockStack>
              )}
            </div>
          </div>
      </div>
      {selectedProducts.length > 0 ? (
        <BlockStack gap="300">
          <BlockStack gap="100">
            <Text as="h3" variant="headingSm">
              Set product prices for each test group
            </Text>
            <InlineStack gap="100" blockAlign="start">
              <InfoDot />
              <Text as="p" variant="bodySm" tone="subdued">
                You can input the price of each product individually or use the 'Autofill Prices'
                button to apply price rules to multiple products simultaneously.
              </Text>
            </InlineStack>
          </BlockStack>

          <InlineStack align="end">
            <Button
              onClick={() => setAutofillGroupKey(testGroups[0]?.key ?? null)}
              disabled={!testGroups[0]}
            >
              Autofill products pricing
            </Button>
          </InlineStack>

          <div
            style={{
              border: "1px solid var(--p-color-border)",
              borderRadius: 8,
              overflow: "hidden",
            }}
          >
            {/* Group header row */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: colTemplate,
                background: "var(--p-color-bg-surface-secondary)",
                borderBottom: "1px solid var(--p-color-border)",
              }}
            >
              <div style={{ padding: "8px 12px" }}></div>
              <div style={{ padding: "8px 12px", gridColumn: "span 2" }}>
                <Text as="span" variant="bodySm" fontWeight="semibold">
                  Control Group
                </Text>
              </div>
              {testGroups.map((g) => (
                <div
                  key={g.key}
                  style={{ padding: "8px 12px", gridColumn: "span 2" }}
                >
                  <Text as="span" variant="bodySm" fontWeight="semibold">
                    {g.name}
                  </Text>
                </div>
              ))}
            </div>

            {/* Column header row */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: colTemplate,
                background: "var(--p-color-bg-surface-secondary)",
                borderBottom: "1px solid var(--p-color-border)",
              }}
            >
              <div style={{ padding: "6px 12px" }}>
                <Text as="span" variant="bodySm" fontWeight="semibold">
                  Product
                </Text>
              </div>
              <div style={{ padding: "6px 12px" }}>
                <Text as="span" variant="bodySm" fontWeight="semibold">
                  Price
                </Text>
              </div>
              <div style={{ padding: "6px 12px" }}>
                <Text as="span" variant="bodySm" fontWeight="semibold">
                  Compare Price
                </Text>
              </div>
              {testGroups.map((g) => (
                <div
                  key={g.key + "head"}
                  style={{
                    display: "grid",
                    gridColumn: "span 2",
                    gridTemplateColumns: "1fr 1fr",
                  }}
                >
                  <div style={{ padding: "6px 12px" }}>
                    <Text as="span" variant="bodySm" fontWeight="semibold">
                      Price
                    </Text>
                  </div>
                  <div style={{ padding: "6px 12px" }}>
                    <Text as="span" variant="bodySm" fontWeight="semibold">
                      Compare Price
                    </Text>
                  </div>
                </div>
              ))}
            </div>

            {selectedProducts.map((p) => (
              <div
                key={p.id}
                style={{
                  display: "grid",
                  gridTemplateColumns: colTemplate,
                  borderTop: "1px solid var(--p-color-border)",
                  alignItems: "center",
                }}
              >
                <div
                  style={{
                    padding: "10px 12px",
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                  }}
                >
                  <div
                    style={{
                      width: 32,
                      height: 32,
                      borderRadius: 4,
                      overflow: "hidden",
                      background: "#f4f4f4",
                      flexShrink: 0,
                    }}
                  >
                    {p.image ? (
                      <img
                        src={p.image}
                        alt=""
                        style={{ width: "100%", height: "100%", objectFit: "cover" }}
                      />
                    ) : null}
                  </div>
                  <Text as="span" variant="bodySm">
                    {p.title}
                  </Text>
                </div>
                <div style={{ padding: "10px 12px" }}>
                  <Text as="span" variant="bodySm">
                    {p.currency} {parseFloat(p.price).toFixed(3)}
                  </Text>
                </div>
                <div style={{ padding: "10px 12px" }}>
                  <Text as="span" variant="bodySm">
                    {p.currency} {parseFloat(p.comparePrice).toFixed(3)}
                  </Text>
                </div>
                {testGroups.map((g) => {
                  const rec =
                    config.byGroup?.[g.key]?.prices?.[p.id] ?? { price: "", comparePrice: "" };
                  return (
                    <div
                      key={g.key + p.id + "row"}
                      style={{
                        display: "grid",
                        gridColumn: "span 2",
                        gridTemplateColumns: "1fr 1fr",
                        gap: 8,
                      }}
                    >
                      <div style={{ padding: "6px 12px" }}>
                        <TextField
                          label=""
                          labelHidden
                          value={rec.price ?? ""}
                          onChange={(v) => setTestPrice(g.key, p.id, "price", v)}
                          autoComplete="off"
                          type="number"
                          placeholder="0.00"
                        />
                      </div>
                      <div style={{ padding: "6px 12px" }}>
                        <TextField
                          label=""
                          labelHidden
                          value={rec.comparePrice ?? ""}
                          onChange={(v) => setTestPrice(g.key, p.id, "comparePrice", v)}
                          autoComplete="off"
                          type="number"
                          placeholder="0.00"
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>

          {missingWarning ? (
            <Banner tone="warning" title="Test group prices missing">
              <p>
                Please fill out the product prices for the test group in order to launch your test.
              </p>
            </Banner>
          ) : null}
        </BlockStack>
      ) : null}

      {autofillGroupKey ? (
        <AutofillModal
          groupName={groups.find((g) => g.key === autofillGroupKey)?.name ?? ""}
          onClose={() => setAutofillGroupKey(null)}
          onApply={(rule) => {
            if (autofillGroupKey) applyAutofill(autofillGroupKey, rule);
            setAutofillGroupKey(null);
          }}
        />
      ) : null}
    </BlockStack>
  );
}

type AutofillRule = {
  priceDir: "decrease" | "increase";
  priceAmount: string;
  priceUnit: "percent" | "fixed";
  priceRound: "none" | "0.99" | "0.95" | "0.50" | "1.00";
  cmpDir: "decrease" | "increase";
  cmpAmount: string;
  cmpUnit: "percent" | "fixed";
  cmpRound: "none" | "0.99" | "0.95" | "0.50" | "1.00";
};

function applyRule(
  base: number,
  dir: "decrease" | "increase",
  amount: string,
  unit: "percent" | "fixed",
  round: "none" | "0.99" | "0.95" | "0.50" | "1.00",
): number {
  const n = parseFloat(amount || "0") || 0;
  let v = base;
  if (unit === "percent") {
    v = dir === "decrease" ? base * (1 - n / 100) : base * (1 + n / 100);
  } else {
    v = dir === "decrease" ? base - n : base + n;
  }
  if (v < 0) v = 0;
  if (round === "none") return v;
  const ends = parseFloat(round);
  const whole = Math.floor(v);
  return whole + ends;
}

function PriceFilterChip({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: string[];
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      active={open}
      activator={
        <button
          type="button"
          onClick={() => setOpen(!open)}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "4px 10px",
            borderRadius: 999,
            border: "1px solid var(--p-color-border)",
            background: value ? "var(--p-color-bg-surface-selected)" : "white",
            fontSize: 12,
            cursor: "pointer",
          }}
        >
          {value ? `${label}: ${value}` : label}
          <span style={{ width: 14, height: 14, display: "inline-flex" }}>
            <Icon source={ChevronDownIcon} />
          </span>
        </button>
      }
      onClose={() => setOpen(false)}
    >
      <ActionList
        actionRole="menuitem"
        items={options.map((o) => ({
          content: o || "(empty)",
          onAction: () => {
            onChange(o);
            setOpen(false);
          },
        }))}
      />
    </Popover>
  );
}

function AutofillModal({
  groupName,
  onClose,
  onApply,
}: {
  groupName: string;
  onClose: () => void;
  onApply: (rule: AutofillRule) => void;
}) {
  const [priceDir, setPriceDir] = useState<"decrease" | "increase">("decrease");
  const [priceAmount, setPriceAmount] = useState("0");
  const [priceUnit, setPriceUnit] = useState<"percent" | "fixed">("percent");
  const [priceRound, setPriceRound] =
    useState<"none" | "0.99" | "0.95" | "0.50" | "1.00">("none");

  const [cmpDir, setCmpDir] = useState<"decrease" | "increase">("decrease");
  const [cmpAmount, setCmpAmount] = useState("0");
  const [cmpUnit, setCmpUnit] = useState<"percent" | "fixed">("percent");
  const [cmpRound, setCmpRound] =
    useState<"none" | "0.99" | "0.95" | "0.50" | "1.00">("none");

  return (
    <Modal
      open
      onClose={onClose}
      title="Autofill product pricing"
      primaryAction={{
        content: "Apply",
        onAction: () =>
          onApply({
            priceDir,
            priceAmount,
            priceUnit,
            priceRound,
            cmpDir,
            cmpAmount,
            cmpUnit,
            cmpRound,
          }),
      }}
      secondaryActions={[{ content: "Cancel", onAction: onClose }]}
    >
      <Modal.Section>
        <BlockStack gap="300">
          <Text as="h4" variant="headingSm">
            {groupName}
          </Text>
          <AutofillRow
            label="Price"
            dir={priceDir}
            setDir={setPriceDir}
            amount={priceAmount}
            setAmount={setPriceAmount}
            unit={priceUnit}
            setUnit={setPriceUnit}
            round={priceRound}
            setRound={setPriceRound}
          />
          <AutofillRow
            label="Compare price"
            dir={cmpDir}
            setDir={setCmpDir}
            amount={cmpAmount}
            setAmount={setCmpAmount}
            unit={cmpUnit}
            setUnit={setCmpUnit}
            round={cmpRound}
            setRound={setCmpRound}
          />
        </BlockStack>
      </Modal.Section>
    </Modal>
  );
}

function AutofillRow({
  label,
  dir,
  setDir,
  amount,
  setAmount,
  unit,
  setUnit,
  round,
  setRound,
}: {
  label: string;
  dir: "decrease" | "increase";
  setDir: (v: "decrease" | "increase") => void;
  amount: string;
  setAmount: (v: string) => void;
  unit: "percent" | "fixed";
  setUnit: (v: "percent" | "fixed") => void;
  round: "none" | "0.99" | "0.95" | "0.50" | "1.00";
  setRound: (v: "none" | "0.99" | "0.95" | "0.50" | "1.00") => void;
}) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "110px 1fr 1fr 1fr 1fr",
        gap: 10,
        alignItems: "end",
      }}
    >
      <Text as="span" variant="bodySm">
        {label}
      </Text>
      <Select
        label=""
        labelHidden
        options={[
          { label: "Decrease", value: "decrease" },
          { label: "Increase", value: "increase" },
        ]}
        value={dir}
        onChange={(v) => setDir(v as any)}
      />
      <TextField
        label=""
        labelHidden
        value={amount}
        onChange={setAmount}
        type="number"
        autoComplete="off"
      />
      <Select
        label=""
        labelHidden
        options={[
          { label: "%", value: "percent" },
          { label: "$", value: "fixed" },
        ]}
        value={unit}
        onChange={(v) => setUnit(v as any)}
      />
      <Select
        label=""
        labelHidden
        options={[
          { label: "Don't round", value: "none" },
          { label: "Round to X.99", value: "0.99" },
          { label: "Round to X.95", value: "0.95" },
          { label: "Round to X.50", value: "0.50" },
          { label: "Round to X.00", value: "1.00" },
        ]}
        value={round}
        onChange={(v) => setRound(v as any)}
      />
    </div>
  );
}

function ShippingTestBody({
  groups,
  config,
  setConfigForGroup,
  shippingProfiles,
  shippingScopeMissing,
}: {
  groups: Group[];
  config: { byGroup: Record<string, any> };
  setConfigForGroup: (groupKey: string, value: any) => void;
  shippingProfiles: ShippingProfile[];
  shippingScopeMissing: boolean;
}) {
  const controlKey = groups.find((g) => g.isControl)?.key ?? "control";
  const testGroups = groups.filter((g) => !g.isControl);

  const selectedZoneIds: string[] = useMemo(() => {
    const raw = config.byGroup?.[controlKey]?.zoneIds;
    return Array.isArray(raw) ? raw.map(String) : [];
  }, [config.byGroup, controlKey]);

  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    // Expand first profile by default so zones are visible.
    const first = shippingProfiles[0]?.id;
    return first ? { [first]: true } : {};
  });

  function toggleZone(zoneId: string) {
    const next = selectedZoneIds.includes(zoneId)
      ? selectedZoneIds.filter((x) => x !== zoneId)
      : [...selectedZoneIds, zoneId];
    setConfigForGroup(controlKey, {
      ...(config.byGroup?.[controlKey] ?? {}),
      zoneIds: next,
    });
    // Drop any stored test-group rate overrides for the removed zone.
    if (!next.includes(zoneId)) {
      for (const g of testGroups) {
        const gcfg = config.byGroup?.[g.key] ?? {};
        if (gcfg.rates?.[zoneId]) {
          const nextRates = { ...gcfg.rates };
          delete nextRates[zoneId];
          setConfigForGroup(g.key, { ...gcfg, rates: nextRates });
        }
      }
    }
  }
  function toggleProfileZones(profile: ShippingProfile, check: boolean) {
    const ids = profile.zones.map((z) => z.id);
    const base = new Set(selectedZoneIds);
    if (check) ids.forEach((id) => base.add(id));
    else ids.forEach((id) => base.delete(id));
    setConfigForGroup(controlKey, {
      ...(config.byGroup?.[controlKey] ?? {}),
      zoneIds: Array.from(base),
    });
  }

  function getTestRates(
    groupKey: string,
    zoneId: string,
    fallbackRates: ShippingRate[],
  ): ShippingRate[] {
    const r = config.byGroup?.[groupKey]?.rates?.[zoneId];
    if (Array.isArray(r)) return r;
    // Seed with control's existing rates so the merchant edits from baseline.
    return fallbackRates.map((x) => ({ ...x }));
  }
  function setTestRates(groupKey: string, zoneId: string, next: ShippingRate[]) {
    const gcfg = config.byGroup?.[groupKey] ?? {};
    const rates = { ...(gcfg.rates ?? {}) };
    rates[zoneId] = next;
    setConfigForGroup(groupKey, { ...gcfg, rates });
  }

  const allZones = shippingProfiles.flatMap((p) =>
    p.zones.map((z) => ({ profile: p, zone: z })),
  );
  const selectedZonePairs = allZones.filter(({ zone }) => selectedZoneIds.includes(zone.id));

  if (shippingScopeMissing || shippingProfiles.length === 0) {
    return (
      <Banner tone="warning" title="Shipping profiles unavailable">
        <p>
          ConvertLab needs the <code>read_shipping</code> scope to list your shipping profiles.
          Reinstall the app from the Shopify admin to grant it. Then come back and refresh this
          page.
        </p>
      </Banner>
    );
  }

  return (
    <BlockStack gap="400">
      <BlockStack gap="150">
        <Text as="h3" variant="headingSm">
          Select a shipping profile
        </Text>
        <InlineStack gap="100" blockAlign="start">
          <InfoDot />
          <Text as="p" variant="bodySm" tone="subdued">
            Select the profiles you'd like to test. The rates will be hidden and temporarily
            removed while the test is active and replaced by ConvertLab rates.
          </Text>
        </InlineStack>

        <div
          style={{
            border: "1px solid var(--p-color-border)",
            borderRadius: 8,
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "10px 12px",
              background: "var(--p-color-bg-surface-secondary)",
              borderBottom: "1px solid var(--p-color-border)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Text as="span" variant="bodySm" fontWeight="semibold">
              Shipping Profiles
            </Text>
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "28px 1fr 160px",
              padding: "8px 12px",
              borderBottom: "1px solid var(--p-color-border)",
              background: "var(--p-color-bg-surface-secondary)",
            }}
          >
            <div></div>
            <Text as="span" variant="bodySm" fontWeight="semibold">
              Profiles
            </Text>
            <Text as="span" variant="bodySm" fontWeight="semibold">
              Shipping zones
            </Text>
          </div>

          {shippingProfiles.map((profile) => {
            const allZoneIds = profile.zones.map((z) => z.id);
            const allChecked =
              allZoneIds.length > 0 && allZoneIds.every((id) => selectedZoneIds.includes(id));
            const someChecked =
              !allChecked && allZoneIds.some((id) => selectedZoneIds.includes(id));
            const open = expanded[profile.id] ?? false;
            return (
              <div key={profile.id}>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "28px 1fr 160px",
                    padding: "10px 12px",
                    borderBottom: "1px solid var(--p-color-border)",
                    alignItems: "center",
                    cursor: "pointer",
                  }}
                  onClick={() =>
                    setExpanded((p) => ({ ...p, [profile.id]: !open }))
                  }
                >
                  <input
                    type="checkbox"
                    checked={allChecked}
                    ref={(el) => {
                      if (el) el.indeterminate = someChecked;
                    }}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => toggleProfileZones(profile, e.currentTarget.checked)}
                  />
                  <Text as="span" variant="bodySm" fontWeight="semibold">
                    {profile.name}
                  </Text>
                  <Text as="span" variant="bodySm" tone="subdued">
                    {profile.zones.length} Zone{profile.zones.length === 1 ? "" : "s"}
                  </Text>
                </div>

                {open
                  ? profile.zones.map((z) => (
                      <div
                        key={z.id}
                        style={{
                          display: "grid",
                          gridTemplateColumns: "28px 28px 1fr 160px",
                          padding: "10px 12px 10px 24px",
                          borderBottom: "1px solid var(--p-color-border)",
                          alignItems: "center",
                          background: "var(--p-color-bg-surface-secondary)",
                        }}
                      >
                        <div></div>
                        <input
                          type="checkbox"
                          checked={selectedZoneIds.includes(z.id)}
                          onChange={() => toggleZone(z.id)}
                        />
                        <div>
                          <Text as="span" variant="bodySm" fontWeight="semibold">
                            {z.name}
                          </Text>{" "}
                          <Text as="span" variant="bodySm" tone="subdued">
                            ·{" "}
                            {z.countryCodes.length > 0
                              ? z.countryCodes.join(", ")
                              : "No countries"}
                          </Text>
                          <br />
                          <Text as="span" variant="bodySm" tone="subdued">
                            {z.rates.length} Rate{z.rates.length === 1 ? "" : "s"} Available
                          </Text>
                        </div>
                        <div />
                      </div>
                    ))
                  : null}
              </div>
            );
          })}
        </div>
      </BlockStack>

      {selectedZonePairs.length > 0 ? (
        <BlockStack gap="150">
          <Text as="h3" variant="headingSm">
            Set shipping rate for each test group
          </Text>
          <InlineStack gap="100" blockAlign="start">
            <InfoDot />
            <Text as="p" variant="bodySm" tone="subdued">
              You can input the rate of each Shipping zone individually to apply rates rules to
              multiple zones simultaneously.
            </Text>
          </InlineStack>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: `1fr ${testGroups.map(() => "1fr").join(" ")}`,
              gap: 12,
              alignItems: "stretch",
            }}
          >
            {/* Column header row */}
            <div style={{ padding: "8px 0" }}>
              <Text as="span" variant="bodySm" fontWeight="semibold">
                Control Group
              </Text>
            </div>
            {testGroups.map((g) => (
              <div key={g.key + "head"} style={{ padding: "8px 0" }}>
                <Text as="span" variant="bodySm" fontWeight="semibold">
                  {g.name}
                </Text>
              </div>
            ))}

            {/* "Shipping Zones" sub-header */}
            <div
              style={{
                border: "1px solid var(--p-color-border)",
                borderRadius: 8,
                padding: 12,
                background: "var(--p-color-bg-surface)",
              }}
            >
              <Text as="p" variant="bodySm" fontWeight="semibold">
                Shipping Zones
              </Text>
              <div style={{ marginTop: 10 }}>
                {selectedZonePairs.map(({ zone }) => (
                  <ControlZoneBlock key={zone.id} zone={zone} />
                ))}
              </div>
            </div>

            {testGroups.map((g) => (
              <div
                key={g.key + "editor"}
                style={{
                  border: "1px solid var(--p-color-border)",
                  borderRadius: 8,
                  padding: 12,
                  background: "var(--p-color-bg-surface)",
                }}
              >
                <Text as="p" variant="bodySm" fontWeight="semibold">
                  Shipping Zones
                </Text>
                <div style={{ marginTop: 10 }}>
                  {selectedZonePairs.map(({ zone }) => (
                    <TestZoneBlock
                      key={zone.id}
                      zone={zone}
                      rates={getTestRates(g.key, zone.id, zone.rates)}
                      onChange={(next) => setTestRates(g.key, zone.id, next)}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        </BlockStack>
      ) : (
        <Box
          borderWidth="025"
          borderColor="border"
          borderRadius="200"
          padding="400"
          background="bg-surface"
        >
          <InlineStack gap="200" align="center" blockAlign="center">
            <Text as="p" tone="subdued" alignment="center">
              No zones selected. Pick at least one shipping zone above to set test rates.
            </Text>
          </InlineStack>
        </Box>
      )}
    </BlockStack>
  );
}

function ControlZoneBlock({ zone }: { zone: ShippingZone }) {
  return (
    <div
      style={{
        border: "1px solid var(--p-color-border)",
        borderRadius: 6,
        padding: 10,
        marginBottom: 10,
      }}
    >
      <InlineStack gap="150" blockAlign="center">
        <span style={{ display: "inline-flex" }}>
          <Icon source={ExternalIcon} />
        </span>
        <Text as="span" variant="bodySm" fontWeight="semibold">
          {zone.name}
        </Text>
        <Text as="span" variant="bodySm" tone="subdued">
          · {zone.countryCodes.length > 0 ? zone.countryCodes.join(", ") : "No countries"}
        </Text>
      </InlineStack>
      <div style={{ marginTop: 8 }}>
        {zone.rates.length === 0 ? (
          <Text as="p" variant="bodySm" tone="subdued">
            No rates configured.
          </Text>
        ) : (
          zone.rates.map((r) => (
            <InlineStack
              key={r.id}
              align="space-between"
              blockAlign="center"
              wrap={false}
              gap="200"
            >
              <BlockStack gap="050">
                <Text as="span" variant="bodySm" fontWeight="semibold">
                  {r.name}
                </Text>
                <Text as="span" variant="bodySm" tone="subdued">
                  {parseFloat(r.price || "0") === 0
                    ? "Free"
                    : `${r.currency} ${parseFloat(r.price).toFixed(2)}`}
                </Text>
              </BlockStack>
              <Badge tone={parseFloat(r.price || "0") === 0 ? "success" : undefined as any}>
                {parseFloat(r.price || "0") === 0
                  ? "Free"
                  : `${r.currency} ${parseFloat(r.price).toFixed(2)}`}
              </Badge>
            </InlineStack>
          ))
        )}
      </div>
    </div>
  );
}

function TestZoneBlock({
  zone,
  rates,
  onChange,
}: {
  zone: ShippingZone;
  rates: ShippingRate[];
  onChange: (next: ShippingRate[]) => void;
}) {
  const [menuOpenIdx, setMenuOpenIdx] = useState<number | null>(null);
  // editingIdx === -1 means "add new"; null means closed.
  const [editingIdx, setEditingIdx] = useState<number | null>(null);

  function removeRate(idx: number) {
    onChange(rates.filter((_, i) => i !== idx));
    setMenuOpenIdx(null);
  }
  function saveRate(idx: number, rate: ShippingRate) {
    if (idx === -1) {
      onChange([...rates, rate]);
    } else {
      onChange(rates.map((r, i) => (i === idx ? rate : r)));
    }
    setEditingIdx(null);
  }

  const emptyRate: ShippingRate = {
    id: `new-${Date.now()}`,
    name: "New rate",
    active: true,
    price: "0",
    currency: zone.rates[0]?.currency || "USD",
    rateType: "flat",
    shippingType: "custom",
    description: "",
    conditional: { basedOn: "weight", min: "0", max: "0.5" },
  };

  return (
    <>
      <div
        style={{
          border: "1px solid var(--p-color-border)",
          borderRadius: 6,
          padding: 10,
          marginBottom: 10,
        }}
      >
        <InlineStack gap="150" blockAlign="center">
          <span style={{ display: "inline-flex" }}>
            <Icon source={ExternalIcon} />
          </span>
          <Text as="span" variant="bodySm" fontWeight="semibold">
            {zone.name}
          </Text>
          <Text as="span" variant="bodySm" tone="subdued">
            · {zone.countryCodes.length > 0 ? zone.countryCodes.join(", ") : "No countries"}
          </Text>
        </InlineStack>

        <div style={{ marginTop: 10 }}>
          {rates.map((r, i) => {
            const isFree = parseFloat(r.price || "0") === 0;
            return (
              <div
                key={r.id + i}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "8px 0",
                  borderTop: i === 0 ? "none" : "1px solid var(--p-color-border)",
                }}
              >
                <BlockStack gap="050">
                  <Text as="span" variant="bodySm" fontWeight="semibold">
                    {r.name}
                  </Text>
                  <Text as="span" variant="bodySm" tone="subdued">
                    {r.conditional
                      ? r.conditional.basedOn === "weight"
                        ? `Orders ${r.conditional.min}kg – ${r.conditional.max}kg`
                        : `Orders ${r.currency} ${r.conditional.min} – ${r.currency} ${r.conditional.max}`
                      : ""}
                  </Text>
                </BlockStack>
                <InlineStack gap="200" blockAlign="center">
                  <Badge tone={isFree ? "success" : undefined as any}>
                    {isFree ? "Free" : `${r.currency} ${parseFloat(r.price).toFixed(2)}`}
                  </Badge>
                  <Popover
                    active={menuOpenIdx === i}
                    activator={
                      <Button
                        variant="plain"
                        icon={MenuHorizontalIcon}
                        onClick={() => setMenuOpenIdx(menuOpenIdx === i ? null : i)}
                        accessibilityLabel="Rate actions"
                      />
                    }
                    onClose={() => setMenuOpenIdx(null)}
                  >
                    <ActionList
                      actionRole="menuitem"
                      items={[
                        {
                          content: "Edit",
                          onAction: () => {
                            setEditingIdx(i);
                            setMenuOpenIdx(null);
                          },
                        },
                        {
                          content: "Delete",
                          destructive: true,
                          onAction: () => removeRate(i),
                        },
                      ]}
                    />
                  </Popover>
                </InlineStack>
              </div>
            );
          })}
        </div>

        <div style={{ marginTop: 8, borderTop: "1px solid var(--p-color-border)", paddingTop: 8 }}>
          <Button variant="plain" icon={PlusIcon} onClick={() => setEditingIdx(-1)}>
            Add rate
          </Button>
        </div>
      </div>

      {editingIdx !== null ? (
        <RateEditorModal
          initial={editingIdx === -1 ? emptyRate : rates[editingIdx]}
          isNew={editingIdx === -1}
          onClose={() => setEditingIdx(null)}
          onSave={(rate) => saveRate(editingIdx, rate)}
        />
      ) : null}
    </>
  );
}

function currencySymbol(code: string): string {
  switch (code) {
    case "USD":
      return "$";
    case "EUR":
      return "€";
    case "GBP":
      return "£";
    case "INR":
      return "₹";
    case "BHD":
      return "BHD";
    default:
      return code;
  }
}

function RateEditorModal({
  initial,
  isNew,
  onClose,
  onSave,
}: {
  initial: ShippingRate;
  isNew: boolean;
  onClose: () => void;
  onSave: (rate: ShippingRate) => void;
}) {
  const [name, setName] = useState(initial.name || "");
  const [description, setDescription] = useState(initial.description || "");
  const [price, setPrice] = useState(initial.price || "0");
  const [currency, setCurrency] = useState(initial.currency || "USD");
  const [rateType, setRateType] = useState<"flat" | "carrier">(initial.rateType || "flat");
  const [shippingType, setShippingType] = useState<"custom" | "standard" | "express">(
    initial.shippingType || "custom",
  );
  const [hasConditional, setHasConditional] = useState(Boolean(initial.conditional));
  const [basedOn, setBasedOn] = useState<"weight" | "price">(
    initial.conditional?.basedOn || "weight",
  );
  const [min, setMin] = useState(initial.conditional?.min || "0");
  const [max, setMax] = useState(initial.conditional?.max || "0.5");

  const isFree = parseFloat(price || "0") === 0;

  return (
    <Modal
      open
      onClose={onClose}
      title={isNew ? "Add rate" : "Edit rate"}
      primaryAction={{
        content: "Done",
        onAction: () =>
          onSave({
            ...initial,
            name,
            description,
            price,
            currency,
            rateType,
            shippingType,
            conditional: hasConditional ? { basedOn, min, max } : null,
          }),
      }}
      secondaryActions={[{ content: "Cancel", onAction: onClose }]}
    >
      <Modal.Section>
        <BlockStack gap="300">
          <Select
            label="Rate type"
            options={[
              { label: "Use flat rate", value: "flat" },
              { label: "Use carrier calculated rate", value: "carrier" },
            ]}
            value={rateType}
            onChange={(v) => setRateType(v as "flat" | "carrier")}
          />
          <Select
            label="Shipping type"
            options={[
              { label: "Custom", value: "custom" },
              { label: "Standard", value: "standard" },
              { label: "Express", value: "express" },
            ]}
            value={shippingType}
            onChange={(v) => setShippingType(v as "custom" | "standard" | "express")}
          />
          <TextField
            label="Custom rate name"
            value={name}
            onChange={setName}
            autoComplete="off"
          />
          <TextField
            label="Custom delivery description (optional)"
            value={description}
            onChange={setDescription}
            autoComplete="off"
          />
          <InlineStack gap="300" wrap={false}>
            <div style={{ flex: 1 }}>
              <TextField
                label="Price"
                value={price}
                onChange={setPrice}
                type="number"
                suffix={isFree ? "Free" : ""}
                autoComplete="off"
              />
            </div>
            <div style={{ flex: 1 }}>
              <Select
                label="Currency"
                options={[
                  { label: "US Dollar (USD $)", value: "USD" },
                  { label: "Euro (EUR €)", value: "EUR" },
                  { label: "British Pound (GBP £)", value: "GBP" },
                  { label: "Indian Rupee (INR ₹)", value: "INR" },
                  { label: "Bahraini Dinar (BHD)", value: "BHD" },
                ]}
                value={currency}
                onChange={setCurrency}
              />
            </div>
          </InlineStack>

          <BlockStack gap="200">
            <button
              type="button"
              onClick={() => setHasConditional(!hasConditional)}
              style={{
                background: "none",
                border: "none",
                padding: 0,
                color: "#2563eb",
                fontSize: 13,
                cursor: "pointer",
                textAlign: "left",
                width: "fit-content",
              }}
            >
              {hasConditional ? "Remove conditional pricing" : "Add conditional pricing"}
            </button>

            {hasConditional ? (
              <BlockStack gap="150">
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="radio"
                    name="basedOn"
                    checked={basedOn === "weight"}
                    onChange={() => setBasedOn("weight")}
                  />
                  <Text as="span" variant="bodySm">
                    Based on item weight
                  </Text>
                </label>
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="radio"
                    name="basedOn"
                    checked={basedOn === "price"}
                    onChange={() => setBasedOn("price")}
                  />
                  <Text as="span" variant="bodySm">
                    Based on order price
                  </Text>
                </label>
              </BlockStack>
            ) : null}
          </BlockStack>

          {hasConditional ? (
            <InlineStack gap="300" wrap={false}>
              <div style={{ flex: 1 }}>
                <TextField
                  label={basedOn === "weight" ? "Minimum weight" : "Minimum price"}
                  value={min}
                  onChange={setMin}
                  type="number"
                  suffix={basedOn === "weight" ? "kg" : currencySymbol(currency)}
                  autoComplete="off"
                />
              </div>
              <div style={{ flex: 1 }}>
                <TextField
                  label={basedOn === "weight" ? "Maximum weight" : "Maximum price"}
                  value={max}
                  onChange={setMax}
                  type="number"
                  suffix={basedOn === "weight" ? "kg" : currencySymbol(currency)}
                  autoComplete="off"
                />
              </div>
            </InlineStack>
          ) : null}

          <BlockStack gap="100">
            <Text as="span" variant="bodySm" fontWeight="semibold">
              Checkout preview
            </Text>
            <div
              style={{
                border: "1px solid var(--p-color-border)",
                borderRadius: 8,
                padding: "16px 20px",
                background: "#f6f6f7",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <InlineStack gap="200" blockAlign="center">
                <span
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: "50%",
                    background: "#fff",
                    border: "5px solid #2563eb",
                    display: "inline-block",
                    boxSizing: "border-box",
                  }}
                />
                <Text as="span" variant="bodyMd">
                  {name || "Rate name"}
                </Text>
              </InlineStack>
              <Text as="span" variant="bodyMd" fontWeight="semibold">
                {isFree
                  ? "FREE"
                  : `${currencySymbol(currency)} ${parseFloat(price || "0").toFixed(2)}`}
              </Text>
            </div>
          </BlockStack>
        </BlockStack>
      </Modal.Section>
    </Modal>
  );
}

type Opt = { value: string; label: string };

const VISITOR_TYPE_OPTIONS: Opt[] = [
  { value: "all", label: "All visitors" },
  { value: "new", label: "New" },
  { value: "returning", label: "Returning" },
];

const DEVICE_TYPE_OPTIONS: Opt[] = [
  { value: "all", label: "All devices" },
  { value: "desktop", label: "Desktop" },
  { value: "mobile", label: "Mobile" },
];

const TRAFFIC_SOURCE_OPTIONS: Opt[] = [
  { value: "all", label: "All Sources" },
  { value: "referral", label: "Referral" },
  { value: "organic_social", label: "Organic Social" },
  { value: "paid_social", label: "Paid Social" },
  { value: "organic_search", label: "Organic Search" },
  { value: "paid_search", label: "Paid Search" },
  { value: "sms", label: "SMS" },
  { value: "google", label: "Google" },
  { value: "facebook", label: "Facebook" },
  { value: "instagram", label: "Instagram" },
  { value: "tiktok", label: "TikTok" },
  { value: "twitter", label: "Twitter" },
  { value: "youtube", label: "YouTube" },
  { value: "pinterest", label: "Pinterest" },
  { value: "linkedin", label: "LinkedIn" },
  { value: "email", label: "Email" },
  { value: "direct", label: "Direct" },
];

const COUNTRY_OPTIONS: Opt[] = [
  { value: "all", label: "All countries" },
  ...[
    ["AF", "Afghanistan"], ["AL", "Albania"], ["DZ", "Algeria"], ["AS", "American Samoa"],
    ["AD", "Andorra"], ["AO", "Angola"], ["AI", "Anguilla"], ["AG", "Antigua and Barbuda"],
    ["AR", "Argentina"], ["AM", "Armenia"], ["AW", "Aruba"], ["AU", "Australia"],
    ["AT", "Austria"], ["AZ", "Azerbaijan"], ["BS", "Bahamas"], ["BH", "Bahrain"],
    ["BD", "Bangladesh"], ["BB", "Barbados"], ["BY", "Belarus"], ["BE", "Belgium"],
    ["BZ", "Belize"], ["BJ", "Benin"], ["BM", "Bermuda"], ["BT", "Bhutan"],
    ["BO", "Bolivia"], ["BA", "Bosnia and Herzegovina"], ["BW", "Botswana"], ["BR", "Brazil"],
    ["BN", "Brunei"], ["BG", "Bulgaria"], ["BF", "Burkina Faso"], ["BI", "Burundi"],
    ["KH", "Cambodia"], ["CM", "Cameroon"], ["CA", "Canada"], ["CV", "Cape Verde"],
    ["KY", "Cayman Islands"], ["CF", "Central African Republic"], ["TD", "Chad"], ["CL", "Chile"],
    ["CN", "China"], ["CO", "Colombia"], ["KM", "Comoros"], ["CG", "Congo"],
    ["CR", "Costa Rica"], ["HR", "Croatia"], ["CU", "Cuba"], ["CY", "Cyprus"],
    ["CZ", "Czechia"], ["DK", "Denmark"], ["DJ", "Djibouti"], ["DM", "Dominica"],
    ["DO", "Dominican Republic"], ["EC", "Ecuador"], ["EG", "Egypt"], ["SV", "El Salvador"],
    ["GQ", "Equatorial Guinea"], ["ER", "Eritrea"], ["EE", "Estonia"], ["SZ", "Eswatini"],
    ["ET", "Ethiopia"], ["FJ", "Fiji"], ["FI", "Finland"], ["FR", "France"],
    ["GA", "Gabon"], ["GM", "Gambia"], ["GE", "Georgia"], ["DE", "Germany"],
    ["GH", "Ghana"], ["GR", "Greece"], ["GL", "Greenland"], ["GD", "Grenada"],
    ["GU", "Guam"], ["GT", "Guatemala"], ["GN", "Guinea"], ["GY", "Guyana"],
    ["HT", "Haiti"], ["HN", "Honduras"], ["HK", "Hong Kong"], ["HU", "Hungary"],
    ["IS", "Iceland"], ["IN", "India"], ["ID", "Indonesia"], ["IR", "Iran"],
    ["IQ", "Iraq"], ["IE", "Ireland"], ["IL", "Israel"], ["IT", "Italy"],
    ["JM", "Jamaica"], ["JP", "Japan"], ["JO", "Jordan"], ["KZ", "Kazakhstan"],
    ["KE", "Kenya"], ["KR", "South Korea"], ["KW", "Kuwait"], ["KG", "Kyrgyzstan"],
    ["LA", "Laos"], ["LV", "Latvia"], ["LB", "Lebanon"], ["LS", "Lesotho"],
    ["LR", "Liberia"], ["LY", "Libya"], ["LI", "Liechtenstein"], ["LT", "Lithuania"],
    ["LU", "Luxembourg"], ["MO", "Macao"], ["MG", "Madagascar"], ["MW", "Malawi"],
    ["MY", "Malaysia"], ["MV", "Maldives"], ["ML", "Mali"], ["MT", "Malta"],
    ["MX", "Mexico"], ["MD", "Moldova"], ["MC", "Monaco"], ["MN", "Mongolia"],
    ["ME", "Montenegro"], ["MA", "Morocco"], ["MZ", "Mozambique"], ["MM", "Myanmar"],
    ["NA", "Namibia"], ["NP", "Nepal"], ["NL", "Netherlands"], ["NZ", "New Zealand"],
    ["NI", "Nicaragua"], ["NE", "Niger"], ["NG", "Nigeria"], ["NO", "Norway"],
    ["OM", "Oman"], ["PK", "Pakistan"], ["PA", "Panama"], ["PG", "Papua New Guinea"],
    ["PY", "Paraguay"], ["PE", "Peru"], ["PH", "Philippines"], ["PL", "Poland"],
    ["PT", "Portugal"], ["PR", "Puerto Rico"], ["QA", "Qatar"], ["RO", "Romania"],
    ["RU", "Russia"], ["RW", "Rwanda"], ["SA", "Saudi Arabia"], ["SN", "Senegal"],
    ["RS", "Serbia"], ["SG", "Singapore"], ["SK", "Slovakia"], ["SI", "Slovenia"],
    ["SO", "Somalia"], ["ZA", "South Africa"], ["ES", "Spain"], ["LK", "Sri Lanka"],
    ["SD", "Sudan"], ["SR", "Suriname"], ["SE", "Sweden"], ["CH", "Switzerland"],
    ["SY", "Syria"], ["TW", "Taiwan"], ["TJ", "Tajikistan"], ["TZ", "Tanzania"],
    ["TH", "Thailand"], ["TG", "Togo"], ["TT", "Trinidad and Tobago"], ["TN", "Tunisia"],
    ["TR", "Türkiye"], ["TM", "Turkmenistan"], ["UG", "Uganda"], ["UA", "Ukraine"],
    ["AE", "United Arab Emirates"], ["GB", "United Kingdom"], ["US", "United States"],
    ["UY", "Uruguay"], ["UZ", "Uzbekistan"], ["VE", "Venezuela"], ["VN", "Vietnam"],
    ["YE", "Yemen"], ["ZM", "Zambia"], ["ZW", "Zimbabwe"],
  ].map(([code, name]) => ({ value: code, label: `${name} (${code})` })),
];

function MultiSelectField({
  label,
  placeholder,
  options,
  selected,
  onChange,
}: {
  label: string;
  placeholder: string;
  options: Opt[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const [anchor, setAnchor] = useState<{ left: number; top: number; width: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    function reposition() {
      if (!anchorRef.current) return;
      const r = anchorRef.current.getBoundingClientRect();
      setAnchor({ left: r.left, top: r.bottom + 4, width: r.width });
    }
    reposition();
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    return () => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
    };
  }, [open]);

  const allSelected = selected.includes("all") || selected.length === 0;

  function toggle(val: string) {
    if (val === "all") {
      // Clicking "all" always resets to just ["all"]
      onChange(["all"]);
      return;
    }
    // Clicking any specific option removes "all" and toggles that value.
    const withoutAll = selected.filter((v) => v !== "all");
    if (withoutAll.includes(val)) {
      const next = withoutAll.filter((v) => v !== val);
      onChange(next.length === 0 ? ["all"] : next);
    } else {
      onChange([...withoutAll, val]);
    }
  }

  const filtered = query.trim()
    ? options.filter((o) => o.label.toLowerCase().includes(query.trim().toLowerCase()))
    : options;

  const chips = allSelected
    ? [options[0]]
    : selected
        .map((v) => options.find((o) => o.value === v))
        .filter(Boolean) as Opt[];

  return (
    <BlockStack gap="150">
      <Text as="p" variant="bodySm" fontWeight="semibold">
        {label}
      </Text>
      <div ref={anchorRef}>
        <TextField
          label={label}
          labelHidden
          value={query}
          onChange={setQuery}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          placeholder={placeholder}
          autoComplete="off"
          prefix="🔍"
        />
        {open && anchor && typeof document !== "undefined"
          ? createPortal(
              <div
                style={{
                  position: "fixed",
                  left: anchor.left,
                  top: anchor.top,
                  width: anchor.width,
                  background: "white",
                  border: "1px solid var(--p-color-border)",
                  borderRadius: 8,
                  boxShadow: "0 8px 24px rgba(0,0,0,0.12)",
                  maxHeight: 320,
                  overflow: "auto",
                  zIndex: 2147483647,
                  padding: "6px 0",
                }}
              >
                {filtered.length === 0 ? (
                  <div
                    style={{
                      padding: "10px 14px",
                      color: "var(--p-color-text-subdued)",
                    }}
                  >
                    No results
                  </div>
                ) : (
                  filtered.map((o) => {
                    const isChecked =
                      o.value === "all" ? allSelected : selected.includes(o.value);
                    return (
                      <button
                        key={o.value}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          toggle(o.value);
                        }}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          width: "100%",
                          textAlign: "left",
                          background: isChecked
                            ? "var(--p-color-bg-surface-selected)"
                            : "transparent",
                          border: "none",
                          padding: "8px 14px",
                          fontSize: 13,
                          color: "var(--p-color-text)",
                          cursor: "pointer",
                        }}
                        onMouseEnter={(e) =>
                          (e.currentTarget.style.background = isChecked
                            ? "var(--p-color-bg-surface-selected-hover)"
                            : "var(--p-color-bg-surface-secondary)")
                        }
                        onMouseLeave={(e) =>
                          (e.currentTarget.style.background = isChecked
                            ? "var(--p-color-bg-surface-selected)"
                            : "transparent")
                        }
                      >
                        <Checkbox checked={isChecked} />
                        {o.label}
                      </button>
                    );
                  })
                )}
              </div>,
              document.body,
            )
          : null}
      </div>
      <InlineStack gap="100" wrap>
        {chips.map((o) => (
          <Tag key={o.value} onRemove={() => toggle(o.value)}>
            {o.label}
          </Tag>
        ))}
      </InlineStack>
    </BlockStack>
  );
}

function Checkbox({ checked }: { checked: boolean }) {
  return (
    <div
      aria-hidden
      style={{
        width: 16,
        height: 16,
        borderRadius: 4,
        border: checked
          ? "1px solid #111"
          : "1px solid var(--p-color-border)",
        background: checked ? "#111" : "white",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      {checked ? (
        <svg viewBox="0 0 14 14" width="10" height="10" aria-hidden>
          <path
            d="M2 7.5 L5.5 11 L12 3.5"
            stroke="white"
            strokeWidth="2"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : null}
    </div>
  );
}

interface RedirectRule {
  mode: "simple" | "advanced";
  origin: string;
  matchMode: "exact" | "contains" | "ends" | "regex";
  redirectType: "replaceFull" | "replaceMatching";
  parameters: "every" | "once";
  destinations: Record<string, string>;
}

function emptyRule(groups: Group[], storefrontUrl: string): RedirectRule {
  const destinations: Record<string, string> = {};
  for (const g of groups) if (!g.isControl) destinations[g.key] = storefrontUrl;
  return {
    mode: "simple",
    origin: storefrontUrl,
    matchMode: "exact",
    redirectType: "replaceFull",
    parameters: "every",
    destinations,
  };
}

function UrlRedirectBody({
  groups,
  config,
  setConfigForGroup,
  storefrontPaths,
  storefrontUrl,
}: {
  groups: Group[];
  config: { byGroup: Record<string, any> };
  setConfigForGroup: (groupKey: string, value: any) => void;
  storefrontPaths: Array<{ path: string; label: string; group: string }>;
  storefrontUrl: string;
}) {
  // Rules are persisted per-variant in byGroup, but we present them as unified
  // rows whose first origin/mode/etc. come from any non-control variant's
  // entry. Control's byGroup is kept empty (control doesn't redirect).
  const rules = useMemo<RedirectRule[]>(() => {
    const firstTest = groups.find((g) => !g.isControl);
    if (!firstTest) return [];
    const arr = config.byGroup?.[firstTest.key];
    if (!Array.isArray(arr)) return [];
    return arr.map((entry: any, i: number) => {
      const destinations: Record<string, string> = {};
      for (const g of groups) {
        if (g.isControl) continue;
        const other = config.byGroup?.[g.key];
        destinations[g.key] =
          Array.isArray(other) && other[i]?.destination
            ? other[i].destination
            : "";
      }
      return {
        mode: entry?.mode === "advanced" ? "advanced" : "simple",
        origin: entry?.origin ?? "",
        matchMode: entry?.matchMode ?? "exact",
        redirectType: entry?.redirectType ?? "replaceFull",
        parameters: entry?.parameters === "once" ? "once" : "every",
        destinations,
      };
    });
  }, [config.byGroup, groups]);

  function writeRules(next: RedirectRule[]) {
    for (const g of groups) {
      if (g.isControl) {
        setConfigForGroup(g.key, []);
      } else {
        setConfigForGroup(
          g.key,
          next.map((r) => ({
            mode: r.mode,
            origin: r.origin,
            matchMode: r.matchMode,
            redirectType: r.redirectType,
            parameters: r.parameters,
            destination: r.destinations[g.key] ?? "",
          })),
        );
      }
    }
  }

  const [modalFor, setModalFor] = useState<number | null>(null);

  const nonControlGroups = groups.filter((g) => !g.isControl);

  return (
    <BlockStack gap="300">
      <InlineStack gap="150" blockAlign="start">
        <InfoDot />
        <Text as="p" variant="bodySm" tone="subdued">
          Choose the origin URL where visitors should be redirected from and set destination URL for each test group
        </Text>
      </InlineStack>

      <div
        style={{
          border: "1px solid var(--p-color-border)",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: `1fr ${nonControlGroups
              .map(() => "1fr")
              .join(" ")} 36px`,
            padding: "10px 16px",
            background: "var(--p-color-bg-fill-secondary)",
            borderBottom: "1px solid var(--p-color-border)",
            fontSize: 13,
            fontWeight: 600,
          }}
        >
          <div>Control Group</div>
          {nonControlGroups.map((g) => (
            <div key={g.key}>{g.name}</div>
          ))}
          <div />
        </div>
        {rules.length === 0 ? (
          <div style={{ minHeight: 48 }} />
        ) : (
          rules.map((r, i) => (
            <RuleRow
              key={i}
              rule={r}
              nonControlGroups={nonControlGroups}
              onEdit={() => setModalFor(i)}
              onDelete={() => writeRules(rules.filter((_, idx) => idx !== i))}
            />
          ))
        )}
      </div>

      <div>
        <Button
          onClick={() => {
            const next = [...rules, emptyRule(groups, storefrontUrl)];
            writeRules(next);
            setModalFor(next.length - 1);
          }}
        >
          Add Redirect
        </Button>
      </div>

      {modalFor !== null ? (
        <AddRedirectModal
          groups={groups}
          rule={rules[modalFor] ?? emptyRule(groups, storefrontUrl)}
          storefrontPaths={storefrontPaths}
          storefrontUrl={storefrontUrl}
          onClose={() => {
            // If the rule is still empty on close, drop it so an empty row
            // doesn't persist.
            const r = rules[modalFor];
            const isEmpty =
              r &&
              !r.origin &&
              Object.values(r.destinations).every((v) => !v);
            if (isEmpty) {
              const next = rules.filter((_, idx) => idx !== modalFor);
              writeRules(next);
            }
            setModalFor(null);
          }}
          onDone={(saved) => {
            const next = rules.map((r, idx) => (idx === modalFor ? saved : r));
            writeRules(next);
            setModalFor(null);
          }}
        />
      ) : null}
    </BlockStack>
  );
}

function RuleRow({
  rule,
  nonControlGroups,
  onEdit,
  onDelete,
}: {
  rule: RedirectRule;
  nonControlGroups: Group[];
  onEdit: () => void;
  onDelete: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const truncStyle: React.CSSProperties = {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    minWidth: 0,
  };
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: `1fr ${nonControlGroups
          .map(() => "1fr")
          .join(" ")} 36px`,
        alignItems: "center",
        width: "100%",
        padding: "12px 16px",
        background: "white",
        borderBottom: "1px solid var(--p-color-border-tertiary)",
        fontSize: 13,
        gap: 12,
      }}
    >
      <InlineStack gap="200" blockAlign="center" wrap={false}>
        <div style={truncStyle} title={rule.origin}>
          {rule.origin || "—"}
        </div>
        <Badge tone="info">
          {rule.mode === "advanced" ? "Advanced redirect" : "Simple redirect"}
        </Badge>
      </InlineStack>
      {nonControlGroups.map((g) => (
        <div key={g.key} style={truncStyle} title={rule.destinations[g.key]}>
          {rule.destinations[g.key] || "—"}
        </div>
      ))}
      <Popover
        active={menuOpen}
        onClose={() => setMenuOpen(false)}
        activator={
          <Button
            variant="plain"
            icon={MenuHorizontalIcon}
            onClick={() => setMenuOpen((v) => !v)}
            accessibilityLabel="Row actions"
          />
        }
      >
        <ActionList
          actionRole="menuitem"
          items={[
            {
              content: "Edit",
              icon: EditIcon,
              onAction: () => {
                setMenuOpen(false);
                onEdit();
              },
            },
            {
              content: "Delete",
              icon: DeleteIcon,
              destructive: true,
              onAction: () => {
                setMenuOpen(false);
                onDelete();
              },
            },
          ]}
        />
      </Popover>
    </div>
  );
}

function AddRedirectModal({
  groups,
  rule,
  storefrontPaths,
  storefrontUrl,
  onClose,
  onDone,
}: {
  groups: Group[];
  rule: RedirectRule;
  storefrontPaths: Array<{ path: string; label: string; group: string }>;
  storefrontUrl: string;
  onClose: () => void;
  onDone: (rule: RedirectRule) => void;
}) {
  const [draft, setDraft] = useState<RedirectRule>(rule);
  const firstTest = groups.find((g) => !g.isControl);

  // The input defaults to the base store URL; a rule is only "complete" once
  // the origin and at least one test group's destination go past that base
  // (i.e. point to a real path).
  const base = storefrontUrl.replace(/\/$/, "");
  function hasPath(u: string) {
    if (!u) return false;
    if (u === base || u === `${base}/`) return false;
    return true;
  }

  const canSave =
    hasPath(draft.origin) &&
    firstTest != null &&
    hasPath(draft.destinations[firstTest.key] ?? "");

  return (
    <Modal
      open
      onClose={onClose}
      title="Add redirect"
      primaryAction={{
        content: "Done",
        disabled: !canSave,
        onAction: () => onDone(draft),
      }}
      secondaryActions={[{ content: "Cancel", onAction: onClose }]}
    >
      <Modal.Section>
        <BlockStack gap="400">
          <InlineStack gap="100">
            <PillButton
              selected={draft.mode === "simple"}
              onClick={() => setDraft({ ...draft, mode: "simple" })}
            >
              Simple redirect
            </PillButton>
            <PillButton
              selected={draft.mode === "advanced"}
              onClick={() => setDraft({ ...draft, mode: "advanced" })}
            >
              Advanced redirect
            </PillButton>
          </InlineStack>

          {/* Origin URL */}
          <BlockStack gap="150">
            <InlineStack gap="150" blockAlign="center">
              <Text as="p" variant="bodySm" fontWeight="semibold">
                Origin URL
              </Text>
              <Badge tone="success">Control Group</Badge>
            </InlineStack>
            {draft.mode === "advanced" ? (
              <InlineStack gap="200" wrap={false}>
                <div style={{ minWidth: 170 }}>
                  <Select
                    label=""
                    labelHidden
                    options={[
                      { label: "matches exactly", value: "exact" },
                      { label: "contains", value: "contains" },
                      { label: "ends with", value: "ends" },
                      { label: "regex pattern", value: "regex" },
                    ]}
                    value={draft.matchMode}
                    onChange={(v) =>
                      setDraft({ ...draft, matchMode: v as RedirectRule["matchMode"] })
                    }
                  />
                </div>
                <div style={{ flex: 1 }}>
                  <AutocompleteUrlField
                    value={draft.origin}
                    onChange={(v) => setDraft({ ...draft, origin: v })}
                    paths={storefrontPaths}
                    storefrontUrl={storefrontUrl}
                    suffixBadge="Control"
                  />
                </div>
              </InlineStack>
            ) : (
              <AutocompleteUrlField
                value={draft.origin}
                onChange={(v) => setDraft({ ...draft, origin: v })}
                paths={storefrontPaths}
                storefrontUrl={storefrontUrl}
                suffixBadge="Control"
              />
            )}
          </BlockStack>

          {draft.mode === "advanced" ? (
            <BlockStack gap="150">
              <Text as="p" variant="bodySm" fontWeight="semibold">
                Redirect Type
              </Text>
              <Select
                label=""
                labelHidden
                options={[
                  { label: "Replace Full URL", value: "replaceFull" },
                  { label: "Replace matching part", value: "replaceMatching" },
                ]}
                value={draft.redirectType}
                onChange={(v) =>
                  setDraft({
                    ...draft,
                    redirectType: v as RedirectRule["redirectType"],
                  })
                }
              />
            </BlockStack>
          ) : null}

          {/* Destination URL per non-control group */}
          {groups
            .filter((g) => !g.isControl)
            .map((g) => (
              <BlockStack key={g.key} gap="150">
                <InlineStack gap="150" blockAlign="center">
                  <Text as="p" variant="bodySm" fontWeight="semibold">
                    Destination URL
                  </Text>
                  <Badge tone="info">{g.name}</Badge>
                </InlineStack>
                <AutocompleteUrlField
                  value={draft.destinations[g.key] ?? ""}
                  onChange={(v) =>
                    setDraft({
                      ...draft,
                      destinations: { ...draft.destinations, [g.key]: v },
                    })
                  }
                  paths={storefrontPaths}
                  storefrontUrl={storefrontUrl}
                  suffixBadge="Variant"
                />
              </BlockStack>
            ))}

          {/* Redirect parameters */}
          <BlockStack gap="150">
            <Text as="p" variant="bodySm" fontWeight="semibold">
              Redirect parameters
            </Text>
            <Select
              label=""
              labelHidden
              options={[
                { label: "Redirect every time", value: "every" },
                { label: "Redirect one time", value: "once" },
              ]}
              value={draft.parameters}
              onChange={(v) =>
                setDraft({ ...draft, parameters: v as RedirectRule["parameters"] })
              }
            />
            <Text as="p" variant="bodySm" tone="subdued">
              {draft.parameters === "every"
                ? "Redirect every time a user visits the Origin URL."
                : "Redirect only the first time a user visits the Origin URL."}
            </Text>
          </BlockStack>
        </BlockStack>
      </Modal.Section>
    </Modal>
  );
}

function AutocompleteUrlField({
  value,
  onChange,
  paths,
  storefrontUrl,
  suffixBadge,
}: {
  value: string;
  onChange: (v: string) => void;
  paths: Array<{ path: string; label: string; group: string }>;
  storefrontUrl: string;
  suffixBadge: string;
}) {
  const [focused, setFocused] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const [anchor, setAnchor] = useState<{ left: number; top: number; width: number } | null>(null);

  useEffect(() => {
    if (!focused) return;
    function reposition() {
      if (!anchorRef.current) return;
      const r = anchorRef.current.getBoundingClientRect();
      setAnchor({ left: r.left, top: r.bottom + 4, width: r.width });
    }
    reposition();
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    return () => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
    };
  }, [focused]);

  // Everything the field displays is the full URL. The dropdown returns paths
  // ("/products/foo"); we prepend the store URL so the stored value is always
  // the complete destination the storefront redirect runtime navigates to.
  const base = storefrontUrl.replace(/\/$/, "");

  // Derive the query the dropdown should filter by — strip the store base so
  // typing after "https://shop.com/prod" still matches /products/.
  const queryForDropdown = value.startsWith(base)
    ? value.slice(base.length) || "/"
    : value;

  return (
    <div ref={anchorRef}>
      <TextField
        label=""
        labelHidden
        value={value}
        onChange={onChange}
        onFocus={() => setFocused(true)}
        onBlur={() => setTimeout(() => setFocused(false), 150)}
        autoComplete="off"
        prefix="🔍"
        suffix={
          <span
            style={{
              fontSize: 11,
              padding: "1px 8px",
              borderRadius: 999,
              background: "var(--p-color-bg-fill-secondary)",
              color: "var(--p-color-text-subdued)",
              fontWeight: 500,
            }}
          >
            {suffixBadge}
          </span>
        }
        placeholder={base}
      />
      {focused && anchor ? (
        <PathDropdown
          paths={paths}
          query={queryForDropdown}
          anchor={anchor}
          onPick={(p) => {
            const full = p.startsWith("/") ? base + p : `${base}/${p}`;
            onChange(full);
            setFocused(false);
          }}
        />
      ) : null}
    </div>
  );
}

function ThemeChooserModal({
  themes,
  themesDiagnostic,
  initialThemeId,
  onClose,
  onPick,
}: {
  themes: Array<{ id: string; name: string; role: string; createdAt: string }>;
  themesDiagnostic: string | null;
  initialThemeId: string;
  onClose: () => void;
  onPick: (theme: { id: string; name: string; role: string }) => void;
}) {
  const revalidator = useRevalidator();
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string | null>(initialThemeId || null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    // Main theme first, then the rest in their natural (createdAt desc from Shopify) order.
    const ordered = [...themes].sort((a, b) => {
      if (a.role === "MAIN") return -1;
      if (b.role === "MAIN") return 1;
      return 0;
    });
    return q
      ? ordered.filter((t) => t.name.toLowerCase().includes(q))
      : ordered;
  }, [themes, query]);

  const pickedTheme = picked ? themes.find((t) => t.id === picked) : null;

  return (
    <Modal
      open
      onClose={onClose}
      title="Choose a theme"
      size="large"
      primaryAction={{
        content: "Done",
        disabled: !pickedTheme,
        onAction: () => {
          if (pickedTheme) onPick(pickedTheme);
        },
      }}
      secondaryActions={[{ content: "Cancel", onAction: onClose }]}
    >
      <Modal.Section>
        <BlockStack gap="300">
          <InlineStack align="end" blockAlign="center" gap="150">
            <div style={{ minWidth: 220 }}>
              <TextField
                label=""
                labelHidden
                value={query}
                onChange={setQuery}
                placeholder="Search themes"
                autoComplete="off"
                prefix="🔍"
              />
            </div>
          </InlineStack>

          <div
            style={{
              border: "1px solid var(--p-color-border)",
              borderRadius: 8,
              overflow: "hidden",
            }}
          >
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "48px 96px 1fr 140px",
                padding: "10px 16px",
                background: "var(--p-color-bg-fill-secondary)",
                borderBottom: "1px solid var(--p-color-border)",
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              <div />
              <div />
              <div>Theme</div>
              <div style={{ textAlign: "right" }}>Status</div>
            </div>
            {themes.length === 0 ? (
              <div
                style={{
                  padding: 32,
                  textAlign: "center",
                  color: "var(--p-color-text-subdued)",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: 12,
                }}
              >
                <Text as="p" variant="bodyMd">
                  Couldn&apos;t load themes from Shopify.
                </Text>
                <Text as="p" variant="bodySm" tone="subdued">
                  This usually means the merchant installed the app before the
                  <code> read_themes</code> scope was added. Reloading should
                  redirect to Shopify&apos;s permission prompt — if it
                  doesn&apos;t, redeploy the app config
                  (<code>shopify app deploy</code>) so the Partner Dashboard
                  advertises the new scope, then reinstall.
                </Text>
                {themesDiagnostic ? (
                  <div
                    style={{
                      marginTop: 4,
                      padding: "8px 12px",
                      borderRadius: 6,
                      background: "var(--p-color-bg-fill-caution-secondary)",
                      border: "1px solid var(--p-color-border-caution)",
                      color: "var(--p-color-text-caution)",
                      fontSize: 12,
                      fontFamily:
                        "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                      textAlign: "left",
                      maxWidth: 560,
                      wordBreak: "break-word",
                    }}
                  >
                    {themesDiagnostic}
                  </div>
                ) : null}
                <InlineStack gap="200">
                  <Button
                    onClick={() => revalidator.revalidate()}
                    loading={revalidator.state === "loading"}
                  >
                    Reload themes
                  </Button>
                  <Button
                    variant="primary"
                    url="/app/reauth"
                    target="_top"
                  >
                    Grant read_themes permission
                  </Button>
                </InlineStack>
              </div>
            ) : filtered.length === 0 ? (
              <div
                style={{
                  padding: 40,
                  textAlign: "center",
                  color: "var(--p-color-text-subdued)",
                }}
              >
                No themes match that search.
              </div>
            ) : (
              filtered.map((t) => {
                const isPicked = picked === t.id;
                const isMain = t.role === "MAIN";
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setPicked(t.id)}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "48px 96px 1fr 140px",
                      alignItems: "center",
                      width: "100%",
                      padding: "12px 16px",
                      background: isPicked
                        ? "var(--p-color-bg-surface-selected)"
                        : "white",
                      border: "none",
                      borderBottom: "1px solid var(--p-color-border-tertiary)",
                      textAlign: "left",
                      cursor: "pointer",
                    }}
                  >
                    <Checkbox checked={isPicked} />
                    <div
                      style={{
                        width: 72,
                        height: 44,
                        background: "var(--p-color-bg-fill-tertiary)",
                        border: "1px solid var(--p-color-border-tertiary)",
                        borderRadius: 4,
                      }}
                      aria-hidden
                    />
                    <BlockStack gap="050">
                      <Text as="span" fontWeight="semibold">
                        {t.name}
                      </Text>
                      <Text as="p" variant="bodySm" tone="subdued">
                        Created: {new Date(t.createdAt).toLocaleDateString(
                          "en-US",
                          { month: "long", day: "numeric", year: "numeric" },
                        )}
                      </Text>
                    </BlockStack>
                    <div style={{ textAlign: "right" }}>
                      <Badge tone={isMain ? "success" : undefined}>
                        {isMain ? "Current theme" : "Unpublished"}
                      </Badge>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </BlockStack>
      </Modal.Section>
    </Modal>
  );
}

// Suffix of an alternate template, e.g. "product.ab-testing" → "ab-testing".
// The base template ("product") has no suffix and renders the default page.
function templateSuffix(name: string | undefined) {
  if (!name) return "";
  const dot = name.indexOf(".");
  return dot >= 0 ? name.slice(dot + 1) : "";
}

// Guess the storefront resource path a template category previews against, using
// the first available product/collection/page handle so the thumbnail renders a
// real page. Falls back to the site root.
function sampleResourcePath(
  category: string,
  products: PricingProduct[],
  paths: Array<{ path: string; label: string; group: string }>,
) {
  const firstOf = (prefix: string) => paths.find((p) => p.path.startsWith(prefix))?.path;
  switch (category) {
    case "Products":
      return products[0]?.handle ? `/products/${products[0].handle}` : firstOf("/products/") ?? "/";
    case "Collections":
      return firstOf("/collections/") ?? "/collections/all";
    case "Pages":
      return firstOf("/pages/") ?? "/";
    case "Blogs":
    case "Blogposts":
      return firstOf("/blogs/") ?? "/";
    case "Homepage":
    default:
      return "/";
  }
}

function TemplateTestBody({
  groups,
  config,
  setConfigForGroup,
  themeTemplates,
}: {
  groups: Group[];
  config: { byGroup: Record<string, any> };
  setConfigForGroup: (groupKey: string, value: any) => void;
  themeTemplates: Array<{ name: string; filename: string; createdAt: string; category: string }>;
}) {
  const { previewSig, shopDomain, storefrontUrl, themes, pricingProducts, storefrontPaths } =
    useLoaderData<typeof loader>();
  const shopHost = storefrontUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");
  const storeHandle = shopDomain.replace(/\.myshopify\.com$/, "");
  const mainTheme = themes.find((t) => t.role === "MAIN") ?? themes[0];
  const themeNumeric = (mainTheme?.id.match(/(\d+)$/) || [])[1] ?? "";

  // Each group's config is an array — one entry per "template change" slot.
  // slotCount is derived from the longest group array (minimum 1).
  const slotCount = Math.max(
    1,
    ...groups.map((g) =>
      Array.isArray(config.byGroup?.[g.key]) ? config.byGroup[g.key].length : 1,
    ),
  );

  const [modalFor, setModalFor] = useState<{ slot: number; groupKey: string } | null>(null);

  function readSlot(groupKey: string, slot: number) {
    const arr = config.byGroup?.[groupKey];
    if (!Array.isArray(arr)) return null;
    return arr[slot] ?? null;
  }
  function writeSlot(groupKey: string, slot: number, value: any) {
    const existing = config.byGroup?.[groupKey];
    const arr: any[] = Array.isArray(existing) ? [...existing] : [];
    while (arr.length < slotCount) arr.push(null);
    arr[slot] = value;
    setConfigForGroup(groupKey, arr);
  }
  function addSlot() {
    for (const g of groups) {
      const existing = config.byGroup?.[g.key];
      const arr: any[] = Array.isArray(existing) ? [...existing] : [];
      while (arr.length < slotCount) arr.push(null);
      arr.push(null);
      setConfigForGroup(g.key, arr);
    }
  }
  function removeSlot(slot: number) {
    for (const g of groups) {
      const existing = config.byGroup?.[g.key];
      const arr: any[] = Array.isArray(existing) ? [...existing] : [];
      while (arr.length < slotCount) arr.push(null);
      arr.splice(slot, 1);
      setConfigForGroup(g.key, arr);
    }
  }

  // Build the storefront/preview/admin URLs for a picked template.
  function urlsFor(tpl: any) {
    const suffix = templateSuffix(tpl?.name);
    const resource = sampleResourcePath(
      tpl?.category ?? "Products",
      pricingProducts,
      storefrontPaths,
    );
    const withView = suffix ? `${resource}?view=${suffix}` : resource;
    const thumb =
      `/preview-proxy?shop=${encodeURIComponent(shopHost)}&sig=${encodeURIComponent(previewSig)}` +
      (themeNumeric ? `&theme=${themeNumeric}` : "") +
      `&path=${encodeURIComponent(withView)}`;
    const view = `https://${shopHost}${withView}`;
    const edit = themeNumeric
      ? `https://admin.shopify.com/store/${storeHandle}/themes/${themeNumeric}/editor?previewPath=${encodeURIComponent(withView)}`
      : view;
    return { thumb, view, edit };
  }

  return (
    <BlockStack gap="300">
      <InlineStack gap="150" blockAlign="start">
        <InfoDot />
        <Text as="p" variant="bodySm" tone="subdued">
          Select a template and experiment with different designs by dynamically routing visitors through existing template options
        </Text>
      </InlineStack>

      {Array.from({ length: slotCount }).map((_, slotIdx) => {
        const controlPicked = readSlot("control", slotIdx);
        return (
          <div key={slotIdx}>
            {slotCount > 1 ? (
              <InlineStack align="space-between" blockAlign="center">
                <Text as="h3" variant="headingSm">
                  Template change {slotIdx + 1}
                </Text>
                <Button
                  variant="plain"
                  tone="critical"
                  icon={DeleteIcon}
                  onClick={() => removeSlot(slotIdx)}
                  accessibilityLabel="Remove template change"
                />
              </InlineStack>
            ) : null}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(360px, 1fr))",
                gap: 12,
                marginTop: slotCount > 1 ? 8 : 0,
              }}
            >
              {groups.map((g) => {
                const picked = readSlot(g.key, slotIdx);
                const locked = !g.isControl && !controlPicked;
                return (
                  <TemplateGroupCard
                    key={g.key}
                    group={g}
                    picked={picked}
                    locked={locked}
                    urls={picked ? urlsFor(picked) : null}
                    onSelect={() => setModalFor({ slot: slotIdx, groupKey: g.key })}
                    onRemove={() => writeSlot(g.key, slotIdx, null)}
                    onDuplicateControl={
                      !g.isControl && controlPicked
                        ? () => writeSlot(g.key, slotIdx, controlPicked)
                        : undefined
                    }
                  />
                );
              })}
            </div>
          </div>
        );
      })}

      <div>
        <Button icon={PlusIcon} onClick={addSlot}>
          Add another template change
        </Button>
      </div>

      {modalFor !== null ? (
        <TemplateChooserModal
          themeTemplates={themeTemplates}
          lockedCategory={
            modalFor.groupKey === "control"
              ? null
              : readSlot("control", modalFor.slot)?.category ?? null
          }
          current={readSlot(modalFor.groupKey, modalFor.slot)}
          onClose={() => setModalFor(null)}
          onPick={(tpl) => {
            writeSlot(modalFor.groupKey, modalFor.slot, tpl);
            setModalFor(null);
          }}
        />
      ) : null}
    </BlockStack>
  );
}

function TemplateGroupCard({
  group,
  picked,
  locked,
  urls,
  onSelect,
  onRemove,
  onDuplicateControl,
}: {
  group: Group;
  picked: any;
  locked: boolean;
  urls: { thumb: string; view: string; edit: string } | null;
  onSelect: () => void;
  onRemove: () => void;
  onDuplicateControl?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuActions = [
    {
      content: "View in browser",
      icon: ExternalIcon,
      onAction: () => {
        setMenuOpen(false);
        if (urls) window.open(urls.view, "_blank", "noopener");
      },
    },
    {
      content: "Edit in Shopify",
      icon: EditIcon,
      onAction: () => {
        setMenuOpen(false);
        if (urls) window.open(urls.edit, "_blank", "noopener");
      },
    },
    // Only the test group can remove its template; Control is the baseline.
    ...(!group.isControl
      ? [
          {
            content: "Remove template",
            icon: DeleteIcon,
            destructive: true,
            onAction: () => {
              setMenuOpen(false);
              onRemove();
            },
          },
        ]
      : []),
  ];

  return (
    <div
      style={{
        border: "1px solid var(--p-color-border)",
        borderRadius: 12,
        background: "var(--p-color-bg-surface)",
        overflow: "hidden",
        opacity: locked ? 0.6 : 1,
      }}
    >
      {/* Header: group name + actions */}
      <div style={{ padding: "12px 14px", borderBottom: "1px solid var(--p-color-border-tertiary)" }}>
        <InlineStack align="space-between" blockAlign="center">
          <Text as="p" fontWeight="semibold">
            {group.name}
          </Text>
          {picked ? (
            <InlineStack gap="150" blockAlign="center">
              <Button size="slim" icon={RefreshIcon} onClick={onSelect} disabled={locked}>
                Change Template
              </Button>
              <Button
                size="slim"
                icon={EditIcon}
                onClick={() => urls && window.open(urls.edit, "_blank", "noopener")}
                disabled={locked || !urls}
              >
                Edit in Shopify
              </Button>
              <Popover
                active={menuOpen}
                onClose={() => setMenuOpen(false)}
                activator={
                  <Button
                    size="slim"
                    icon={MenuHorizontalIcon}
                    onClick={() => setMenuOpen((o) => !o)}
                    accessibilityLabel="More actions"
                  />
                }
              >
                <ActionList actionRole="menuitem" items={menuActions} />
              </Popover>
            </InlineStack>
          ) : null}
        </InlineStack>
      </div>

      {/* Preview area */}
      <div
        style={{
          height: 230,
          background: "var(--p-color-bg-fill-tertiary)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          position: "relative",
          overflow: "hidden",
        }}
      >
        {picked && urls ? (
          <>
            <iframe
              title={`${group.name} preview`}
              src={urls.thumb}
              loading="lazy"
              scrolling="no"
              style={{
                width: 1200,
                height: 1500,
                border: 0,
                transform: "scale(0.33)",
                transformOrigin: "top left",
                pointerEvents: "none",
              }}
            />
            {/* click-catcher opens the full preview */}
            <button
              onClick={() => window.open(urls.view, "_blank", "noopener")}
              title="Open full preview"
              style={{
                position: "absolute",
                inset: 0,
                background: "transparent",
                border: "none",
                cursor: "pointer",
              }}
            />
          </>
        ) : (
          <InlineStack gap="200" blockAlign="center">
            <Button onClick={onSelect} disabled={locked} icon={PlusIcon}>
              Select a Template
            </Button>
            {onDuplicateControl ? (
              <Button variant="tertiary" onClick={onDuplicateControl} disabled={locked}>
                Duplicate Control
              </Button>
            ) : null}
          </InlineStack>
        )}
      </div>

      {/* Footer: template name + created date + swap */}
      {picked ? (
        <div style={{ padding: "10px 14px" }}>
          <InlineStack align="space-between" blockAlign="center">
            <BlockStack gap="050">
              <InlineStack gap="100" blockAlign="center">
                <svg width="13" height="13" viewBox="0 0 20 20" fill="none" aria-hidden>
                  <path
                    d="M3 3h6l8 8-6 6-8-8V3z"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinejoin="round"
                  />
                  <circle cx="6.5" cy="6.5" r="1" fill="currentColor" />
                </svg>
                <Text as="span" fontWeight="semibold">
                  {picked.name}
                </Text>
              </InlineStack>
              <Text as="span" variant="bodySm" tone="subdued">
                Created: {fmtTemplateDate(picked.createdAt)}
              </Text>
            </BlockStack>
            <Button
              variant="tertiary"
              icon={RefreshIcon}
              onClick={onSelect}
              disabled={locked}
              accessibilityLabel="Change template"
            />
          </InlineStack>
        </div>
      ) : locked ? (
        <div style={{ padding: "10px 14px" }}>
          <Text as="p" variant="bodySm" tone="subdued">
            Pick a template for Control Group first.
          </Text>
        </div>
      ) : null}
    </div>
  );
}

function fmtTemplateDate(d: string | undefined) {
  if (!d) return "—";
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return String(d);
  return dt.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

const TEMPLATE_TABS = [
  "Homepage",
  "Pages",
  "Products",
  "Collections",
  "Blogs",
  "Blogposts",
] as const;

function TemplateChooserModal({
  themeTemplates,
  lockedCategory,
  current,
  onClose,
  onPick,
}: {
  themeTemplates: Array<{ name: string; filename: string; createdAt: string; category: string }>;
  lockedCategory: string | null;
  current: { name: string; filename: string; category: string } | null;
  onClose: () => void;
  onPick: (tpl: { name: string; filename: string; category: string; createdAt: string }) => void;
}) {
  const initialTab = lockedCategory
    ? Math.max(0, TEMPLATE_TABS.indexOf(lockedCategory as any))
    : current
      ? Math.max(0, TEMPLATE_TABS.indexOf(current.category as any))
      : 0;
  const [tab, setTab] = useState(initialTab);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string | null>(current?.filename ?? null);

  const activeCategory = TEMPLATE_TABS[tab];
  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return themeTemplates
      .filter((t) => t.category === activeCategory)
      .filter((t) => (q ? t.name.toLowerCase().includes(q) : true));
  }, [themeTemplates, activeCategory, query]);

  const pickedTpl = picked ? themeTemplates.find((t) => t.filename === picked) : null;

  return (
    <Modal
      open
      onClose={onClose}
      title="Choose a template"
      size="large"
      primaryAction={{
        content: "Done",
        disabled: !pickedTpl,
        onAction: () => {
          if (pickedTpl) onPick(pickedTpl);
        },
      }}
      secondaryActions={[{ content: "Cancel", onAction: onClose }]}
    >
      <Modal.Section>
        <BlockStack gap="300">
          <InlineStack align="space-between" blockAlign="center">
            <Tabs
              tabs={TEMPLATE_TABS.map((c, i) => ({
                id: `tpl-tab-${i}`,
                content: c,
                // When a category is locked (non-Control variants), disable all other tabs
                disabled: lockedCategory !== null && c !== lockedCategory,
              }))}
              selected={tab}
              onSelect={setTab}
            />
            <div style={{ minWidth: 220 }}>
              <TextField
                label=""
                labelHidden
                value={query}
                onChange={setQuery}
                placeholder="Search templates"
                autoComplete="off"
                prefix="🔍"
              />
            </div>
          </InlineStack>

          <div
            style={{
              border: "1px solid var(--p-color-border)",
              borderRadius: 8,
              overflow: "hidden",
            }}
          >
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "48px 32px 1fr",
                padding: "10px 16px",
                background: "var(--p-color-bg-fill-secondary)",
                borderBottom: "1px solid var(--p-color-border)",
                fontSize: 12,
                fontWeight: 600,
                color: "var(--p-color-text)",
              }}
            >
              <div />
              <div />
              <div>Template</div>
            </div>
            {list.length === 0 ? (
              <div
                style={{
                  padding: 40,
                  textAlign: "center",
                  color: "var(--p-color-text-subdued)",
                }}
              >
                No templates for {activeCategory} yet.
              </div>
            ) : (
              list.map((t) => {
                const isPicked = picked === t.filename;
                return (
                  <button
                    key={t.filename}
                    type="button"
                    onClick={() => setPicked(t.filename)}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "48px 32px 1fr",
                      alignItems: "center",
                      width: "100%",
                      padding: "10px 16px",
                      background: isPicked
                        ? "var(--p-color-bg-surface-selected)"
                        : "white",
                      border: "none",
                      borderBottom: "1px solid var(--p-color-border-tertiary)",
                      textAlign: "left",
                      cursor: "pointer",
                    }}
                  >
                    <Checkbox checked={isPicked} />
                    <span style={{ fontSize: 16 }} aria-hidden>
                      {ICON_FOR_CATEGORY[t.category] ?? "📄"}
                    </span>
                    <BlockStack gap="050">
                      <Text as="span" fontWeight="semibold">
                        {t.name}
                      </Text>
                      <Text as="p" variant="bodySm" tone="subdued">
                        Created: {new Date(t.createdAt).toLocaleDateString("en-US", {
                          month: "long",
                          day: "numeric",
                          year: "numeric",
                        })}
                      </Text>
                    </BlockStack>
                  </button>
                );
              })
            )}
          </div>
        </BlockStack>
      </Modal.Section>
    </Modal>
  );
}

const ICON_FOR_CATEGORY: Record<string, string> = {
  Homepage: "🏠",
  Pages: "📄",
  Products: "📦",
  Collections: "📚",
  Blogs: "📰",
  Blogposts: "✎",
};

function friendlyPathLabel(
  path: string,
  storefrontPaths: Array<{ path: string; label: string; group: string }>,
) {
  const p = (path || "").trim();
  if (p === "" || p === "/") return "Home";
  const match = storefrontPaths.find((sp) => sp.path === p);
  if (match) return match.label;
  return p;
}

function themeDisplayName(t: { name: string; role: string }) {
  const role = (t.role || "").toUpperCase();
  if (role === "MAIN" || role === "PUBLISHED") return "Live theme";
  return t.name;
}

function VisualEditor({
  groups,
  activeGroupKey,
  setActiveGroupKey,
  testName,
  storefrontUrl,
  storefrontPaths,
  themes,
  visualEdits,
  onSaveEdit,
  onRemoveEdit,
  onClose,
}: {
  groups: Group[];
  activeGroupKey: string;
  setActiveGroupKey: (key: string | null) => void;
  testName: string;
  storefrontUrl: string;
  storefrontPaths: Array<{ path: string; label: string; group: string }>;
  themes: Array<{ id: string; name: string; role: string; createdAt: string }>;
  visualEdits: Record<string, VisualEdit[]>;
  onSaveEdit: (groupKey: string, edit: VisualEdit) => void;
  onRemoveEdit: (groupKey: string, selector: string) => void;
  onClose: () => void;
}) {
  // Read straight from the route loader (VisualEditor lives in the same module)
  // to avoid threading the signed-shop value through every intermediate component.
  const { previewSig } = useLoaderData<typeof loader>();
  const [mode, setMode] = useState<"select" | "navigate">("navigate");
  const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
  const [path, setPath] = useState("/");
  const [pathFocused, setPathFocused] = useState(false);
  const [themeId, setThemeId] = useState(
    themes.find((t) => t.role === "MAIN")?.id ?? themes[0]?.id ?? "",
  );
  const [frameLoading, setFrameLoading] = useState(true);
  const [variantMenuOpen, setVariantMenuOpen] = useState(false);
  const [elementsOpen, setElementsOpen] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Full-screen toggle: expands the editor to cover the whole window (hiding the
  // Shopify admin chrome). Uses the browser Fullscreen API on the editor root;
  // Shopify grants fullscreen permission to embedded app iframes.
  const editorRootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function onFsChange() {
      setIsFullscreen(!!document.fullscreenElement);
    }
    onFsChange();
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);
  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      /* fullscreen may be blocked by the host; ignore */
    }
  }
  // Backup: if the open-click didn't already enter full screen, try once on
  // mount (still within the click's activation window in most browsers).
  useEffect(() => {
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {
        /* blocked — the Full screen button still works */
      });
    }
  }, []);
  // Control is the unchanged baseline: it's view-only, never edited.
  const controlKey = groups.find((g) => g.isControl)?.key;
  const isControlActive = activeGroupKey === controlKey;
  // Element-edit state: when an element on the storefront iframe is selected
  // (via postMessage from the theme extension's inspector overlay), these
  // hold the pending edit so Save/Discard can act on it.
  const [selectedEl, setSelectedEl] = useState<{
    selector: string;
    originalText: string;
    originalHtml: string;
  } | null>(null);
  const [editTab, setEditTab] = useState<"text" | "html">("text");
  const [editText, setEditText] = useState("");
  const [editHtml, setEditHtml] = useState("");
  const [hideElement, setHideElement] = useState(false);
  const [elementLabel, setElementLabel] = useState("");
  const activeGroup = groups.find((g) => g.key === activeGroupKey) ?? groups[0];
  const activeGroupIdx = groups.findIndex((g) => g.key === activeGroupKey);
  const activeColor = GROUP_COLORS[activeGroupIdx % GROUP_COLORS.length];
  const themeName = themes.find((t) => t.id === themeId)?.name ?? "Live theme";
  // Build the iframe URL: start with the user's picked path, then layer on:
  //   - ?preview_theme_id=<themeId>  → so we preview the SELECTED theme, not live
  //   - &cl_editor=1 + mode          → tells convertlab.js to activate its
  //                                    inspector overlay (hover highlights,
  //                                    click sends element info back to parent
  //                                    via postMessage)
  const previewThemeNumeric = (() => {
    const t = themes.find((th) => th.id === themeId);
    if (!t) return "";
    const m = String(t.id).match(/(\d+)$/);
    return m ? m[1] : "";
  })();
  // Shopify sends `X-Frame-Options: DENY` + `frame-ancestors 'none'` on every
  // storefront page, so we can't embed the storefront URL directly — the iframe
  // points at our own `/preview-proxy`, which re-serves the storefront from our
  // origin with the framing restrictions stripped. See app/routes/preview-proxy.tsx.
  const shopHost = storefrontUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");
  // Keep the current mode out of the URL deps: toggling Select/Navigate is sent
  // to the iframe via a `set_mode` postMessage (below) so it doesn't reload. A
  // navigation (path/theme change) carries whatever mode is live at that moment.
  const modeRef = useRef(mode);
  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);
  // Switching variant is in the deps so the iframe reloads to a clean page and
  // then replays that variant's saved edits (see the "ready" handler below).
  const frameSrc = useMemo(() => {
    const params = new URLSearchParams();
    params.set("shop", shopHost);
    params.set("sig", previewSig);
    if (previewThemeNumeric) params.set("theme", previewThemeNumeric);
    params.set("cl_editor", "1");
    params.set("cl_editor_mode", modeRef.current);
    params.set("path", path && path.startsWith("/") ? path : `/${path || ""}`);
    return `/preview-proxy?${params.toString()}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shopHost, previewSig, previewThemeNumeric, path, activeGroupKey]);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  function postToIframe(msg: Record<string, unknown>) {
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { source: "convertlab-admin", ...msg },
        "*",
      );
    } catch {
      /* ignore */
    }
  }
  // Keep the latest edits/variant reachable from the (once-registered) message
  // listener without re-subscribing on every change.
  const editsRef = useRef(visualEdits);
  const groupRef = useRef(activeGroupKey);
  const controlActiveRef = useRef(isControlActive);
  useEffect(() => {
    editsRef.current = visualEdits;
  }, [visualEdits]);
  useEffect(() => {
    groupRef.current = activeGroupKey;
  }, [activeGroupKey]);
  useEffect(() => {
    controlActiveRef.current = isControlActive;
  }, [isControlActive]);

  // Control is view-only: force Navigate mode and never keep a pending edit.
  useEffect(() => {
    if (isControlActive) {
      if (mode === "select") setMode("navigate");
      setSelectedEl(null);
    }
  }, [isControlActive, mode]);

  function replayEdits() {
    const list = editsRef.current[groupRef.current] ?? [];
    if (list.length) postToIframe({ type: "apply_edits", edits: list });
  }

  // Receive events from the iframe inspector: element selections (click in
  // "select" mode) and the one-time "ready" ping (replay saved edits then).
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      const d = e.data;
      if (!d || typeof d !== "object") return;
      if (d.source !== "convertlab-editor") return;
      if (d.type === "ready") {
        // Re-sync mode first (the new iframe loads in whatever mode the URL
        // carried), then replay this variant's saved edits.
        postToIframe({ type: "set_mode", mode: modeRef.current });
        replayEdits();
      } else if (d.type === "element_selected") {
        if (controlActiveRef.current) return; // control is view-only
        setSelectedEl({
          selector: String(d.selector || ""),
          originalText: String(d.text || ""),
          originalHtml: String(d.html || ""),
        });
        setEditText(String(d.text || ""));
        setEditHtml(String(d.html || ""));
        setHideElement(false);
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // When mode flips in the parent, tell the iframe so it can toggle its
  // inspector overlay without reloading.
  useEffect(() => {
    postToIframe({ type: "set_mode", mode });
  }, [mode]);

  // Live preview: as the merchant types/toggles in the edit panel, apply the
  // in-progress change to the iframe immediately (before Save), but only once
  // they've actually changed something — so merely selecting an element doesn't
  // mutate it. Discard/reload restores the original.
  useEffect(() => {
    if (!selectedEl) return;
    const changed =
      hideElement ||
      (editTab === "text" && editText !== selectedEl.originalText) ||
      (editTab === "html" && editHtml !== selectedEl.originalHtml);
    if (!changed) return;
    postToIframe({
      type: "apply_edit",
      edit: {
        selector: selectedEl.selector,
        mode: editTab,
        hide: hideElement,
        ...(editTab === "html" ? { html: editHtml } : { text: editText }),
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEl, editTab, editText, editHtml, hideElement]);

  function reloadPreview() {
    const el = iframeRef.current;
    if (el) {
      // eslint-disable-next-line no-self-assign
      el.src = el.src;
    }
  }

  return (
    <div
      ref={editorRootRef}
      style={{
        position: "fixed",
        inset: 0,
        background: isFullscreen ? "white" : "rgba(10,10,10,0.55)",
        zIndex: 500,
        display: "flex",
        flexDirection: "column",
      }}
      role="dialog"
      aria-label="Visual editor"
    >
      {/* Top bar */}
      <div
        style={{
          background: "white",
          borderBottom: "1px solid var(--p-color-border)",
          padding: "10px 16px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div
            style={{
              width: 28,
              height: 28,
              borderRadius: 6,
              background: "#059669",
              color: "white",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 11,
              fontWeight: 700,
            }}
          >
            AB
          </div>
          <Text as="span" fontWeight="semibold">
            {testName}
          </Text>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            onClick={toggleFullscreen}
            style={{
              background: "none",
              border: "1px solid var(--p-color-border)",
              height: 28,
              padding: "0 12px",
              borderRadius: 999,
              cursor: "pointer",
              fontSize: 13,
              fontWeight: 500,
              lineHeight: 1,
              display: "flex",
              alignItems: "center",
              gap: 6,
              color: "var(--p-color-text)",
            }}
          >
            <span aria-hidden>{isFullscreen ? "🡼" : "⛶"}</span>
            {isFullscreen ? "Exit full screen" : "Full screen"}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close visual editor"
            style={{
              background: "none",
              border: "1px solid var(--p-color-border)",
              width: 28,
              height: 28,
              borderRadius: 999,
              cursor: "pointer",
              fontSize: 15,
              lineHeight: 1,
              color: "var(--p-color-text)",
            }}
          >
            ×
          </button>
        </div>
      </div>

      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        {/* Left sidebar */}
        <aside
          style={{
            width: 260,
            background: "white",
            borderRight: "1px solid var(--p-color-border)",
            padding: 16,
            display: "flex",
            flexDirection: "column",
            gap: 14,
            overflow: "auto",
          }}
        >
          <BlockStack gap="150">
            <Text as="p" variant="bodySm" fontWeight="semibold">
              Select a variant
            </Text>
            {/* Inline dropdown (not Polaris Popover): the editor overlay sits at
                z-index 500, above Polaris' popover portal, so a Popover would open
                behind it. This renders in-place with a higher local z-index. */}
            <div style={{ position: "relative" }}>
              <button
                type="button"
                onClick={() => setVariantMenuOpen((o) => !o)}
                style={{
                  width: "100%",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  padding: "7px 10px",
                  border: "1px solid var(--p-color-border)",
                  borderRadius: 8,
                  background: "var(--p-color-bg-surface)",
                  cursor: "pointer",
                }}
              >
                <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <Dot color={activeColor} />
                  <Text as="span" variant="bodyMd" truncate>
                    {activeGroup?.name}
                  </Text>
                  {isControlActive ? <Badge>View only</Badge> : null}
                </span>
                <span
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                    width: 20,
                    height: 20,
                    transition: "transform 0.15s ease",
                    transform: variantMenuOpen ? "rotate(180deg)" : "none",
                  }}
                >
                  <Icon source={ChevronDownIcon} tone="subdued" />
                </span>
              </button>
              {variantMenuOpen ? (
                <>
                  <div
                    onClick={() => setVariantMenuOpen(false)}
                    style={{ position: "fixed", inset: 0, zIndex: 40 }}
                  />
                  <div
                    role="listbox"
                    style={{
                      position: "absolute",
                      top: "calc(100% + 4px)",
                      left: 0,
                      right: 0,
                      zIndex: 50,
                      background: "white",
                      border: "1px solid var(--p-color-border)",
                      borderRadius: 8,
                      boxShadow: "0 4px 16px rgba(0,0,0,0.14)",
                      padding: 4,
                    }}
                  >
                    {groups.map((g, i) => {
                      const color = GROUP_COLORS[i % GROUP_COLORS.length];
                      const selected = g.key === activeGroupKey;
                      return (
                        <button
                          key={g.key}
                          type="button"
                          onClick={() => {
                            setActiveGroupKey(g.key);
                            setVariantMenuOpen(false);
                          }}
                          style={{
                            width: "100%",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            padding: "8px 10px",
                            border: "none",
                            borderRadius: 6,
                            background: selected
                              ? "var(--p-color-bg-surface-selected)"
                              : "transparent",
                            cursor: "pointer",
                            textAlign: "left",
                          }}
                        >
                          <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                            <Dot color={color} />
                            <Text as="span" variant="bodyMd" truncate>
                              {g.name}
                            </Text>
                          </span>
                          {g.isControl ? <Badge>View only</Badge> : null}
                        </button>
                      );
                    })}
                  </div>
                </>
              ) : null}
            </div>
          </BlockStack>

          <div style={{ borderTop: "1px solid var(--p-color-border)" }} />

          <BlockStack gap="150">
            <button
              type="button"
              onClick={() => setElementsOpen((o) => !o)}
              aria-expanded={elementsOpen}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                width: "100%",
                background: "none",
                border: "none",
                padding: 0,
                cursor: "pointer",
                color: "var(--p-color-text)",
              }}
            >
              <Text as="span" variant="bodyMd" fontWeight="semibold">
                Elements
              </Text>
              <span
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 20,
                  height: 20,
                }}
              >
                <Icon source={elementsOpen ? ChevronUpIcon : ChevronDownIcon} tone="subdued" />
              </span>
            </button>
            {!elementsOpen ? null : isControlActive ? (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  textAlign: "center",
                  padding: "28px 8px",
                  gap: 10,
                }}
              >
                <Badge>View only</Badge>
                <Text as="p" variant="bodyMd" fontWeight="semibold">
                  Control is view only
                </Text>
                <Text as="p" variant="bodySm" tone="subdued">
                  The Control group is your unchanged baseline, shown to half your
                  visitors for comparison. Switch to a test variant to make edits.
                </Text>
              </div>
            ) : selectedEl ? (
              <ElementEditPanel
                editTab={editTab}
                setEditTab={setEditTab}
                editText={editText}
                setEditText={setEditText}
                editHtml={editHtml}
                setEditHtml={setEditHtml}
                hideElement={hideElement}
                setHideElement={setHideElement}
                elementLabel={elementLabel}
                setElementLabel={setElementLabel}
                onDiscard={() => {
                  setSelectedEl(null);
                  setEditText("");
                  setEditHtml("");
                  setHideElement(false);
                  setElementLabel("");
                  // Revert the un-saved live change (saved edits replay on load).
                  reloadPreview();
                }}
                onSave={() => {
                  if (!selectedEl) return;
                  const edit: VisualEdit = {
                    selector: selectedEl.selector,
                    mode: editTab,
                    hide: hideElement,
                    label: elementLabel || undefined,
                    originalText: selectedEl.originalText,
                    ...(editTab === "html"
                      ? { html: editHtml }
                      : { text: editText }),
                  };
                  // Persist on the variant and apply it live in the preview.
                  onSaveEdit(activeGroupKey, edit);
                  postToIframe({ type: "apply_edit", edit });
                  setSelectedEl(null);
                  setEditText("");
                  setEditHtml("");
                  setHideElement(false);
                  setElementLabel("");
                }}
              />
            ) : (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                textAlign: "center",
                padding: "28px 8px",
                gap: 10,
              }}
            >
              <div
                style={{
                  width: 42,
                  height: 42,
                  borderRadius: 10,
                  background: "var(--p-color-bg-surface-secondary)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: 18,
                }}
                aria-hidden
              >
                {mode === "select" ? "⌖" : "⇢"}
              </div>
              <Text as="p" variant="bodyMd" fontWeight="semibold">
                {mode === "select" ? "Select an element" : "Navigate your site"}
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                {mode === "select"
                  ? "Click any element on the storefront preview to edit its text, style or visibility."
                  : "Use deactivated inspector to navigate, then activate it to select an element."}
              </Text>
            </div>
            )}

            {elementsOpen && (visualEdits[activeGroupKey]?.length ?? 0) > 0 ? (
              <div style={{ borderTop: "1px solid var(--p-color-border)", paddingTop: 12 }}>
                <BlockStack gap="150">
                  <Text as="p" variant="bodySm" fontWeight="semibold">
                    Saved edits ({visualEdits[activeGroupKey].length})
                  </Text>
                  {visualEdits[activeGroupKey].map((e) => (
                    <div
                      key={e.selector}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "6px 8px",
                        background: "var(--p-color-bg-surface-secondary)",
                        borderRadius: 6,
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <Text as="p" variant="bodySm" truncate>
                          {e.label ||
                            (e.hide
                              ? "Hidden element"
                              : e.mode === "html"
                                ? "HTML edit"
                                : e.text || "Text edit")}
                        </Text>
                        <Text as="p" variant="bodyXs" tone="subdued" truncate>
                          {e.selector}
                        </Text>
                      </div>
                      <Button
                        variant="tertiary"
                        tone="critical"
                        icon={DeleteIcon}
                        accessibilityLabel="Remove edit"
                        onClick={() => {
                          onRemoveEdit(activeGroupKey, e.selector);
                          // Reload the preview so the removed edit is undone.
                          reloadPreview();
                        }}
                      />
                    </div>
                  ))}
                </BlockStack>
              </div>
            ) : null}
          </BlockStack>
        </aside>

        {/* Main area */}
        <main
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            background: "#f4f5f6",
            minWidth: 0,
          }}
        >
          {/* Toolbar */}
          <div
            style={{
              background: "white",
              borderBottom: "1px solid var(--p-color-border)",
              padding: "8px 12px",
              display: "flex",
              alignItems: "center",
              gap: 10,
              flexShrink: 0,
            }}
          >
            <div
              style={{
                display: "flex",
                background: "var(--p-color-bg-surface-secondary)",
                borderRadius: 8,
                padding: 2,
              }}
            >
              <ToolbarPill
                selected={mode === "select"}
                onClick={() => setMode("select")}
                icon="⌖"
                disabled={isControlActive}
              >
                Select
              </ToolbarPill>
              <ToolbarPill
                selected={mode === "navigate"}
                onClick={() => setMode("navigate")}
                icon="⌕"
              >
                Navigate
              </ToolbarPill>
            </div>

            <div style={{ flex: 1, maxWidth: 420, position: "relative" }}>
              <TextField
                label=""
                labelHidden
                value={pathFocused ? path : (friendlyPathLabel(path, storefrontPaths))}
                onChange={setPath}
                onFocus={() => setPathFocused(true)}
                onBlur={() => {
                  // slight delay so option mousedown can register
                  setTimeout(() => setPathFocused(false), 150);
                }}
                placeholder="Home"
                autoComplete="off"
                prefix="🔍"
              />
              {pathFocused ? (
                <PathDropdown
                  paths={storefrontPaths}
                  query={path}
                  onPick={(p) => {
                    setPath(p);
                    setPathFocused(false);
                  }}
                />
              ) : null}
            </div>

            <div style={{ minWidth: 160 }}>
              <Select
                label=""
                labelHidden
                options={themes.map((t) => ({
                  label: `${dotFor("#059669")} ${themeDisplayName(t)}`,
                  value: t.id,
                }))}
                value={themeId}
                onChange={setThemeId}
              />
            </div>

            <ButtonGroup variant="segmented">
              <Button
                icon={DesktopIcon}
                pressed={viewport === "desktop"}
                onClick={() => setViewport("desktop")}
                accessibilityLabel="Desktop preview"
              />
              <Button
                icon={MobileIcon}
                pressed={viewport === "mobile"}
                onClick={() => setViewport("mobile")}
                accessibilityLabel="Mobile preview"
              />
            </ButtonGroup>

            <ButtonGroup>
              <Button icon={UndoIcon} disabled accessibilityLabel="Undo" />
              <Button icon={RedoIcon} disabled accessibilityLabel="Redo" />
            </ButtonGroup>
            <Button variant="primary" disabled>
              Save
            </Button>
          </div>

          {/* Storefront preview */}
          <div
            style={{
              flex: 1,
              padding: 18,
              overflow: "auto",
              display: "flex",
              justifyContent: "center",
              alignItems: "flex-start",
            }}
          >
            <div
              style={{
                width: viewport === "desktop" ? "100%" : 390,
                maxWidth: viewport === "desktop" ? 1100 : 390,
                background: "white",
                borderRadius: 10,
                boxShadow: "0 2px 10px rgba(0,0,0,0.08)",
                overflow: "hidden",
                height: "100%",
                display: "flex",
                flexDirection: "column",
                minHeight: 500,
              }}
            >
              <div style={{ flex: 1, position: "relative", background: "white" }}>
                {frameLoading ? (
                  <div
                    style={{
                      position: "absolute",
                      inset: 0,
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 12,
                      color: "var(--p-color-text-subdued)",
                      background: "white",
                      pointerEvents: "none",
                    }}
                  >
                    <div
                      style={{
                        width: 28,
                        height: 28,
                        border: "3px solid rgba(0,0,0,0.12)",
                        borderTopColor: activeColor,
                        borderRadius: "50%",
                        animation: "spin 0.9s linear infinite",
                      }}
                    />
                    <span>Loading storefront…</span>
                  </div>
                ) : null}
                <iframe
                  ref={iframeRef}
                  title="Storefront preview"
                  src={frameSrc}
                  onLoad={() => setFrameLoading(false)}
                  style={{
                    border: "none",
                    width: "100%",
                    height: "100%",
                    display: "block",
                  }}
                />
              </div>
            </div>
          </div>
        </main>
      </div>

      <style>{`
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
      `}</style>
    </div>
  );
}

function ElementEditPanel({
  editTab,
  setEditTab,
  editText,
  setEditText,
  editHtml,
  setEditHtml,
  hideElement,
  setHideElement,
  elementLabel,
  setElementLabel,
  onDiscard,
  onSave,
}: {
  editTab: "text" | "html";
  setEditTab: (t: "text" | "html") => void;
  editText: string;
  setEditText: (v: string) => void;
  editHtml: string;
  setEditHtml: (v: string) => void;
  hideElement: boolean;
  setHideElement: (v: boolean) => void;
  elementLabel: string;
  setElementLabel: (v: string) => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  return (
    <BlockStack gap="300">
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: 0,
          border: "1px solid var(--p-color-border)",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        <button
          type="button"
          onClick={() => setEditTab("text")}
          style={{
            padding: "6px 10px",
            background:
              editTab === "text"
                ? "var(--p-color-bg-surface-secondary)"
                : "var(--p-color-bg-surface)",
            border: "none",
            borderRight: "1px solid var(--p-color-border)",
            cursor: "pointer",
            fontSize: 12,
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
          }}
        >
          <span aria-hidden>A</span>
          Edit Text
        </button>
        <button
          type="button"
          onClick={() => setEditTab("html")}
          style={{
            padding: "6px 10px",
            background:
              editTab === "html"
                ? "var(--p-color-bg-surface-secondary)"
                : "var(--p-color-bg-surface)",
            border: "none",
            cursor: "pointer",
            fontSize: 12,
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
          }}
        >
          <span aria-hidden>{"</>"}</span>
          Edit HTML
        </button>
      </div>

      {editTab === "text" ? (
        <BlockStack gap="150">
          <Text as="p" variant="bodySm" fontWeight="semibold">
            Edit text
          </Text>
          <div style={{ position: "relative" }}>
            <TextField
              label=""
              labelHidden
              value={editText}
              onChange={setEditText}
              multiline={4}
              autoComplete="off"
            />
            <div
              style={{
                position: "absolute",
                right: 8,
                bottom: 8,
                width: 22,
                height: 22,
                borderRadius: "50%",
                background: "#059669",
                color: "white",
                fontSize: 14,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                pointerEvents: "none",
              }}
              aria-hidden
            >
              ✓
            </div>
          </div>
        </BlockStack>
      ) : (
        <BlockStack gap="150">
          <Text as="p" variant="bodySm" fontWeight="semibold">
            Edit HTML
          </Text>
          <TextField
            label=""
            labelHidden
            value={editHtml}
            onChange={setEditHtml}
            multiline={4}
            autoComplete="off"
          />
        </BlockStack>
      )}

      <InlineStack align="space-between" blockAlign="center">
        <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={hideElement}
            onChange={(e) => setHideElement(e.target.checked)}
          />
          <Text as="span" variant="bodySm">
            Hide element
          </Text>
        </label>
        <InlineStack gap="150">
          <Button onClick={onDiscard}>Discard</Button>
          <Button variant="primary" onClick={onSave}>
            Save
          </Button>
        </InlineStack>
      </InlineStack>

      <div style={{ borderTop: "1px solid var(--p-color-border)", paddingTop: 10 }}>
        <BlockStack gap="150">
          <InlineStack gap="100" blockAlign="center">
            <Text as="p" variant="bodySm" fontWeight="semibold">
              Element label
            </Text>
            <Text as="span" variant="bodySm" tone="subdued">
              (optional)
            </Text>
          </InlineStack>
          <TextField
            label=""
            labelHidden
            value={elementLabel}
            onChange={setElementLabel}
            placeholder="Label for your reference"
            autoComplete="off"
          />
        </BlockStack>
      </div>
    </BlockStack>
  );
}

function PathDropdown({
  paths,
  query,
  onPick,
  anchor,
}: {
  paths: Array<{ path: string; label: string; group: string }>;
  query: string;
  onPick: (path: string) => void;
  /** Absolute coordinates of the anchor input; when provided, the dropdown
   * renders as a portal on document.body with position: fixed so it escapes
   * any parent stacking context (modals, cards, Shopify's admin shell). */
  anchor?: { left: number; top: number; width: number };
}) {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? paths.filter(
        (p) =>
          p.path.toLowerCase().includes(q) || p.label.toLowerCase().includes(q),
      )
    : paths;
  const groups: Record<string, typeof filtered> = {};
  for (const p of filtered) {
    (groups[p.group] ??= []).push(p);
  }
  const groupOrder = ["Root", "Products", "Collections", "Pages", "Blogs"];
  const orderedGroups = groupOrder.filter((g) => groups[g]?.length);

  const body =
    orderedGroups.length === 0 ? (
      <div style={{ padding: "10px 14px", color: "var(--p-color-text-subdued)" }}>
        No matching pages
      </div>
    ) : (
      orderedGroups.map((g) => (
        <div key={g}>
          {orderedGroups.length > 1 ? (
            <div
              style={{
                padding: "6px 14px 4px",
                fontSize: 11,
                fontWeight: 600,
                color: "var(--p-color-text-subdued)",
                textTransform: "uppercase",
                letterSpacing: 0.4,
              }}
            >
              {g}
            </div>
          ) : null}
          {groups[g].slice(0, 20).map((p) => (
            <button
              key={p.path + p.label}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(p.path);
              }}
              style={{
                display: "block",
                width: "100%",
                textAlign: "left",
                background: "transparent",
                border: "none",
                padding: "8px 14px",
                fontSize: 13,
                color: "var(--p-color-text)",
                cursor: "pointer",
              }}
              onMouseEnter={(e) =>
                (e.currentTarget.style.background =
                  "var(--p-color-bg-surface-secondary)")
              }
              onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
            >
              {p.label}
            </button>
          ))}
        </div>
      ))
    );

  if (anchor && typeof document !== "undefined") {
    return createPortal(
      <div
        style={{
          position: "fixed",
          left: anchor.left,
          top: anchor.top,
          width: anchor.width,
          background: "white",
          border: "1px solid var(--p-color-border)",
          borderRadius: 8,
          boxShadow: "0 8px 24px rgba(0,0,0,0.12)",
          maxHeight: 320,
          overflow: "auto",
          zIndex: 2147483647,
          padding: "6px 0",
        }}
      >
        {body}
      </div>,
      document.body,
    );
  }

  return (
    <div
      style={{
        position: "absolute",
        top: "calc(100% + 4px)",
        left: 0,
        right: 0,
        background: "white",
        border: "1px solid var(--p-color-border)",
        borderRadius: 8,
        boxShadow: "0 8px 24px rgba(0,0,0,0.12)",
        maxHeight: 320,
        overflow: "auto",
        zIndex: 10,
        padding: "6px 0",
      }}
    >
      {body}
    </div>
  );
}

function ToolbarPill({
  selected,
  onClick,
  icon,
  children,
  disabled,
}: {
  selected: boolean;
  onClick: () => void;
  icon: string;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={disabled ? undefined : onClick}
      disabled={disabled}
      title={disabled ? "Control is view only — switch to a test variant to edit" : undefined}
      style={{
        border: "none",
        background: selected ? "white" : "transparent",
        color: disabled ? "var(--p-color-text-disabled)" : "var(--p-color-text)",
        padding: "5px 12px",
        borderRadius: 6,
        fontSize: 13,
        fontWeight: 500,
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.6 : 1,
        boxShadow: selected ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
        display: "flex",
        alignItems: "center",
        gap: 6,
      }}
    >
      <span aria-hidden>{icon}</span>
      {children}
    </button>
  );
}

function ViewportBtn({
  selected,
  onClick,
  label,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      style={{
        border: "none",
        background: selected ? "white" : "transparent",
        padding: "4px 10px",
        borderRadius: 6,
        fontSize: 14,
        cursor: "pointer",
        boxShadow: selected ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
      }}
    >
      {children}
    </button>
  );
}

function Dot({ color }: { color: string }) {
  return (
    <div
      aria-hidden
      style={{
        width: 10,
        height: 10,
        borderRadius: "50%",
        background: color,
      }}
    />
  );
}

function dotFor(color: string) {
  // Polaris Select options take plain strings — we embed a bullet char and color it via CSS variable in title.
  void color;
  return "●";
}

function ThemeTestBody({
  groups,
  config,
  themes,
  storefrontUrl,
  onPickTheme,
}: {
  groups: Group[];
  config: { byGroup: Record<string, any> };
  themes: Array<{ id: string; name: string; role: string; createdAt: string }>;
  storefrontUrl: string;
  onPickTheme: (groupKey: string) => void;
}) {
  const overLimit = themes.length >= 20;

  // Collect the theme ids actually picked by any group.
  const pickedThemeIds = useMemo(() => {
    const ids: string[] = [];
    for (const g of groups) {
      const pick = config.byGroup?.[g.key];
      if (pick?.themeId && !ids.includes(pick.themeId)) ids.push(pick.themeId);
    }
    return ids;
  }, [groups, config.byGroup]);

  const fetcher = useFetcher<{
    results: Array<{
      themeId: string;
      themeName: string;
      status: "enabled" | "disabled" | "unknown";
    }>;
  }>();

  // Re-run the embed check whenever the set of picked themes changes.
  const lastCheckedKey = useRef<string>("");
  useEffect(() => {
    if (pickedThemeIds.length === 0) return;
    const key = pickedThemeIds.slice().sort().join("|");
    if (key === lastCheckedKey.current) return;
    lastCheckedKey.current = key;
    fetcher.submit(JSON.stringify({ themeIds: pickedThemeIds }), {
      method: "post",
      action: "/app/api/check-embeds",
      encType: "application/json",
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickedThemeIds.join("|")]);

  const checking = fetcher.state !== "idle";
  const disabledThemes =
    fetcher.data?.results?.filter((r) => r.status === "disabled") ?? [];
  const unknownThemes =
    fetcher.data?.results?.filter((r) => r.status === "unknown") ?? [];

  const shop = storefrontUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");

  function embedEditorLink(themeId: string) {
    // "gid://shopify/OnlineStoreTheme/138423423423" → "138423423423"
    const numericId = themeId.split("/").pop();
    return `https://${shop}/admin/themes/${numericId}/editor?context=apps`;
  }

  function recheck() {
    if (pickedThemeIds.length === 0) return;
    lastCheckedKey.current = "";
    fetcher.submit(JSON.stringify({ themeIds: pickedThemeIds }), {
      method: "post",
      action: "/app/api/check-embeds",
      encType: "application/json",
    });
  }

  return (
    <BlockStack gap="300">
      <Text as="p" variant="bodySm" tone="subdued">
        Choose a store theme and test different designs by dynamically redirecting visitors to Shopify draft themes.
      </Text>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
          gap: 12,
        }}
      >
        {groups.map((g, i) => {
          const picked = config.byGroup?.[g.key];
          return (
            <div
              key={g.key}
              style={{
                border: "1px solid var(--p-color-border)",
                borderRadius: 10,
                padding: 14,
                background: "var(--p-color-bg-surface)",
              }}
            >
              <InlineStack gap="150" blockAlign="center">
                <div
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: 2,
                    background: GROUP_COLORS[i % GROUP_COLORS.length],
                  }}
                />
                <Text as="p" fontWeight="semibold">
                  {g.name}
                </Text>
              </InlineStack>
              <div
                style={{
                  marginTop: 10,
                  background: "var(--p-color-bg-fill-tertiary)",
                  borderRadius: 8,
                  height: 160,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {picked ? (
                  <BlockStack gap="150" inlineAlign="center">
                    <Text as="span" fontWeight="semibold">
                      {picked.themeName}
                    </Text>
                    <Button onClick={() => onPickTheme(g.key)}>Change theme</Button>
                  </BlockStack>
                ) : (
                  <Button onClick={() => onPickTheme(g.key)}>Select a Theme</Button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {overLimit ? (
        <Banner tone="warning">
          Your store has reached Shopify&apos;s 20-theme limit. Delete an unused theme from your Shopify admin to duplicate the control theme.
        </Banner>
      ) : null}

      {disabledThemes.length > 0 ? (
        <Banner tone="warning" title="Themes with app embed disabled detected">
          <BlockStack gap="200">
            <Text as="p" variant="bodySm">
              The following themes do not have the ConvertLab app embed enabled.
            </Text>
            <Text as="p" variant="bodySm">
              Click the buttons below and click save on the next page in the top right corner to enable them.
            </Text>
            <BlockStack gap="150">
              {disabledThemes.map((t) => (
                <InlineStack
                  key={t.themeId}
                  gap="200"
                  blockAlign="center"
                  wrap={false}
                >
                  <div style={{ fontSize: 13 }}>• {t.themeName}</div>
                  <Button
                    size="slim"
                    icon={ExternalIcon}
                    onClick={() => window.open(embedEditorLink(t.themeId), "_blank")}
                  >
                    Enable app embed
                  </Button>
                </InlineStack>
              ))}
            </BlockStack>
            <div>
              <Button
                size="slim"
                icon={RefreshIcon}
                onClick={recheck}
                loading={checking}
              >
                Re-check embed status
              </Button>
            </div>
          </BlockStack>
        </Banner>
      ) : null}

      {unknownThemes.length > 0 ? (
        <Banner tone="info">
          Couldn&apos;t verify embed status on {unknownThemes.length}{" "}
          theme{unknownThemes.length === 1 ? "" : "s"}. Re-check after enabling the ConvertLab app embed.
        </Banner>
      ) : null}

      <Banner tone="warning">
        After ending a theme test, we recommend you not delete any theme that was in the test for at least one month.
      </Banner>
    </BlockStack>
  );
}

function CustomCodeBody({
  groups,
  config,
  setConfigForGroup,
}: {
  groups: Group[];
  config: { byGroup: Record<string, any> };
  setConfigForGroup: (groupKey: string, value: any) => void;
}) {
  const [activeGroupKey, setActiveGroupKey] = useState<string>(
    groups[0]?.key ?? "control",
  );
  const [activeTab, setActiveTab] = useState<"css" | "js">("css");

  const byGroup = useMemo(() => {
    const out: Record<string, { css: string; js: string }> = {};
    for (const g of groups) {
      const v = config.byGroup?.[g.key];
      out[g.key] =
        v && typeof v === "object"
          ? { css: v.css ?? "", js: v.js ?? "" }
          : { css: "", js: "" };
    }
    return out;
  }, [config.byGroup, groups]);

  return (
    <BlockStack gap="300">
      <InlineStack gap="150" blockAlign="start">
        <InfoDot />
        <Text as="p" variant="bodySm" tone="subdued">
          Your code runs after the page loads and is publicly visible, so never include secrets.
        </Text>
      </InlineStack>
      <StylesJsEditor
        groups={groups}
        byGroup={byGroup}
        setByGroup={(next) => {
          // Only the active group changes at a time.
          setConfigForGroup(activeGroupKey, next[activeGroupKey]);
        }}
        activeGroupKey={activeGroupKey}
        setActiveGroupKey={setActiveGroupKey}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
      />
    </BlockStack>
  );
}

function StylesJsEditor({
  groups,
  byGroup,
  setByGroup,
  activeGroupKey,
  setActiveGroupKey,
  activeTab,
  setActiveTab,
}: {
  groups: Group[];
  byGroup: Record<string, { css: string; js: string }>;
  setByGroup: (next: Record<string, { css: string; js: string }>) => void;
  activeGroupKey: string;
  setActiveGroupKey: (key: string) => void;
  activeTab: "css" | "js";
  setActiveTab: (tab: "css" | "js") => void;
}) {
  const current = byGroup[activeGroupKey] ?? { css: "", js: "" };
  const update = (field: "css" | "js", value: string) => {
    setByGroup({ ...byGroup, [activeGroupKey]: { ...current, [field]: value } });
  };
  return (
    <BlockStack gap="300">
      <Select
        label="Group"
        labelHidden
        options={groups.map((g) => ({ label: g.name, value: g.key }))}
        value={activeGroupKey}
        onChange={setActiveGroupKey}
      />

      <InlineStack gap="100">
        <PillButton
          selected={activeTab === "css"}
          onClick={() => setActiveTab("css")}
        >
          CSS Styles
        </PillButton>
        <PillButton
          selected={activeTab === "js"}
          onClick={() => setActiveTab("js")}
        >
          JavaScript
        </PillButton>
      </InlineStack>

      <Text as="p" variant="bodySm" tone="subdued">
        {activeTab === "css"
          ? "Define custom CSS styles. The code will be injected into the site theme."
          : "Define custom JavaScript. The code will run after the page loads for visitors in this group."}
      </Text>

      <TextField
        label={activeTab === "css" ? "CSS" : "JavaScript"}
        labelHidden
        value={activeTab === "css" ? current.css : current.js}
        onChange={(v) => update(activeTab, v)}
        multiline={12}
        autoComplete="off"
        placeholder={
          activeTab === "css"
            ? ".cta { background: red; }"
            : "console.log('variant loaded');"
        }
        monospaced
      />
    </BlockStack>
  );
}

function PillButton({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        border: "none",
        background: selected ? "var(--p-color-bg-fill-tertiary)" : "transparent",
        color: "var(--p-color-text)",
        padding: "4px 12px",
        borderRadius: 999,
        fontSize: 13,
        fontWeight: selected ? 600 : 500,
        cursor: "pointer",
      }}
    >
      {children}
    </button>
  );
}

function InfoDot() {
  return (
    <div
      aria-hidden
      style={{
        width: 14,
        height: 14,
        borderRadius: "50%",
        border: "1px solid var(--p-color-border)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: 9,
        color: "var(--p-color-text-subdued)",
        marginTop: 3,
        flexShrink: 0,
      }}
    >
      i
    </div>
  );
}

// ───────────────────── Mutually exclusive group picker ─────────────────────
// A group is a set of tests that should never run on the same visitor. Groups
// are stored by writing { exclusiveGroup: { id, name } } onto each member
// test's `targeting` JSON; they are derived server-side at loader time.

const STATUS_LABEL_FOR_MUTEX: Record<string, string> = {
  draft: "Draft",
  scheduled: "Scheduled",
  running: "Active",
  paused: "Paused",
  completed: "Completed",
  archived: "Archived",
};

function MutexGroupPicker({
  currentTestName,
  currentTestStatus,
  currentTypeFamily,
  otherExperiments,
  exclusiveGroups,
  selectedGroupId,
  selectedGroupName,
  onSelect,
  onClear,
  onCreateGroup,
  onRemoveMember,
  onDissolveGroup,
}: {
  currentTestName: string;
  currentTestStatus: string;
  currentTypeFamily: Set<string>;
  otherExperiments: Array<{
    id: string;
    name: string;
    type: string;
    status: string;
    trafficAllocation: number;
  }>;
  exclusiveGroups: Array<{ id: string; name: string; experimentIds: string[] }>;
  selectedGroupId: string | null;
  selectedGroupName: string;
  onSelect: (id: string, name: string) => void;
  onClear: () => void;
  onCreateGroup: () => void;
  onRemoveMember: (groupId: string, experimentId: string) => void;
  onDissolveGroup: (groupId: string) => void;
}) {
  const [statusTab, setStatusTab] = useState<"all" | "active" | "draft" | "archived">("all");
  const [addTestsOpen, setAddTestsOpen] = useState(false);
  // When the × on a row would drop the group below 2 tests, we open a
  // confirmation modal instead of removing immediately.
  const [dissolveConfirm, setDissolveConfirm] = useState<{
    groupId: string;
    groupName: string;
  } | null>(null);

  // Members of the currently-selected group, filtered to the current test's
  // type family (if any types are set).
  const selectedGroup = exclusiveGroups.find((g) => g.id === selectedGroupId);
  const typeFilter = currentTypeFamily.size > 0 ? currentTypeFamily : null;
  const membersInGroup = selectedGroup
    ? otherExperiments.filter(
        (e) =>
          selectedGroup.experimentIds.includes(e.id) &&
          (!typeFilter || typeFilter.has(e.type)),
      )
    : [];
  const filteredByStatus = membersInGroup.filter((e) => {
    if (statusTab === "all") return true;
    if (statusTab === "active") return e.status === "running";
    if (statusTab === "draft") return e.status === "draft";
    if (statusTab === "archived") return e.status === "archived";
    return true;
  });
  const totalTestsInGroup = membersInGroup.length + 1; // +1 for current test
  const countByStatus = {
    all: totalTestsInGroup,
    active: membersInGroup.filter((e) => e.status === "running").length,
    draft:
      membersInGroup.filter((e) => e.status === "draft").length +
      (currentTestStatus === "Setup" ? 1 : 0),
    archived: membersInGroup.filter((e) => e.status === "archived").length,
  };

  // Per-test traffic split: only the current (Setup) test and any Active
  // members receive traffic; drafts/paused/archived sit at 0% until activated.
  // The same slot list drives the allocation bar below so the row and the bar
  // never disagree.
  const splitSlots: Array<{ key: string; isAllocated: boolean }> = [
    { key: "__current__", isAllocated: true }, // current test is implicitly active
    ...membersInGroup.map((e) => ({
      key: e.id,
      isAllocated: e.status === "running",
    })),
  ];
  const allocatedSlotCount = splitSlots.filter((s) => s.isAllocated).length;
  const perAllocatedShare = allocatedSlotCount > 0 ? Math.round(100 / allocatedSlotCount) : 0;
  const splitByKey = new Map<string, number>();
  let allocated = 0;
  splitSlots.forEach((s) => {
    const v = s.isAllocated ? perAllocatedShare : 0;
    splitByKey.set(s.key, v);
    allocated += v;
  });
  // Round-off correction so totals come to exactly 100.
  if (allocated !== 100 && allocatedSlotCount > 0) {
    const firstKey = splitSlots.find((s) => s.isAllocated)?.key;
    if (firstKey) splitByKey.set(firstKey, (splitByKey.get(firstKey) ?? 0) + (100 - allocated));
  }
  const currentSplitPct = splitByKey.get("__current__") ?? 0;

  return (
    <BlockStack gap="300">
      <div
        style={{
          padding: 12,
          borderRadius: 8,
          background: "#eaf5ff",
          color: "#1f4b7a",
          fontSize: 13,
          display: "flex",
          gap: 10,
          alignItems: "flex-start",
        }}
      >
        <InfoDot />
        <span>
          Each visitor will be assigned to only one of the selected tests, preventing
          them from overlapping with each other.
        </span>
      </div>

      <Text as="p" variant="bodyMd">
        Choose the group you want to add this test to.
      </Text>

      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        {selectedGroupId ? (
          <button
            key={selectedGroupId}
            type="button"
            onClick={onClear}
            style={{
              position: "relative",
              textAlign: "left",
              width: 180,
              minHeight: 92,
              padding: 12,
              borderRadius: 8,
              border: "2px solid var(--p-color-text)",
              background: "var(--p-color-bg-surface)",
              cursor: "pointer",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }}
          >
            <span
              style={{
                width: 18,
                height: 18,
                borderRadius: 4,
                background: "var(--p-color-text)",
                border: "none",
                color: "#fff",
                fontSize: 14,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              ✓
            </span>
            <span style={{ fontSize: 13, fontWeight: 500 }}>
              {selectedGroupName ||
                exclusiveGroups.find((g) => g.id === selectedGroupId)?.name ||
                "Exclusive Group"}
            </span>
          </button>
        ) : null}

        <button
          type="button"
          onClick={onCreateGroup}
          style={{
            width: 140,
            minHeight: 92,
            padding: 12,
            borderRadius: 8,
            border: "1.5px dashed var(--p-color-border)",
            background: "var(--p-color-bg-surface-secondary)",
            cursor: "pointer",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 4,
            color: "var(--p-color-text)",
          }}
        >
          <span style={{ fontSize: 22, lineHeight: 1 }}>+</span>
          <span style={{ fontSize: 13 }}>Create a group</span>
        </button>
      </div>

      {selectedGroupId ? (
        <BlockStack gap="300">
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <Button variant="primary" onClick={() => setAddTestsOpen(true)}>
              + Add tests
            </Button>
          </div>

          <div
            style={{
              border: "1px solid var(--p-color-border)",
              borderRadius: 10,
              padding: 12,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                marginBottom: 10,
              }}
            >
              <div style={{ display: "flex", gap: 8 }}>
                <MutexStatusTab
                  label={`All (${countByStatus.all})`}
                  active={statusTab === "all"}
                  onClick={() => setStatusTab("all")}
                />
                <MutexStatusTab
                  label={`Active (${countByStatus.active})`}
                  active={statusTab === "active"}
                  onClick={() => setStatusTab("active")}
                />
                <MutexStatusTab
                  label={`Draft (${countByStatus.draft})`}
                  active={statusTab === "draft"}
                  onClick={() => setStatusTab("draft")}
                />
                <MutexStatusTab
                  label={`Archived (${countByStatus.archived})`}
                  active={statusTab === "archived"}
                  onClick={() => setStatusTab("archived")}
                />
              </div>
              <div style={{ display: "flex", gap: 4, color: "var(--p-color-text-subdued)" }}>
                <TableIconButton label="Search">🔍</TableIconButton>
                <TableIconButton label="Filter">⚲</TableIconButton>
                <TableIconButton label="Sort">⇅</TableIconButton>
              </div>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 120px 100px 30px",
                gap: 8,
                padding: "8px 10px",
                borderBottom: "1px solid var(--p-color-border)",
                fontSize: 12,
                color: "var(--p-color-text-subdued)",
                fontWeight: 500,
              }}
            >
              <div>Test Name</div>
              <div>Split Traffic</div>
              <div>Status</div>
              <div />
            </div>

            {/* Row for the current (unsaved) test */}
            {(statusTab === "all" || statusTab === "draft") && (
              <MutexTestRow
                name={currentTestName}
                statusLabel={currentTestStatus}
                splitPct={currentSplitPct}
                isCurrent
              />
            )}

            {filteredByStatus.map((e) => (
              <MutexTestRow
                key={e.id}
                name={e.name}
                statusLabel={STATUS_LABEL_FOR_MUTEX[e.status] ?? e.status}
                splitPct={splitByKey.get(e.id) ?? 0}
                onRemove={() => {
                  if (!selectedGroup) return;
                  // After removing this member: group would have
                  // (membersInGroup.length - 1) other tests + 1 for current.
                  const willHave = membersInGroup.length - 1 + 1;
                  if (willHave < 2) {
                    setDissolveConfirm({
                      groupId: selectedGroup.id,
                      groupName: selectedGroup.name,
                    });
                  } else {
                    onRemoveMember(selectedGroup.id, e.id);
                  }
                }}
              />
            ))}

            {filteredByStatus.length === 0 &&
            !(statusTab === "all" || statusTab === "draft") ? (
              <div
                style={{
                  padding: 20,
                  textAlign: "center",
                  color: "var(--p-color-text-subdued)",
                  fontSize: 13,
                }}
              >
                No tests in this group match the filter.
              </div>
            ) : null}
          </div>

          <div>
            <Text as="p" variant="bodyMd" fontWeight="medium">
              Traffic allocation
            </Text>
            {(() => {
              // Build the per-test allocation list. Each test in the group
              // (current + members) gets a slot; a slot is "allocated" only
              // when the test is either the current (Setup) test or a running
              // test — drafts/paused/archived sit at 0% until activated.
              const slots: Array<{ name: string; status: string; isCurrent: boolean }> = [];
              slots.push({ name: currentTestName, status: currentTestStatus, isCurrent: true });
              for (const e of membersInGroup) {
                slots.push({
                  name: e.name,
                  status: STATUS_LABEL_FOR_MUTEX[e.status] ?? e.status,
                  isCurrent: false,
                });
              }
              const isAllocated = (s: { status: string; isCurrent: boolean }) =>
                s.isCurrent || s.status === "Active";
              const allocatedCount = slots.filter(isAllocated).length;
              const share =
                allocatedCount > 0 ? Math.round(100 / allocatedCount) : 0;
              const shares = slots.map((s) => (isAllocated(s) ? share : 0));
              const total = shares.reduce((a, b) => a + b, 0);
              if (total !== 100 && allocatedCount > 0) {
                const firstIdx = shares.findIndex((v) => v > 0);
                if (firstIdx !== -1) shares[firstIdx] += 100 - total;
              }
              // Cumulative percent after each slot — drives where the handle
              // sits on the bar (the end of the last allocated segment).
              let fillPct = 0;
              for (const s of shares) fillPct += s;
              fillPct = Math.max(0, Math.min(100, fillPct));
              const handleLeft = fillPct;
              return (
                <div style={{ marginTop: 14, padding: "4px 8px 0" }}>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: 8,
                      marginBottom: 14,
                    }}
                  >
                    {slots.map((s, i) => (
                      <div
                        key={`${s.name}-${i}`}
                        style={{
                          flex: 1,
                          textAlign:
                            i === 0
                              ? "left"
                              : i === slots.length - 1
                              ? "right"
                              : "center",
                          fontSize: 12,
                          lineHeight: 1.4,
                        }}
                      >
                        <div style={{ fontWeight: 500 }}>{s.name}</div>
                        <div style={{ color: "var(--p-color-text-subdued)" }}>
                          ({shares[i]}%)
                        </div>
                      </div>
                    ))}
                  </div>
                  <div style={{ position: "relative", height: 20, padding: "8px 0" }}>
                    <div
                      style={{
                        position: "absolute",
                        top: "50%",
                        left: 0,
                        right: 0,
                        height: 3,
                        transform: "translateY(-50%)",
                        background: "#e5e7eb",
                        borderRadius: 2,
                      }}
                    />
                    <div
                      style={{
                        position: "absolute",
                        top: "50%",
                        left: 0,
                        width: `${fillPct}%`,
                        height: 3,
                        transform: "translateY(-50%)",
                        background: "#1f2937",
                        borderRadius: 2,
                      }}
                    />
                    <div
                      style={{
                        position: "absolute",
                        top: "50%",
                        left: `calc(${handleLeft}% - 8px)`,
                        width: 16,
                        height: 16,
                        transform: "translateY(-50%)",
                        background: "#fff",
                        border: "2px solid #1f2937",
                        borderRadius: "50%",
                        boxShadow: "0 1px 3px rgba(0,0,0,0.15)",
                      }}
                    />
                  </div>
                </div>
              );
            })()}
            {membersInGroup.some((e) => e.status === "draft" || e.status === "paused") ||
            currentTestStatus !== "Active" ? (
              <div
                style={{
                  marginTop: 16,
                  padding: 12,
                  borderRadius: 8,
                  background: "#fef6e7",
                  color: "#6b4a00",
                  fontSize: 12,
                  display: "flex",
                  gap: 10,
                  alignItems: "flex-start",
                }}
              >
                <span
                  aria-hidden
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    width: 16,
                    height: 16,
                    borderRadius: "50%",
                    background: "#f5b000",
                    color: "#fff",
                    fontSize: 11,
                    fontWeight: 700,
                    flexShrink: 0,
                    marginTop: 1,
                  }}
                >
                  !
                </span>
                <span>
                  For paused or draft tests, traffic allocation will only begin once
                  the test is active. Until then, all traffic will be allocated among
                  the remaining active tests in this exclusive group.
                </span>
              </div>
            ) : null}
          </div>

          <div>
            <Text as="p" variant="bodySm" tone="subdued">
              Selected group: <strong>{selectedGroupName}</strong>
            </Text>
          </div>
        </BlockStack>
      ) : null}

      {selectedGroupId && addTestsOpen ? (
        <AddTestsModal
          open={addTestsOpen}
          onClose={() => setAddTestsOpen(false)}
          groupId={selectedGroupId}
          groupName={selectedGroupName}
          currentTestName={currentTestName}
          currentTypeFamily={currentTypeFamily}
          otherExperiments={otherExperiments}
          groupMemberIds={selectedGroup?.experimentIds ?? []}
        />
      ) : null}

      {dissolveConfirm ? (
        <Modal
          open
          onClose={() => setDissolveConfirm(null)}
          title="Dissolve exclusive group?"
          primaryAction={{
            content: "Confirm",
            destructive: true,
            onAction: () => {
              onDissolveGroup(dissolveConfirm.groupId);
              setDissolveConfirm(null);
            },
          }}
          secondaryActions={[
            { content: "Cancel", onAction: () => setDissolveConfirm(null) },
          ]}
        >
          <Modal.Section>
            <Text as="p" variant="bodyMd">
              <strong>{dissolveConfirm.groupName}</strong> will have fewer than two
              tests and will be deleted. Its remaining tests will be ungrouped.
              These tests may reach the same visitors. These edits are staged until
              you save the test.
            </Text>
          </Modal.Section>
        </Modal>
      ) : null}
    </BlockStack>
  );
}

function MutexStatusTab({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        padding: "6px 12px",
        borderRadius: 999,
        border: "none",
        background: active ? "var(--p-color-bg-surface-secondary)" : "transparent",
        color: "var(--p-color-text)",
        fontSize: 12,
        fontWeight: 500,
        cursor: "pointer",
      }}
    >
      {label}
    </button>
  );
}

function MutexTestRow({
  name,
  statusLabel,
  splitPct,
  isCurrent,
  onRemove,
}: {
  name: string;
  statusLabel: string;
  splitPct: number;
  isCurrent?: boolean;
  onRemove?: () => void;
}) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "1fr 120px 100px 30px",
        gap: 8,
        alignItems: "center",
        padding: "10px",
        borderBottom: "1px solid var(--p-color-border)",
        fontSize: 13,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontWeight: 500 }}>{name}</span>
        {isCurrent ? (
          <span
            style={{
              fontSize: 11,
              padding: "2px 8px",
              borderRadius: 999,
              background: "var(--p-color-bg-surface-secondary)",
              color: "var(--p-color-text-subdued)",
            }}
          >
            Current test
          </span>
        ) : null}
      </div>
      <div>{splitPct}%</div>
      <div>
        <StatusPill label={statusLabel} />
      </div>
      <div style={{ color: "var(--p-color-text-subdued)", textAlign: "right" }}>
        {isCurrent || !onRemove ? null : (
          <button
            type="button"
            onClick={onRemove}
            aria-label={`Remove ${name} from group`}
            style={{
              background: "transparent",
              border: "none",
              cursor: "pointer",
              padding: "4px 8px",
              fontSize: 16,
              lineHeight: 1,
              color: "var(--p-color-text-subdued)",
              borderRadius: 4,
            }}
          >
            ×
          </button>
        )}
      </div>
    </div>
  );
}

function StatusPill({ label }: { label: string }) {
  const l = label.toLowerCase();
  let bg = "var(--p-color-bg-surface-secondary)";
  let color = "var(--p-color-text)";
  if (l === "draft") {
    bg = "#fff1b8";
    color = "#8a5a00";
  } else if (l === "active" || l === "running") {
    bg = "#cdf5d6";
    color = "#115c2b";
  } else if (l === "paused") {
    bg = "#ffe1b3";
    color = "#8a4b00";
  } else if (l === "archived") {
    bg = "#e4e5e7";
    color = "#6d7175";
  }
  return (
    <span
      style={{
        fontSize: 12,
        padding: "2px 10px",
        borderRadius: 999,
        background: bg,
        color,
        fontWeight: 500,
      }}
    >
      {label}
    </span>
  );
}

function TableIconButton({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      style={{
        width: 28,
        height: 28,
        borderRadius: 6,
        border: "1px solid var(--p-color-border)",
        background: "var(--p-color-bg-surface)",
        cursor: "pointer",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: 13,
        color: "var(--p-color-text-subdued)",
      }}
    >
      {children}
    </button>
  );
}

function AddTestsModal({
  open,
  onClose,
  groupId,
  groupName,
  currentTestName,
  currentTypeFamily,
  otherExperiments,
  groupMemberIds,
}: {
  open: boolean;
  onClose: () => void;
  groupId: string;
  groupName: string;
  currentTestName: string;
  currentTypeFamily: Set<string>;
  otherExperiments: Array<{
    id: string;
    name: string;
    type: string;
    status: string;
    trafficAllocation: number;
  }>;
  groupMemberIds: string[];
}) {
  const fetcher = useFetcher<{ ok?: boolean; error?: string }>();
  const [tab, setTab] = useState<"all" | "active" | "draft">("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // Candidates for this modal: same type family (if the current test picked
  // one), AND not already a member of this group.
  const typeFilter = currentTypeFamily.size > 0 ? currentTypeFamily : null;
  const candidates = otherExperiments.filter(
    (e) => !groupMemberIds.includes(e.id) && (!typeFilter || typeFilter.has(e.type)),
  );

  const byTab = (status: string) => {
    if (tab === "all") return true;
    if (tab === "active") return status === "running";
    if (tab === "draft") return status === "draft";
    return true;
  };
  const visible = candidates.filter((c) => byTab(c.status));
  const counts = {
    all: candidates.length + 1, // +1 for the current test row shown as locked
    active: candidates.filter((c) => c.status === "running").length,
    draft:
      candidates.filter((c) => c.status === "draft").length +
      1, // +1 because the current (unsaved) test is a draft/setup
  };

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const submitting = fetcher.state !== "idle";

  // On successful submit, close the modal. The parent page revalidates its
  // loader so the group's member list reflects the new attachments.
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.ok) {
      setSelected(new Set());
      onClose();
    }
  }, [fetcher.state, fetcher.data, onClose]);

  function submitAdd() {
    if (selected.size === 0) return;
    const fd = new FormData();
    fd.set("groupId", groupId);
    fd.set("groupName", groupName);
    fd.set("experimentIds", JSON.stringify(Array.from(selected)));
    fetcher.submit(fd, {
      method: "post",
      action: "/app/experiments/attach-group",
    });
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add tests"
      size="large"
      primaryAction={{
        content: "Add",
        onAction: submitAdd,
        disabled: selected.size === 0 || submitting,
        loading: submitting,
      }}
      secondaryActions={[{ content: "Cancel", onAction: onClose }]}
    >
      <Modal.Section>
        <BlockStack gap="300">
          <Text as="p" variant="bodyMd">
            Select the tests you want to add to &ldquo;{groupName}&rdquo;
          </Text>
          <div style={{ display: "flex", gap: 8, borderBottom: "1px solid var(--p-color-border)", paddingBottom: 8 }}>
            <AddTestsTab label={`All (${counts.all})`} active={tab === "all"} onClick={() => setTab("all")} />
            <AddTestsTab label={`Active (${counts.active})`} active={tab === "active"} onClick={() => setTab("active")} />
            <AddTestsTab label={`Draft (${counts.draft})`} active={tab === "draft"} onClick={() => setTab("draft")} />
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "28px 1fr 100px",
              gap: 8,
              padding: "6px 10px",
              fontSize: 12,
              color: "var(--p-color-text-subdued)",
              fontWeight: 500,
            }}
          >
            <div />
            <div>Test Name</div>
            <div>Status</div>
          </div>

          {/* Current (unsaved) test — always shown as already in group */}
          {(tab === "all" || tab === "draft") && (
            <AddTestsRow
              name={currentTestName}
              statusLabel="Setup"
              checked={false}
              disabled
              isCurrent
              onToggle={() => {}}
            />
          )}

          {visible.map((e) => (
            <AddTestsRow
              key={e.id}
              name={e.name}
              statusLabel={STATUS_LABEL_FOR_MUTEX[e.status] ?? e.status}
              checked={selected.has(e.id)}
              onToggle={() => toggle(e.id)}
            />
          ))}

          {visible.length === 0 && !(tab === "all" || tab === "draft") ? (
            <div
              style={{
                padding: 20,
                textAlign: "center",
                color: "var(--p-color-text-subdued)",
                fontSize: 13,
              }}
            >
              No tests of matching type available.
            </div>
          ) : null}

          {fetcher.data?.error ? (
            <Banner tone="critical">{fetcher.data.error}</Banner>
          ) : null}
        </BlockStack>
      </Modal.Section>
    </Modal>
  );
}

function AddTestsTab({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        padding: "6px 12px",
        borderRadius: 999,
        border: "none",
        background: active ? "var(--p-color-bg-surface-secondary)" : "transparent",
        color: "var(--p-color-text)",
        fontSize: 12,
        fontWeight: 500,
        cursor: "pointer",
      }}
    >
      {label}
    </button>
  );
}

function AddTestsRow({
  name,
  statusLabel,
  checked,
  disabled,
  isCurrent,
  onToggle,
}: {
  name: string;
  statusLabel: string;
  checked: boolean;
  disabled?: boolean;
  isCurrent?: boolean;
  onToggle: () => void;
}) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "28px 1fr 100px",
        gap: 8,
        alignItems: "center",
        padding: "10px",
        borderBottom: "1px solid var(--p-color-border)",
        fontSize: 13,
        background: disabled ? "var(--p-color-bg-surface-secondary)" : undefined,
        cursor: disabled ? "not-allowed" : "pointer",
      }}
      onClick={() => {
        if (!disabled) onToggle();
      }}
    >
      <input
        type="checkbox"
        checked={disabled ? true : checked}
        disabled={disabled}
        onChange={() => {
          if (!disabled) onToggle();
        }}
        onClick={(e) => e.stopPropagation()}
      />
      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontWeight: 500 }}>{name}</span>
          {isCurrent ? (
            <span
              style={{
                fontSize: 11,
                padding: "2px 8px",
                borderRadius: 999,
                background: "var(--p-color-bg-surface)",
                border: "1px solid var(--p-color-border)",
                color: "var(--p-color-text-subdued)",
              }}
            >
              Current test
            </span>
          ) : null}
        </div>
        {isCurrent ? (
          <span style={{ fontSize: 11, color: "var(--p-color-text-subdued)" }}>
            Already in this group
          </span>
        ) : null}
      </div>
      <div>
        <span
          style={{
            fontSize: 12,
            padding: "2px 10px",
            borderRadius: 999,
            background:
              statusLabel === "Draft"
                ? "#fef6e7"
                : "var(--p-color-bg-surface-secondary)",
            color:
              statusLabel === "Draft" ? "#6b4a00" : "var(--p-color-text)",
          }}
        >
          {statusLabel}
        </span>
      </div>
    </div>
  );
}
