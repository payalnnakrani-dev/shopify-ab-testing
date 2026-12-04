// Statistical analysis engine for ConvertLab.
//
// Two kinds of metrics:
//   1. Binary (conversion rate, add-to-cart rate): Beta-Binomial Bayesian model
//      + frequentist two-proportion z-test as a cross-check.
//   2. Continuous (revenue per visitor, AOV, profit per visitor): Welch's t-test
//      on per-visitor sums; also reports a bootstrap-free normal-approx
//      confidence interval for the lift.
//
// Everything is self-contained — no SciPy equivalent needed at runtime.

export interface BinarySample {
  visitors: number;
  conversions: number;
}

export interface ContinuousSample {
  visitors: number;
  sumX: number;    // sum of per-visitor metric (e.g. revenue)
  sumX2: number;   // sum of squared values — lets us compute variance
}

export interface VariantBinaryResult {
  variantKey: string;
  visitors: number;
  conversions: number;
  rate: number;              // conversions / visitors
  rateCi95: [number, number];
  liftVsControl: number | null;       // relative, e.g. 0.123 = +12.3%
  liftCi95: [number, number] | null;  // relative-lift CI
  pValue: number | null;              // two-sided, vs control
  probabilityBest: number;            // Bayesian P(this variant is the best)
}

export interface VariantContinuousResult {
  variantKey: string;
  visitors: number;
  mean: number;
  stddev: number;
  meanCi95: [number, number];
  liftVsControl: number | null;
  liftCi95: [number, number] | null;
  pValue: number | null;
}

// --- Numerical helpers --------------------------------------------------------

// Standard-normal CDF via Abramowitz-Stegun approximation (error < 7.5e-8).
export function normalCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) *
      t +
      0.254829592) *
      t *
      Math.exp(-x * x);
  return 0.5 * (1 + sign * y);
}

// Inverse standard-normal (Beasley-Springer-Moro).
export function normalInv(p: number): number {
  if (p <= 0 || p >= 1) {
    if (p === 0) return -Infinity;
    if (p === 1) return Infinity;
    throw new Error("normalInv: p must be in (0,1)");
  }
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
    3.754408661907416,
  ];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let q: number, r: number;
  if (p < pLow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p <= pHigh) {
    q = p - 0.5;
    r = q * q;
    return (
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
    );
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return (
    -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  );
}

// --- Binary metric: Beta-Binomial Bayesian model -----------------------------

