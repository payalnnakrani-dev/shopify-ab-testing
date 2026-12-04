// Deterministic traffic allocation.
//
// Two goals:
//   1. The same visitor always gets the same variant on a given experiment,
//      even before we've written to Prisma — the DB row is the source of truth
//      but we compute the assignment first so the storefront can render with
//      zero RTT variance.
//   2. Rolling out an experiment at < 100% traffic should not shift who sees
//      which variant for already-enrolled visitors.

/** FNV-1a 32-bit hash. Compact, no deps, good enough for allocation. */
export function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Hash (visitorId, experimentId, salt) to a float in [0, 1).
 * Salt lets us "roll the dice twice" independently for traffic eligibility
 * vs. variant selection, so changing split weights doesn't correlate with
 * eligibility reshuffles.
 */
export function hashBucket(visitorId: string, experimentId: string, salt: string): number {
  return fnv1a(`${visitorId}|${experimentId}|${salt}`) / 0x1_0000_0000;
}

export interface VariantForAllocation {
  id: string;
  key: string;
  weight: number;
}

/** Pick a variant deterministically based on normalized weights. */
export function pickVariant(
  visitorId: string,
  experimentId: string,
  variants: VariantForAllocation[],
): VariantForAllocation {
  if (variants.length === 0) throw new Error("no variants");
  const totalWeight = variants.reduce((a, v) => a + Math.max(0, v.weight), 0);
  if (totalWeight <= 0) return variants[0];
  const r = hashBucket(visitorId, experimentId, "variant") * totalWeight;
  let running = 0;
  for (const v of variants) {
    running += Math.max(0, v.weight);
    if (r < running) return v;
  }
  return variants[variants.length - 1];
}

/** Is this visitor in the trafficAllocation % of eligible visitors? */
export function isEligibleByTraffic(
  visitorId: string,
  experimentId: string,
  trafficAllocationPercent: number,
): boolean {
  if (trafficAllocationPercent >= 100) return true;
  if (trafficAllocationPercent <= 0) return false;
  return hashBucket(visitorId, experimentId, "traffic") * 100 < trafficAllocationPercent;
}

// --- Targeting ---------------------------------------------------------------

export interface TargetingConfig {
  countries?: string[];       // allowlist (ISO country codes)
  devices?: string[];         // "desktop" | "mobile" | "tablet"
  sources?: string[];         // utm_source allowlist
  urlPatterns?: string[];     // substring/regex patterns on landing URL
  newVisitorOnly?: boolean;
  returningVisitorOnly?: boolean;
  excludedCustomerTags?: string[];
}

export interface VisitorContext {
  country?: string;
  device?: "desktop" | "mobile" | "tablet";
  utmSource?: string;
  landingUrl?: string;
  isNewVisitor?: boolean;
  customerTags?: string[];
}

export function matchesTargeting(
  cfg: TargetingConfig | null | undefined,
  ctx: VisitorContext,
): boolean {
  if (!cfg) return true;
  if (cfg.countries?.length && (!ctx.country || !cfg.countries.includes(ctx.country))) {
    return false;
  }
  if (cfg.devices?.length && (!ctx.device || !cfg.devices.includes(ctx.device))) {
    return false;
  }
  if (cfg.sources?.length && (!ctx.utmSource || !cfg.sources.includes(ctx.utmSource))) {
    return false;
  }
  if (cfg.urlPatterns?.length) {
    const url = ctx.landingUrl ?? "";
    const matched = cfg.urlPatterns.some((p) => {
      try {
        return new RegExp(p).test(url);
      } catch {
        return url.includes(p);
      }
    });
    if (!matched) return false;
  }
  if (cfg.newVisitorOnly && ctx.isNewVisitor === false) return false;
  if (cfg.returningVisitorOnly && ctx.isNewVisitor === true) return false;
  if (cfg.excludedCustomerTags?.length && ctx.customerTags) {
    const overlap = ctx.customerTags.some((t) => cfg.excludedCustomerTags!.includes(t));
    if (overlap) return false;
  }
  return true;
}
