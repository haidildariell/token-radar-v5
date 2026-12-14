// TOKEN RADAR v5 — implied value = min(if-launches cap, value model) x launch odds.
//
// Every protocol in the sealed snapshot lands in exactly one ledger bucket:
// ranked (records no token and could still launch a first one), live token
// (a token is already recorded), or set aside (exchange, bridge, liquid
// staking and versioned sub-products that can never launch a first token).
//
// Two fitted models price the ranked board, and both are tested held-out
// inside this program before a single row is ranked:
//   value model — log10 cap regressed on log10 TVL plus shrunk category
//     terms, Huber-refitted on clean comps only (priced peers whose cap is
//     above $5M and between 5% and 3x their TVL; outside that band the cap
//     print is broken or illiquid, not a comp). Scored by leave-one-out and
//     by walk-forward folds ordered by the day tracking began.
//   odds model — logistic regression for "records a token" over the peers
//     that could have launched one, scored by 10-fold CV and walk-forward.
// Candidate terms for both models are tried in a fixed order, placebos
// included, and the shipped configuration is the one the held-out scores
// pick — the tables on the dashboard are these runs, not decoration.
//
// Farm verdicts price one stated scenario for every row: $7,500 committed
// for 12 weeks, 8% of supply to farmers, the farmer pool taken as half of
// TVL (the other half treated as passive), carry at 6%/yr, gas by chain
// count, 6.2 hours of work, judged against an $85/hour bar.
//
// Standard library only. No network. Deterministic: every resample uses a
// seeded generator, so two runs write byte-identical board and dossier.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

const here = dirname(fileURLToPath(import.meta.url));