// Draw from Beta(a,b) using two Gamma draws; uses Marsaglia-Tsang.
function sampleGamma(shape: number, rng: () => number): number {
  if (shape < 1) {
    const r = sampleGamma(1 + shape, rng);
    return r * Math.pow(rng(), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  while (true) {
    let x: number, v: number;
    do {
      const u1 = rng();
      const u2 = rng();
      x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

function sampleBeta(a: number, b: number, rng: () => number): number {
  const x = sampleGamma(a, rng);
  const y = sampleGamma(b, rng);
  return x / (x + y);
}

// Mulberry32 — small, fast, deterministic PRNG for reproducible P(best).
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface BinaryAnalysisOptions {
  controlKey: string;
  // Jeffreys prior Beta(0.5, 0.5) by default — weak, symmetric.
  priorAlpha?: number;
  priorBeta?: number;
  monteCarloDraws?: number;
  seed?: number;
}

export function analyzeBinary(
  samples: Record<string, BinarySample>,
  opts: BinaryAnalysisOptions,
): VariantBinaryResult[] {
  const {
    controlKey,
    priorAlpha = 0.5,
    priorBeta = 0.5,
    monteCarloDraws = 20000,
    seed = 42,
  } = opts;

  const keys = Object.keys(samples);
  const control = samples[controlKey];
  if (!control) throw new Error(`control variant "${controlKey}" missing`);

  const rng = makeRng(seed);
  // Monte-Carlo P(best): draw from each variant's posterior, count wins.
  const wins: Record<string, number> = Object.fromEntries(
    keys.map((k) => [k, 0]),
  );
  for (let i = 0; i < monteCarloDraws; i++) {
    let bestKey = keys[0];
    let bestVal = -Infinity;
    for (const k of keys) {
      const s = samples[k];
      const draw = sampleBeta(
        priorAlpha + s.conversions,
        priorBeta + s.visitors - s.conversions,
        rng,
      );
      if (draw > bestVal) {
        bestVal = draw;
        bestKey = k;
      }
    }
    wins[bestKey]++;
  }

  const results: VariantBinaryResult[] = [];
  for (const k of keys) {
    const s = samples[k];
    const rate = s.visitors > 0 ? s.conversions / s.visitors : 0;
    const rateCi = wilsonInterval(s.conversions, s.visitors);
    let liftVsControl: number | null = null;
    let liftCi: [number, number] | null = null;
    let pValue: number | null = null;
    if (k !== controlKey) {
      const cRate = control.visitors > 0 ? control.conversions / control.visitors : 0;
      if (cRate > 0 && s.visitors > 0 && control.visitors > 0) {
        liftVsControl = (rate - cRate) / cRate;
        // Delta-method CI on relative lift.
        const varP1 = (rate * (1 - rate)) / s.visitors;
        const varP0 = (cRate * (1 - cRate)) / control.visitors;
        // Var(ln(p1/p0)) ≈ (1-p1)/(n1 p1) + (1-p0)/(n0 p0)
        if (s.conversions > 0 && control.conversions > 0) {
          const varLog =
            (1 - rate) / (s.visitors * rate) +
            (1 - cRate) / (control.visitors * cRate);
          const se = Math.sqrt(varLog);
          const z = normalInv(0.975);
          const ratio = rate / cRate;
          liftCi = [ratio * Math.exp(-z * se) - 1, ratio * Math.exp(z * se) - 1];
        }
        // Two-proportion z-test (pooled).
        const pPool =
          (s.conversions + control.conversions) /
          (s.visitors + control.visitors);
        const seDiff = Math.sqrt(
          pPool * (1 - pPool) * (1 / s.visitors + 1 / control.visitors),
        );
        if (seDiff > 0) {
          const z = (rate - cRate) / seDiff;
          pValue = 2 * (1 - normalCdf(Math.abs(z)));
        }
        void varP1;
        void varP0;
      }
    }
    results.push({
      variantKey: k,
      visitors: s.visitors,
      conversions: s.conversions,
      rate,
      rateCi95: rateCi,
      liftVsControl,
      liftCi95: liftCi,
      pValue,
      probabilityBest: wins[k] / monteCarloDraws,
    });
  }
  return results;
}

// Wilson score interval for a binomial proportion.
export function wilsonInterval(
  successes: number,
  trials: number,
  z = 1.96,
): [number, number] {
  if (trials === 0) return [0, 0];
  const p = successes / trials;
  const denom = 1 + (z * z) / trials;
  const centre = p + (z * z) / (2 * trials);
  const margin =
    z * Math.sqrt((p * (1 - p)) / trials + (z * z) / (4 * trials * trials));
  return [Math.max(0, (centre - margin) / denom), Math.min(1, (centre + margin) / denom)];
}

// --- Continuous metric: Welch's t-test on per-visitor sums -------------------

export interface ContinuousAnalysisOptions {
  controlKey: string;
}

export function analyzeContinuous(
  samples: Record<string, ContinuousSample>,
  opts: ContinuousAnalysisOptions,
): VariantContinuousResult[] {
  const { controlKey } = opts;
  const control = samples[controlKey];
  if (!control) throw new Error(`control variant "${controlKey}" missing`);

  const toStats = (s: ContinuousSample) => {
    const n = s.visitors;
    const mean = n > 0 ? s.sumX / n : 0;
    // Sample variance: (sumX2 - n*mean^2) / (n-1)
    const variance = n > 1 ? Math.max(0, (s.sumX2 - n * mean * mean) / (n - 1)) : 0;
    return { n, mean, variance, stddev: Math.sqrt(variance) };
  };

  const c = toStats(control);
  const z = normalInv(0.975);

  return Object.keys(samples).map((k) => {
    const s = toStats(samples[k]);
    const meanCi95: [number, number] =
      s.n > 1 && s.variance > 0
        ? [
            s.mean - z * Math.sqrt(s.variance / s.n),
            s.mean + z * Math.sqrt(s.variance / s.n),
          ]
        : [s.mean, s.mean];
    if (k === controlKey) {
      return {
        variantKey: k,
        visitors: s.n,
        mean: s.mean,
        stddev: s.stddev,
        meanCi95,
        liftVsControl: null,
        liftCi95: null,
        pValue: null,
      };
    }
    let liftVsControl: number | null = null;
    let liftCi: [number, number] | null = null;
    let pValue: number | null = null;
    if (c.mean !== 0 && c.n > 1 && s.n > 1) {
      liftVsControl = (s.mean - c.mean) / c.mean;
      const seDiff = Math.sqrt(s.variance / s.n + c.variance / c.n);
      if (seDiff > 0) {
        const tStat = (s.mean - c.mean) / seDiff;
        // Normal approx is fine for large n; this is Welch's degrees of freedom
        // simplification acceptable for the sample sizes experiments see.
        pValue = 2 * (1 - normalCdf(Math.abs(tStat)));
        // Fieller-style relative-lift CI (approx): CI on diff / c.mean.
        liftCi = [
          (s.mean - c.mean - z * seDiff) / c.mean,
          (s.mean - c.mean + z * seDiff) / c.mean,
        ];
      }
    }
    return {
      variantKey: k,
      visitors: s.n,
      mean: s.mean,
      stddev: s.stddev,
      meanCi95,
      liftVsControl,
      liftCi95: liftCi,
      pValue,
    };
  });
}

// --- Sample-size planning ----------------------------------------------------

// Required visitors per variant for a binary metric, two-sided, given baseline,
// minimum detectable effect (relative, e.g. 0.05 = +5%), alpha, power.
export function requiredSampleSize(
  baselineRate: number,
  mde: number,
  alpha = 0.05,
  power = 0.8,
): number {
  if (baselineRate <= 0 || baselineRate >= 1) return Infinity;
  const p1 = baselineRate;
  const p2 = baselineRate * (1 + mde);
  if (p2 <= 0 || p2 >= 1) return Infinity;
  const zAlpha = normalInv(1 - alpha / 2);
  const zBeta = normalInv(power);
  const pBar = (p1 + p2) / 2;
  const n =
    Math.pow(
      zAlpha * Math.sqrt(2 * pBar * (1 - pBar)) +
        zBeta * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2)),
      2,
    ) / Math.pow(p2 - p1, 2);
  return Math.ceil(n);
}