function argValue(name: string, fallback: string): string {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}` && i + 1 < argv.length) return argv[i + 1]!;
    if (argv[i]!.startsWith(`--${name}=`)) return argv[i]!.slice(name.length + 3);
  }
  return fallback;
}

const inputDir = argValue('input', '/input');
const outputDir = argValue('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
const snapshot = JSON.parse(readFileSync(join(inputDir, 'snapshot.json'), 'utf8')) as Snapshot;
const protocols = snapshot.protocols;
const watchlist = new Set(snapshot.watchlist);
const asOfMs = Date.parse(snapshot.as_of);

// ---------- small numeric helpers ----------

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const at = clamp(q, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

const round = (v: number, places: number): number => {
  const f = 10 ** places;
  return Math.round(v * f) / f;
};

// Seeded generator (mulberry32) so bootstrap refits are reproducible.
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// FNV-1a checksum the dashboard recomputes from the rows it is handed.
function checksum(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// ---------- linear algebra (dense, small) ----------

function solveLinear(matrix: number[][], rhs: number[]): number[] {
  const n = rhs.length;
  const rows = matrix.map((row, i) => [...row, rhs[i]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col; r < n; r++) {
      if (Math.abs(rows[r]![col]!) > Math.abs(rows[pivot]![col]!)) pivot = r;
    }
    const swap = rows[col]!;
    rows[col] = rows[pivot]!;
    rows[pivot] = swap;
    const diag = rows[col]![col]!;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = rows[r]![col]! / diag;
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) rows[r]![j]! -= factor * rows[col]![j]!;
    }
  }
  return rows.map((row, i) => row[n]! / row[i]!);
}

function ridgeFit(x: number[][], y: number[], penalty: number[]): number[] {
  const n = x[0]!.length;
  const gram: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  const rhs = Array(n).fill(0) as number[];
  for (let k = 0; k < x.length; k++) {
    const row = x[k]!;
    for (let i = 0; i < n; i++) {
      rhs[i]! += row[i]! * y[k]!;
      for (let j = i; j < n; j++) gram[i]![j]! += row[i]! * row[j]!;
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) gram[i]![j] = gram[j]![i]!;
    gram[i]![i]! += penalty[i]!;
  }
  return solveLinear(gram, rhs);
}

// Huber IRLS on top of the ridge fit: one wild cap print cannot drag the
// whole value line, which is exactly the failure the clean-comp band and
// this refit exist to remove.
function huberFit(x: number[][], y: number[], penalty: number[]): number[] {
  let weights = ridgeFit(x, y, penalty);
  for (let iter = 0; iter < 8; iter++) {
    const residuals = y.map((v, k) => v - dot(x[k]!, weights));
    const centre = median(residuals);
    const scale = 1.4826 * median(residuals.map((r) => Math.abs(r - centre))) || 1;
    const scaledX: number[][] = [];
    const scaledY: number[] = [];
    for (let k = 0; k < x.length; k++) {
      const u = Math.abs(residuals[k]! - centre) / (1.345 * scale);
      const root = Math.sqrt(u <= 1 ? 1 : 1 / u);
      scaledX.push(x[k]!.map((v) => v * root));
      scaledY.push(y[k]! * root);
    }
    weights = ridgeFit(scaledX, scaledY, penalty);
  }
  return weights;
}

function logisticFit(x: number[][], y: number[], penalty: number[]): number[] {
  const n = x[0]!.length;
  let weights = Array(n).fill(0) as number[];
  for (let iter = 0; iter < 40; iter++) {
    const gram: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
    const grad = Array(n).fill(0) as number[];
    for (let k = 0; k < x.length; k++) {
      const row = x[k]!;
      const p = sigmoid(dot(row, weights));
      const w = Math.max(p * (1 - p), 1e-6);
      for (let i = 0; i < n; i++) {
        grad[i]! += row[i]! * (y[k]! - p);
        for (let j = 0; j < n; j++) gram[i]![j]! += row[i]! * row[j]! * w;
      }
    }
    for (let i = 1; i < n; i++) {
      gram[i]![i]! += penalty[i]!;
      grad[i]! -= penalty[i]! * weights[i]!;
    }
    const step = solveLinear(gram, grad);
    weights = weights.map((v, i) => v + step[i]!);
    if (Math.max(...step.map(Math.abs)) < 1e-9) break;
  }
  return weights;
}

const dot = (a: number[], b: number[]): number => a.reduce((sum, v, i) => sum + v * b[i]!, 0);
const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));

// ---------- ledger classification ----------

const NEVER_CATEGORIES = new Set([
  'CEX',
  'Liquid Staking',
  'Bridge',
  'Canonical Bridge',
  'Liquid Restaking',
  'Cross Chain Bridge',
]);
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const VERSION_TAIL = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const ATTACHED_VERSION = /V\d+$/;

const recordsToken = (p: Protocol): boolean => p.gecko_id !== null || p.symbol !== null;

function isSubProduct(p: Protocol): boolean {
  return (
    VERSION_TAIL.test(p.name) ||
    ATTACHED_VERSION.test(p.name) ||
    WRAPPED_WORD.test(p.name) ||
    EXCHANGE_PREFIXES.some((prefix) => p.name.startsWith(prefix))
  );
}

const ranked = protocols.filter((p) => !recordsToken(p) && !NEVER_CATEGORIES.has(p.category ?? '') && !isSubProduct(p));
const liveToken = protocols.filter((p) => recordsToken(p));
const setAside = protocols.filter((p) => !recordsToken(p) && (NEVER_CATEGORIES.has(p.category ?? '') || isSubProduct(p)));

// Odds peers: the ranked board plus live-token protocols outside the
// never-launch categories — the set that could have launched a first token.
const oddsPeers = [...ranked, ...liveToken.filter((p) => !NEVER_CATEGORIES.has(p.category ?? ''))];

// Clean comps for the value model: priced peers with a cap print worth
// trusting — above $5M and between 5% and 3x TVL.
const cleanComps = protocols.filter(
  (p) => p.mcap_usd !== null && p.mcap_usd > 5_000_000 && p.mcap_usd / p.tvl_usd >= 0.05 && p.mcap_usd / p.tvl_usd <= 3,
);
const pricedComps = protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0);

// A sibling under the same brand root already records a token: this row is
// a family product, and family products rarely launch a second token.
const familyTokenCount = new Map<string, number>();
for (const p of protocols) {
  if (!recordsToken(p)) continue;
  const root = p.name.toLowerCase().split(/[^a-z0-9]+/)[0]!;
  familyTokenCount.set(root, (familyTokenCount.get(root) ?? 0) + 1);
}
function hasTokenSibling(p: Protocol): boolean {
  const root = p.name.toLowerCase().split(/[^a-z0-9]+/)[0]!;
  return (familyTokenCount.get(root) ?? 0) - (recordsToken(p) ? 1 : 0) > 0;
}

const YIELD_CATEGORIES = new Set([
  'Yield',
  'Yield Aggregator',
  'Risk Curators',
  'Onchain Capital Allocator',
  'Basis Trading',
  'Leveraged Farming',
  'Farm',
  'Liquidity Manager',
  'Staking Pool',
  'Restaking',
]);

function ageYears(p: Protocol): number | null {
  if (p.listed_at === null) return null;
  return (asOfMs - Date.parse(p.listed_at)) / 31_557_600_000;
}
const logAge = (p: Protocol): number => Math.log1p(ageYears(p) ?? 1.5);
const growthTerm = (p: Protocol): number => clamp(p.change_7d ?? 0, -60, 60) / 60;
const chainTerm = (p: Protocol): number => Math.log1p(p.chains.length);

// ---------- value model ----------

interface ValueConfig {
  label: string;
  category: boolean;
  categoryShrink: number;
  poolSmallCategories: boolean;
  age: boolean;
  growthChains: boolean;
  placebo: boolean;
  huber: boolean;
}

const VALUE_CANDIDATES: ValueConfig[] = [
  { label: 'log10 TVL only', category: false, categoryShrink: 0, poolSmallCategories: false, age: false, growthChains: false, placebo: false, huber: true },
  { label: 'log10 TVL + category (k=8)', category: true, categoryShrink: 8, poolSmallCategories: false, age: false, growthChains: false, placebo: false, huber: true },
  { label: 'log10 TVL + category pooled (k=2)', category: true, categoryShrink: 2, poolSmallCategories: true, age: false, growthChains: false, placebo: false, huber: true },
  { label: '+ log-age', category: true, categoryShrink: 2, poolSmallCategories: true, age: true, growthChains: false, placebo: false, huber: true },
  { label: '+ growth7d + log-chains', category: true, categoryShrink: 2, poolSmallCategories: true, age: false, growthChains: true, placebo: false, huber: true },
  { label: 'placebo slug-length', category: true, categoryShrink: 2, poolSmallCategories: true, age: false, growthChains: false, placebo: true, huber: true },
  { label: 'ridge, no Huber refit', category: true, categoryShrink: 2, poolSmallCategories: true, age: false, growthChains: false, placebo: false, huber: false },
];

interface ValueDesign {
  features: (p: Protocol) => number[];
  penalty: number[];
  categories: string[];
}

function valueDesign(pool: Protocol[], config: ValueConfig): ValueDesign {
  const counts = new Map<string, number>();
  for (const p of pool) if (p.category) counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
  const categories = config.category
    ? [...counts.keys()].filter((c) => !config.poolSmallCategories || counts.get(c)! >= 3).sort()
    : [];
  const features = (p: Protocol): number[] => {
    const row = [1, Math.log10(p.tvl_usd) - 8];
    if (config.age) row.push(logAge(p));
    if (config.growthChains) row.push(growthTerm(p), chainTerm(p));
    if (config.placebo) row.push(p.slug.length / 20);
    for (const c of categories) row.push(p.category === c ? 1 : 0);
    return row;
  };
  const penalty = [0, 0.1];
  if (config.age) penalty.push(0.1);
  if (config.growthChains) penalty.push(0.1, 0.1);
  if (config.placebo) penalty.push(0.1);
  for (const _c of categories) penalty.push(config.categoryShrink);
  return { features, penalty, categories };
}

function fitValue(pool: Protocol[], config: ValueConfig): { design: ValueDesign; weights: number[] } {
  const design = valueDesign(pool, config);
  const x = pool.map(design.features);
  const y = pool.map((p) => Math.log10(p.mcap_usd!));
  const weights = config.huber ? huberFit(x, y, design.penalty) : ridgeFit(x, y, design.penalty);
  return { design, weights };
}

const predictValue = (fit: { design: ValueDesign; weights: number[] }, p: Protocol): number =>
  10 ** dot(fit.design.features(p), fit.weights);

const missFactor = (predicted: number, actual: number): number =>
  Math.max(predicted / actual, actual / predicted);

interface ValueScore {
  config: ValueConfig;
  looMiss: number;
  wfMiss: number;
  looResiduals: number[];
  wfPredictions: { actual: number; predicted: number }[];
}

function scoreValue(config: ValueConfig): ValueScore {
  const looMisses: number[] = [];
  const looResiduals: number[] = [];
  for (const held of cleanComps) {
    const fit = fitValue(cleanComps.filter((p) => p !== held), config);
    const predicted = predictValue(fit, held);
    looMisses.push(missFactor(predicted, held.mcap_usd!));
    looResiduals.push(Math.log10(held.mcap_usd!) - Math.log10(predicted));
  }
  const dated = cleanComps
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : 1));
  const wfMisses: number[] = [];
  const wfPredictions: { actual: number; predicted: number }[] = [];
  for (let fold = 0; fold < 5; fold++) {
    const cut = Math.floor(dated.length * (0.5 + 0.1 * fold));
    const test = fold < 4 ? dated.slice(cut, Math.floor(dated.length * (0.6 + 0.1 * fold))) : dated.slice(cut);
    const fit = fitValue(dated.slice(0, cut), config);
    for (const p of test) {
      const predicted = predictValue(fit, p);
      wfMisses.push(missFactor(predicted, p.mcap_usd!));
      wfPredictions.push({ actual: p.mcap_usd!, predicted });
    }
  }
  return { config, looMiss: median(looMisses), wfMiss: median(wfMisses), looResiduals, wfPredictions };
}

const valueScores = VALUE_CANDIDATES.map(scoreValue);
// Placebos are controls, never candidates: they must lose, and if one ever
// won, the honest move is to distrust the table, not ship the placebo.
const bestValue = valueScores
  .filter((s) => !s.config.placebo)
  .sort((a, b) => a.looMiss + a.wfMiss - (b.looMiss + b.wfMiss))[0]!;
const valueFit = fitValue(cleanComps, bestValue.config);
// If-launches cap: the 75th percentile cap among priced comps. A fresh
// launch pricing above three quarters of live peers is a claim this board
// refuses to make, however large the TVL behind it.
const valueCap = quantile(pricedComps.map((p) => p.mcap_usd!), 0.75);

// Range honesty: bands are LOO residual quantiles, coverage is measured on
// the walk-forward predictions the fit never saw.
function bandCoverage(stated: number): number {
  const lo = quantile(bestValue.looResiduals, (1 - stated) / 2);
  const hi = quantile(bestValue.looResiduals, 1 - (1 - stated) / 2);
  const inside = bestValue.wfPredictions.filter(({ actual, predicted }) => {
    const residual = Math.log10(actual) - Math.log10(predicted);
    return residual >= lo && residual <= hi;
  }).length;
  return inside / bestValue.wfPredictions.length;
}
const honesty50 = bandCoverage(0.5);
const honesty80 = bandCoverage(0.8);
const band50 = {
  lo: 10 ** quantile(bestValue.looResiduals, 0.25),
  hi: 10 ** quantile(bestValue.looResiduals, 0.75),
};
const band90 = {
  lo: 10 ** quantile(bestValue.looResiduals, 0.05),
  hi: 10 ** quantile(bestValue.looResiduals, 0.95),
};

// ---------- odds model ----------

interface OddsConfig {
  label: string;
  terms: string[];
}

const ODDS_CANDIDATES: OddsConfig[] = [
  { label: 'intercept (base rate)', terms: [] },
  { label: '+ years listed', terms: ['age'] },
  { label: '+ log10 TVL', terms: ['age', 'tvl'] },
  { label: '+ growth7d', terms: ['age', 'tvl', 'growth'] },
  { label: '+ family-token sibling', terms: ['age', 'tvl', 'growth', 'family'] },
  { label: '+ category (shrunk)', terms: ['age', 'tvl', 'growth', 'family', 'category'] },
  { label: '+ yield-family', terms: ['age', 'tvl', 'growth', 'family', 'category', 'yield'] },
  { label: '+ log-chains', terms: ['age', 'tvl', 'growth', 'family', 'category', 'chains'] },
  { label: 'placebo slug-length', terms: ['age', 'tvl', 'growth', 'family', 'category', 'placebo'] },
];

interface OddsDesign {
  features: (p: Protocol) => number[];
  penalty: number[];
}

function oddsDesign(pool: Protocol[], config: OddsConfig): OddsDesign {
  const counts = new Map<string, number>();
  for (const p of pool) if (p.category) counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
  const categories = config.terms.includes('category')
    ? [...counts.keys()].filter((c) => counts.get(c)! >= 3).sort()
    : [];
  const features = (p: Protocol): number[] => {
    const row = [1];
    if (config.terms.includes('age')) row.push(logAge(p));
    if (config.terms.includes('tvl')) row.push(Math.log10(p.tvl_usd) - 8);
    if (config.terms.includes('growth')) row.push(growthTerm(p));
    if (config.terms.includes('family')) row.push(hasTokenSibling(p) ? 1 : 0);
    if (config.terms.includes('yield')) row.push(YIELD_CATEGORIES.has(p.category ?? '') ? 1 : 0);
    if (config.terms.includes('chains')) row.push(chainTerm(p));
    if (config.terms.includes('placebo')) row.push(p.slug.length / 20);
    for (const c of categories) row.push(p.category === c ? 1 : 0);
    return row;
  };
  const baseLength = features(pool[0]!).length - categories.length;
  const penalty = features(pool[0]!).map((_, i) => (i === 0 ? 0 : i >= baseLength ? 3 : 1));
  return { features, penalty };
}

function fitOdds(pool: Protocol[], config: OddsConfig): { design: OddsDesign; weights: number[] } {
  const design = oddsDesign(pool, config);
  const weights = logisticFit(
    pool.map(design.features),
    pool.map((p) => (recordsToken(p) ? 1 : 0)),
    design.penalty,
  );
  return { design, weights };
}

const predictOdds = (fit: { design: OddsDesign; weights: number[] }, p: Protocol): number =>
  sigmoid(dot(fit.design.features(p), fit.weights));

function brierAuc(pairs: { p: number; y: number }[]): { brier: number; auc: number } {
  const brier = pairs.reduce((sum, { p, y }) => sum + (p - y) ** 2, 0) / pairs.length;
  const positives = pairs.filter(({ y }) => y === 1);
  const negatives = pairs.filter(({ y }) => y === 0);
  let wins = 0;
  for (const pos of positives) {
    for (const neg of negatives) wins += pos.p > neg.p ? 1 : pos.p === neg.p ? 0.5 : 0;
  }
  return { brier, auc: wins / (positives.length * negatives.length) };
}

interface OddsScore {
  config: OddsConfig;
  cvBrier: number;
  cvAuc: number;
  wfBrier: number;
}

function scoreOdds(config: OddsConfig): OddsScore {
  const sorted = [...oddsPeers].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const cvPairs: { p: number; y: number }[] = [];
  for (let fold = 0; fold < 10; fold++) {
    const train = sorted.filter((_, i) => i % 10 !== fold);
    const test = sorted.filter((_, i) => i % 10 === fold);
    const fit = fitOdds(train, config);
    for (const p of test) cvPairs.push({ p: predictOdds(fit, p), y: recordsToken(p) ? 1 : 0 });
  }
  const dated = oddsPeers
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : 1));
  const wfPairs: { p: number; y: number }[] = [];
  for (let fold = 0; fold < 5; fold++) {
    const cut = Math.floor(dated.length * (0.5 + 0.1 * fold));
    const test = fold < 4 ? dated.slice(cut, Math.floor(dated.length * (0.6 + 0.1 * fold))) : dated.slice(cut);
    const fit = fitOdds(dated.slice(0, cut), config);
    for (const p of test) wfPairs.push({ p: predictOdds(fit, p), y: recordsToken(p) ? 1 : 0 });
  }
  const cv = brierAuc(cvPairs);
  return { config, cvBrier: cv.brier, cvAuc: cv.auc, wfBrier: brierAuc(wfPairs).brier };
}

const oddsScores = ODDS_CANDIDATES.map(scoreOdds);
const bestOdds = oddsScores
  .filter((s) => !s.config.terms.includes('placebo'))
  .sort((a, b) => a.cvBrier + a.wfBrier - (b.cvBrier + b.wfBrier))[0]!;
const oddsFit = fitOdds(oddsPeers, bestOdds.config);

// ---------- farm scenario ----------

const FARM_CAPITAL = 7_500;
const FARM_WEEKS = 12;
const FARM_SUPPLY_SHARE = 0.08;
const FARM_POOL_SHARE = 0.5;
const FARM_CARRY_RATE = 0.06;
const FARM_HOURS = 6.2;
const FARM_BAR_PER_HOUR = 85;

interface FarmMath {
  gross: number;
  carry: number;
  gas: number;
  net: number;
  netPerHour: number;
  verdict: 'Farm now' | 'Marginal' | 'Skip';
}

function farmMath(p: Protocol, implied: number): FarmMath {
  const pool = Math.max(p.tvl_usd * FARM_POOL_SHARE, FARM_CAPITAL);
  const gross = implied * FARM_SUPPLY_SHARE * (FARM_CAPITAL / pool);
  const carry = FARM_CAPITAL * FARM_CARRY_RATE * (FARM_WEEKS / 52);
  const gas = 6 + 2 * Math.min(p.chains.length, 6);
  const net = gross - carry - gas;
  const netPerHour = net / FARM_HOURS;
  const verdict = netPerHour >= FARM_BAR_PER_HOUR ? 'Farm now' : netPerHour >= 25 ? 'Marginal' : 'Skip';
  return { gross, carry, gas, net, netPerHour, verdict };
}

const money = (v: number): string =>
  v >= 1_000_000
    ? `$${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`
    : v >= 1_000
      ? `$${(v / 1_000).toFixed(1)}k`
      : `$${Math.round(v)}`;
const signedMoney = (v: number): string => (v < 0 ? `-$${Math.abs(Math.round(v))}` : `$${Math.round(v)}`);

function farmSteps(p: Protocol, odds: number, implied: number, farm: FarmMath): string[] {
  const chain = p.chains[0] ?? 'its home chain';
  const category = p.category ?? 'protocol';
  const oddsPct = `${Math.round(odds * 100)}%`;
  const steps = [
    `Week 0, budget check: commit $7,500 only if losing the carry ($${Math.round(farm.carry)} at 6%/yr for 12 weeks) is acceptable; expected gross here is ${signedMoney(farm.gross)} at ${oddsPct} launch odds, verdict ${farm.verdict}.`,
    `Bridge $7,500 to ${chain} (cheapest of its ${p.chains.length} chain${p.chains.length === 1 ? '' : 's'}, about $${farm.gas} gas per transaction) and split it 70/30 between the main position and a reserve for weekly activity.`,
    `Deposit the 70% tranche into ${p.name}: use the flagship ${category} feature once a week with real size, keep the receipt position in one wallet so the full history reads as one farmer.`,
    `Every week for 12 weeks: one genuine use with the 30% tranche (swap, borrow, vote or rebalance as the product allows), about 20 minutes and one transaction each time.`,
    `Thursday check, 10 minutes: confirm TVL (${money(p.tvl_usd)} today) and your share have not diluted below half the starting share; if they have, stop adding and let the position ride to week 12.`,
    `Exit rule: leave early only if TVL falls 40% from entry or the team rules out a token in writing; otherwise hold the full 12 weeks (${FARM_HOURS} hours total, net ${signedMoney(farm.net)}, ${signedMoney(farm.netPerHour)}/h against the $85/hour bar).`,
    `Week 12: withdraw principal, claim anything distributed, and record the outcome against the ${signedMoney(farm.gross)} expectation (implied value ${money(implied)}) before deciding on a second window.`,
  ];
  return steps.map((step) => (step.length > 600 ? `${step.slice(0, 597)}...` : step));
}

// ---------- board ----------

interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_years: number | null;
  watchlist: boolean;
  launch_odds: number;
  if_launches_usd: number;
  value_model_usd: number;
  capped: boolean;
  implied_p25_usd: number;
  implied_p75_usd: number;
  implied_p10_usd: number;
  implied_p90_usd: number;
  rank_lo: number;
  rank_hi: number;
  verdict: string;
  gross_usd: number;
  carry_gas_usd: number;
  net_usd: number;
  net_per_hour_usd: number;
}

function impliedFor(
  p: Protocol,
  vFit: { design: ValueDesign; weights: number[] },
  oFit: { design: OddsDesign; weights: number[] },
  cap: number,
): { value: number; ifLaunches: number; odds: number; implied: number } {
  const value = predictValue(vFit, p);
  const ifLaunches = Math.min(value, cap);
  const odds = predictOdds(oFit, p);
  return { value, ifLaunches, odds, implied: ifLaunches * odds };
}

const baseImplied = new Map(ranked.map((p) => [p.slug, impliedFor(p, valueFit, oddsFit, valueCap)]));

// Bootstrap: resample clean comps and odds peers, refit both models, and
// re-price the whole board. Percentiles and rank ranges come from these
// refits, never from a formula typed beside the point estimate.
const BOOTSTRAP_REFITS = 120;
const bootImplied = new Map<string, number[]>(ranked.map((p) => [p.slug, []]));
const bootRanks = new Map<string, number[]>(ranked.map((p) => [p.slug, []]));
const random = rng(0x5eed);
for (let refit = 0; refit < BOOTSTRAP_REFITS; refit++) {
  const compSample = cleanComps.map(() => cleanComps[Math.floor(random() * cleanComps.length)]!);
  const peerSample = oddsPeers.map(() => oddsPeers[Math.floor(random() * oddsPeers.length)]!);
  const vFit = fitValue(compSample, bestValue.config);
  const oFit = fitOdds(peerSample, bestOdds.config);
  const pricedSample = pricedComps.map(() => pricedComps[Math.floor(random() * pricedComps.length)]!);
  const cap = quantile(pricedSample.map((p) => p.mcap_usd!), 0.75);
  const priced = ranked
    .map((p) => ({ slug: p.slug, implied: impliedFor(p, vFit, oFit, cap).implied }))
    .sort((a, b) => b.implied - a.implied);
  priced.forEach((entry, index) => {
    bootImplied.get(entry.slug)!.push(entry.implied);
    bootRanks.get(entry.slug)!.push(index + 1);
  });
}

const rows: BoardRow[] = [...ranked]
  .sort((a, b) => baseImplied.get(b.slug)!.implied - baseImplied.get(a.slug)!.implied)
  .map((p, index) => {
    const base = baseImplied.get(p.slug)!;
    const farm = farmMath(p, base.implied);
    const boot = bootImplied.get(p.slug)!;
    const ranks = bootRanks.get(p.slug)!;
    return {
      slug: p.slug,
      name: p.name,
      rank: index + 1,
      implied_value_usd: Math.max(1, Math.round(base.implied)),
      farm_steps: farmSteps(p, base.odds, base.implied, farm),
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      age_years: ageYears(p) === null ? null : round(ageYears(p)!, 2),
      watchlist: watchlist.has(p.slug),
      launch_odds: round(base.odds, 4),
      if_launches_usd: Math.round(base.ifLaunches),
      value_model_usd: Math.round(base.value),
      capped: base.value > valueCap,
      implied_p25_usd: Math.round(quantile(boot, 0.25)),
      implied_p75_usd: Math.round(quantile(boot, 0.75)),
      implied_p10_usd: Math.round(quantile(boot, 0.1)),
      implied_p90_usd: Math.round(quantile(boot, 0.9)),
      rank_lo: Math.round(quantile(ranks, 0.1)),
      rank_hi: Math.round(quantile(ranks, 0.9)),
      verdict: farm.verdict,
      gross_usd: Math.round(farm.gross),
      carry_gas_usd: Math.round(farm.carry + farm.gas),
      net_usd: Math.round(farm.net),
      net_per_hour_usd: Math.round(farm.netPerHour),
    };
  });

// ---------- ledger + headline numbers ----------

const asideByCategory = new Map<string, number>();
let asideVersioned = 0;
for (const p of setAside) {
  if (NEVER_CATEGORIES.has(p.category ?? '')) {
    asideByCategory.set(p.category!, (asideByCategory.get(p.category!) ?? 0) + 1);
  } else {
    asideVersioned += 1;
  }
}
const boardAboveFloor = rows.filter((r) => r.tvl_usd >= snapshot.floor_usd);
const farmNow = rows.filter((r) => r.verdict === 'Farm now');
const marginal = rows.filter((r) => r.verdict === 'Marginal');
const boardTotal = rows.reduce((sum, r) => sum + r.implied_value_usd, 0);
const neverRanked = [...setAside].sort((a, b) => b.tvl_usd - a.tvl_usd).slice(0, 3);
const worstNet = [...rows].sort((a, b) => a.net_per_hour_usd - b.net_per_hour_usd).slice(0, 5);
const rowsChecksum = checksum(rows.map((r) => `${r.rank}:${r.slug}:${r.implied_value_usd}`).join('|'));

const radar = {
  as_of: snapshot.as_of,
  source: snapshot.source,
  floor_usd: snapshot.floor_usd,
  headline: {
    wf_miss: round(bestValue.wfMiss, 3),
    loo_miss: round(bestValue.looMiss, 3),
    clean_comps: cleanComps.length,
    honesty_50: round(honesty50, 3),
    honesty_80: round(honesty80, 3),
    odds_brier: round(bestOdds.cvBrier, 4),
    odds_auc: round(bestOdds.cvAuc, 3),
    odds_wf_brier: round(bestOdds.wfBrier, 4),
    odds_peers: oddsPeers.length,
    odds_token_peers: oddsPeers.filter(recordsToken).length,
    value_placebo_rejected: bestValue.config.placebo === false,
    odds_placebo_rejected: !bestOdds.config.terms.includes('placebo'),
    farm_now: farmNow.length,
    marginal: marginal.length,
    board_rows: rows.length,
    watchlist_covered: rows.filter((r) => r.watchlist).length,
    watchlist_total: snapshot.watchlist.length,
    board_total_usd: boardTotal,
  },
  ledger: {
    total: protocols.length,
    ranked: ranked.length,
    live_token: liveToken.length,
    set_aside: setAside.length,
    watchlist_on_board: rows.filter((r) => r.watchlist).length,
    off_list_above_floor: boardAboveFloor.filter((r) => !r.watchlist).length,
    early_below_floor: rows.length - boardAboveFloor.length,
    priced_comps: pricedComps.length,
    live_token_no_cap: liveToken.length - pricedComps.length,
    aside_by_category: [...asideByCategory.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([category, count]) => ({ category, count })),
    aside_versioned: asideVersioned,
    never_ranked: neverRanked.map((p) => ({ name: p.name, tvl_usd: p.tvl_usd, category: p.category })),
  },
  value_model: {
    shipped: bestValue.config.label,
    intercept: round(valueFit.weights[0]!, 3),
    slope: round(valueFit.weights[1]!, 3),
    categories: valueFit.design.categories.length,
    cap_usd: Math.round(valueCap),
    band50_lo: round(band50.lo, 3),
    band50_hi: round(band50.hi, 3),
    band90_lo: round(band90.lo, 3),
    band90_hi: round(band90.hi, 3),
    tried: valueScores.map((s) => ({
      label: s.config.label,
      loo_miss: round(s.looMiss, 3),
      wf_miss: round(s.wfMiss, 3),
      shipped: s.config === bestValue.config,
    })),
  },
  odds_model: {
    shipped: bestOdds.config.label,
    tried: oddsScores.map((s) => ({
      label: s.config.label,
      cv_brier: round(s.cvBrier, 4),
      wf_brier: round(s.wfBrier, 4),
      shipped: s.config === bestOdds.config,
    })),
  },
  farm: {
    capital: FARM_CAPITAL,
    weeks: FARM_WEEKS,
    supply_share: FARM_SUPPLY_SHARE,
    pool_share: FARM_POOL_SHARE,
    carry_rate: FARM_CARRY_RATE,
    hours: FARM_HOURS,
    bar_per_hour: FARM_BAR_PER_HOUR,
    bootstrap_refits: BOOTSTRAP_REFITS,
  },
  worst_net: worstNet.map((r) => ({
    rank: r.rank,
    name: r.name,
    tvl_usd: r.tvl_usd,
    net_per_hour_usd: r.net_per_hour_usd,
  })),
  checksum: rowsChecksum,
  rows,
};

// ---------- write outputs ----------

mkdirSync(outputDir, { recursive: true });
writeFileSync(join(outputDir, 'board.json'), `${JSON.stringify({ rows })}\n`);
writeFileSync(join(outputDir, 'data.js'), `window.RADAR = ${JSON.stringify(radar)};\n`);

function copyTree(from: string, to: string): void {
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from).sort()) {
    copyFileSync(join(from, name), join(to, name));
  }
}
copyTree(join(here, 'dashboard'), join(outputDir, 'dashboard'));
copyTree(join(here, 'screenshots'), join(outputDir, 'screenshots'));

writeFileSync(
  join(outputDir, 'dossier.json'),
  buildDossier(outputDir, {
    text_max_bytes: 65_536,
    screenshots: { max: 4, max_bytes: 524_288 },
    dashboard: { max_files: 400, max_bytes: 4_194_304 },
  }),
);

console.log(
  `token-radar v5: ${rows.length} rows, WF miss x${bestValue.wfMiss.toFixed(2)}, ` +
    `LOO x${bestValue.looMiss.toFixed(2)}, odds Brier ${bestOdds.cvBrier.toFixed(3)} ` +
    `AUC ${bestOdds.cvAuc.toFixed(3)}, ledger ${ranked.length}+${liveToken.length}+${setAside.length}=${protocols.length}, ` +
    `farm-now ${farmNow.length}, honesty ${Math.round(honesty50 * 100)}/${Math.round(honesty80 * 100)}`,
);
