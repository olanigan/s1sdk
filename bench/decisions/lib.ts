/**
 * Decision benchmark: dataset loading, sampling, running, scoring and reporting.
 *
 * Runs the same questions through each provider and records one row per call.
 * The scorer and report are pure functions of those rows, so they are unit-tested
 * without any network. Calls are made only by `runDecisions`.
 *
 * Zero dependencies beyond Node built-ins. Not part of the published package.
 */

import { createHash } from 'node:crypto';
import { noul, choice, score, type JevQuestion } from '../../src/types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TaskKind = 'noul' | 'choice' | 'score';

export interface BenchItem {
  readonly id: string;
  /** Items sharing a group ask the same question with reshuffled options. */
  readonly group?: string;
  readonly task: TaskKind;
  readonly state: string;
  readonly instructions: string;
  /** choice: key -> label. noul: { true, false } labels. score: level labels or numbers. */
  readonly criteria?: Record<string, string> | readonly (string | number)[];
  /** choice: a criteria key. noul: boolean. score: a whole-number level. */
  readonly gold: string | boolean | number;
}

export interface Dataset {
  readonly name: string;
  /** SHA-256 of the raw file, so a run can prove which data it used. */
  readonly sha256: string;
  readonly items: readonly BenchItem[];
}

/** Price per million tokens, in USD. Omit a provider's price to report cost as unknown. */
export interface Price {
  readonly inputPerMTok: number;
  readonly outputPerMTok: number;
}

/** The subset of a provider the runner needs. Every SDK provider satisfies it. */
export interface DecisionProvider {
  readonly providerId: string;
  execute(request: {
    state: string;
    questions: Record<string, JevQuestion>;
  }): Promise<{
    answers: Record<string, any>;
    modelUsed: string;
    requestedModel?: string;
    usage?: { inputTokens: number; outputTokens: number };
  }>;
}

export interface ProviderUnderTest {
  readonly id: string;
  readonly provider: DecisionProvider;
  readonly price?: Price;
  /** Model the run asked for, recorded in the manifest. */
  readonly requestedModel: string;
}

export interface Row {
  readonly providerId: string;
  readonly itemId: string;
  readonly group?: string;
  readonly task: TaskKind;
  readonly gold: string | boolean | number;
  /** Undefined when the call failed. */
  readonly predicted?: string | boolean | number;
  /** Probability of the predicted answer, when the provider returns one. */
  readonly confidence?: number;
  /** True when the answer matched gold. False for an error. */
  readonly correct: boolean;
  readonly error?: string;
  readonly modelUsed?: string;
  readonly requestedModel?: string;
  readonly latencyMs: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** Null when the price is unknown or usage was not reported. */
  readonly costUsd: number | null;
}

// ---------------------------------------------------------------------------
// Dataset
// ---------------------------------------------------------------------------

export function parseDataset(name: string, text: string): Dataset {
  const sha256 = createHash('sha256').update(text).digest('hex');
  const items: BenchItem[] = [];
  const seen = new Set<string>();
  text.split('\n').forEach((line, index) => {
    if (line.trim() === '') return;
    let item: BenchItem;
    try {
      item = JSON.parse(line) as BenchItem;
    } catch {
      throw new Error(`${name}: line ${index + 1} is not valid JSON`);
    }
    validateItem(name, index + 1, item);
    if (seen.has(item.id)) throw new Error(`${name}: duplicate item id "${item.id}"`);
    seen.add(item.id);
    items.push(item);
  });
  if (items.length === 0) throw new Error(`${name}: no items`);
  return { name, sha256, items };
}

function validateItem(name: string, line: number, item: BenchItem): void {
  const where = `${name}: line ${line}`;
  if (!item.id || typeof item.id !== 'string') throw new Error(`${where}: missing id`);
  if (!['noul', 'choice', 'score'].includes(item.task)) throw new Error(`${where}: unknown task "${item.task}"`);
  if (typeof item.state !== 'string') throw new Error(`${where}: state must be a string`);
  if (typeof item.instructions !== 'string') throw new Error(`${where}: missing instructions`);
  if (item.task === 'noul' && typeof item.gold !== 'boolean') throw new Error(`${where}: noul gold must be boolean`);
  if (item.task === 'choice') {
    const keys = Object.keys((item.criteria as Record<string, string>) ?? {});
    if (keys.length < 2) throw new Error(`${where}: choice needs at least two criteria`);
    if (!keys.includes(String(item.gold))) throw new Error(`${where}: gold "${item.gold}" is not a criteria key`);
  }
  if (item.task === 'score' && typeof item.gold !== 'number') throw new Error(`${where}: score gold must be a number`);
}

/** Mulberry32: small, seeded, and the same on every platform. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A seeded, reproducible sample of `n` items (or all of them when n is larger). */
export function sampleItems(items: readonly BenchItem[], n: number, seed: number): BenchItem[] {
  const copy = [...items];
  const rand = seededRandom(seed);
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy.slice(0, Math.min(n, copy.length));
}

export function toQuestion(item: BenchItem): JevQuestion {
  switch (item.task) {
    case 'noul':
      return noul(item.instructions, item.criteria as { true: string; false: string } | undefined);
    case 'choice':
      return choice(item.instructions, item.criteria as Record<string, string>);
    case 'score':
      return score(item.instructions, item.criteria as readonly (string | number)[]);
  }
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/** Turns one provider answer into a predicted value, its confidence, and correctness. */
export function interpret(item: BenchItem, answer: any): Pick<Row, 'predicted' | 'confidence' | 'correct'> {
  switch (item.task) {
    case 'choice': {
      const predicted: string = answer.choice;
      const confidence: number | undefined =
        typeof answer.confidence === 'number' ? answer.confidence : answer.probabilities?.[predicted];
      return { predicted, confidence, correct: predicted === item.gold };
    }
    case 'noul': {
      const p: number = answer.noul;
      const predicted = p >= 0.5;
      return { predicted, confidence: Math.max(p, 1 - p), correct: predicted === item.gold };
    }
    case 'score': {
      const predicted: number = answer.score;
      // The expectation is continuous, so a score counts as correct when it rounds to gold.
      return {
        predicted,
        confidence: typeof answer.confidence === 'number' ? answer.confidence : undefined,
        correct: Math.round(predicted) === item.gold
      };
    }
  }
}

export function costOf(
  usage: { inputTokens: number; outputTokens: number } | undefined,
  price: Price | undefined
): number | null {
  if (!usage || !price) return null;
  return (usage.inputTokens * price.inputPerMTok + usage.outputTokens * price.outputPerMTok) / 1_000_000;
}

/**
 * Runs every item through every provider, one call at a time, so latency is not
 * inflated by our own concurrency. A failed call becomes a row with `error` set and
 * counts as incorrect. The reply content is never copied into the row.
 */
export async function runDecisions(
  items: readonly BenchItem[],
  providers: readonly ProviderUnderTest[]
): Promise<Row[]> {
  const rows: Row[] = [];
  for (const p of providers) {
    for (const item of items) {
      const started = performance.now();
      try {
        const res = await p.provider.execute({
          state: item.state,
          questions: { answer: toQuestion(item) }
        });
        const latencyMs = Math.round(performance.now() - started);
        const usage = res.usage;
        rows.push({
          providerId: p.id,
          itemId: item.id,
          group: item.group,
          task: item.task,
          gold: item.gold,
          ...interpret(item, res.answers.answer),
          modelUsed: res.modelUsed,
          requestedModel: res.requestedModel,
          latencyMs,
          inputTokens: usage?.inputTokens,
          outputTokens: usage?.outputTokens,
          costUsd: costOf(usage, p.price)
        });
      } catch (err: any) {
        // Only the error class and a short message are kept. Reply text never is.
        const latencyMs = Math.round(performance.now() - started);
        rows.push({
          providerId: p.id,
          itemId: item.id,
          group: item.group,
          task: item.task,
          gold: item.gold,
          correct: false,
          error: `${err?.name ?? 'Error'}: ${String(err?.message ?? err).slice(0, 200)}`,
          latencyMs,
          costUsd: null
        });
      }
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

export interface ProviderMetrics {
  readonly providerId: string;
  readonly attempted: number;
  readonly answered: number;
  readonly errors: number;
  readonly accuracy: number | null;
  readonly accuracyCi95: readonly [number, number] | null;
  readonly macroF1: number | null;
  /** Share of option-reshuffled groups whose answered orders all agree. */
  readonly orderConsistency: number | null;
  readonly orderGroups: number;
  readonly ece: number | null;
  readonly brier: number | null;
  /** Accuracy on the most confident answers, at 100%, 80% and 50% coverage. */
  readonly selective: Readonly<Record<'100' | '80' | '50', number | null>>;
  readonly scoreMae: number | null;
  readonly latencyP50Ms: number | null;
  readonly latencyP95Ms: number | null;
  /** Fewer than 1,000 warm calls: latency percentiles are indicative only. */
  readonly latencyLowSample: boolean;
  readonly costPer1000Usd: number | null;
  readonly modelsReported: readonly string[];
}

export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

/** Expected calibration error over 10 equal-width confidence bins. */
export function expectedCalibrationError(samples: ReadonlyArray<{ confidence: number; correct: boolean }>): number | null {
  if (samples.length === 0) return null;
  const bins = Array.from({ length: 10 }, () => ({ n: 0, conf: 0, acc: 0 }));
  for (const s of samples) {
    const idx = Math.min(9, Math.floor(s.confidence * 10));
    const bin = bins[idx]!;
    bin.n++;
    bin.conf += s.confidence;
    bin.acc += s.correct ? 1 : 0;
  }
  let ece = 0;
  for (const b of bins) {
    if (b.n === 0) continue;
    ece += (b.n / samples.length) * Math.abs(b.acc / b.n - b.conf / b.n);
  }
  return ece;
}

/** Macro F1 over every label that appears as gold or predicted. */
export function macroF1(pairs: ReadonlyArray<{ gold: unknown; predicted: unknown }>): number | null {
  if (pairs.length === 0) return null;
  const labels = new Set<unknown>();
  for (const p of pairs) {
    labels.add(p.gold);
    labels.add(p.predicted);
  }
  let total = 0;
  for (const label of labels) {
    const tp = pairs.filter((p) => p.predicted === label && p.gold === label).length;
    const fp = pairs.filter((p) => p.predicted === label && p.gold !== label).length;
    const fn = pairs.filter((p) => p.predicted !== label && p.gold === label).length;
    const denom = 2 * tp + fp + fn;
    total += denom === 0 ? 0 : (2 * tp) / denom;
  }
  return total / labels.size;
}

/** Bootstrap 95% interval for a mean of 0/1 values. Seeded, so reruns agree. */
export function bootstrapCi95(values: readonly number[], seed: number, resamples = 1000): [number, number] | null {
  if (values.length === 0) return null;
  const rand = seededRandom(seed);
  const means: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let i = 0; i < values.length; i++) sum += values[Math.floor(rand() * values.length)]!;
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  return [percentile(means, 2.5)!, percentile(means, 97.5)!];
}

function selectiveAccuracy(samples: ReadonlyArray<{ confidence: number; correct: boolean }>, coverage: number): number | null {
  if (samples.length === 0) return null;
  const ranked = [...samples].sort((a, b) => b.confidence - a.confidence);
  const kept = ranked.slice(0, Math.max(1, Math.ceil(coverage * ranked.length)));
  return kept.filter((s) => s.correct).length / kept.length;
}

/** Groups with two or more answered orders, and the share whose answers all agree. */
export function orderAgreement(
  answered: readonly Row[],
  providerId: string
): { orderConsistency: number | null; orderGroups: number } {
  const byGroup = new Map<string, Row[]>();
  for (const r of answered) {
    if (r.group === undefined || r.providerId !== providerId) continue;
    byGroup.set(r.group, [...(byGroup.get(r.group) ?? []), r]);
  }
  const multi = [...byGroup.values()].filter((rows) => rows.length >= 2);
  if (multi.length === 0) return { orderConsistency: null, orderGroups: 0 };
  const agree = multi.filter((rows) => rows.every((r) => r.predicted === rows[0]!.predicted)).length;
  return { orderConsistency: agree / multi.length, orderGroups: multi.length };
}

export function scoreProvider(rows: readonly Row[], providerId: string, seed = 1): ProviderMetrics {
  const mine = rows.filter((r) => r.providerId === providerId);
  const answered = mine.filter((r) => r.error === undefined);
  const errors = mine.length - answered.length;

  const correctness = answered.map((r) => (r.correct ? 1 : 0));
  const withConfidence = answered.filter((r) => r.confidence !== undefined && r.task !== 'score');
  const calibrationSamples = withConfidence.map((r) => ({ confidence: r.confidence!, correct: r.correct }));
  const choiceRows = answered.filter((r) => r.task === 'choice');
  const scoreRows = answered.filter((r) => r.task === 'score');

  const latencies = answered.map((r) => r.latencyMs).sort((a, b) => a - b);
  // Cost is over answered calls. A failed call may still have been billed, which the
  // report notes as a limit, so it is excluded here rather than making the total unknown.
  const costs = answered.map((r) => r.costUsd);
  const knownCost = costs.every((c) => c !== null);
  const totalCost = knownCost ? (costs as number[]).reduce((a, b) => a + b, 0) : null;

  return {
    providerId,
    attempted: mine.length,
    answered: answered.length,
    errors,
    accuracy: mean(correctness),
    accuracyCi95: bootstrapCi95(correctness, seed),
    macroF1: macroF1(choiceRows.map((r) => ({ gold: r.gold, predicted: r.predicted }))),
    ...orderAgreement(answered, providerId),
    ece: expectedCalibrationError(calibrationSamples),
    brier: calibrationSamples.length
      ? mean(calibrationSamples.map((s) => (s.confidence - (s.correct ? 1 : 0)) ** 2))
      : null,
    selective: {
      '100': selectiveAccuracy(calibrationSamples, 1),
      '80': selectiveAccuracy(calibrationSamples, 0.8),
      '50': selectiveAccuracy(calibrationSamples, 0.5)
    },
    scoreMae: mean(scoreRows.map((r) => Math.abs((r.predicted as number) - (r.gold as number)))),
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    latencyLowSample: answered.length < 1000,
    costPer1000Usd: totalCost === null || answered.length === 0 ? null : (totalCost / answered.length) * 1000,
    modelsReported: [...new Set(mine.map((r) => r.modelUsed).filter((m): m is string => !!m))].sort()
  };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export type TermsStatus = 'OPEN' | 'PUBLISH_OK' | 'INTERNAL_ONLY';

/** Unknown terms are treated as INTERNAL_ONLY until someone has read them. */
export function termsFor(providerId: string, terms: Readonly<Record<string, TermsStatus>>): TermsStatus {
  return terms[providerId] ?? 'INTERNAL_ONLY';
}

const fmt = (v: number | null, digits = 3) => (v === null ? 'n/a' : v.toFixed(digits));
const fmtCi = (ci: readonly [number, number] | null) => (ci ? `[${fmt(ci[0])}, ${fmt(ci[1])}]` : 'n/a');

export interface Manifest {
  readonly generatedAt: string;
  readonly sdkCommit: string;
  readonly dataset: { readonly name: string; readonly sha256: string; readonly items: number };
  readonly seed: number;
  readonly providers: ReadonlyArray<{
    readonly id: string;
    readonly requestedModel: string;
    readonly modelsReported: readonly string[];
    readonly price: Price | null;
    readonly terms: TermsStatus;
  }>;
}

export function buildManifest(args: {
  readonly generatedAt: string;
  readonly sdkCommit: string;
  readonly dataset: Dataset;
  readonly sampledItems: number;
  readonly seed: number;
  readonly providers: readonly ProviderUnderTest[];
  readonly rows: readonly Row[];
  readonly terms: Readonly<Record<string, TermsStatus>>;
}): Manifest {
  return {
    generatedAt: args.generatedAt,
    sdkCommit: args.sdkCommit,
    dataset: { name: args.dataset.name, sha256: args.dataset.sha256, items: args.sampledItems },
    seed: args.seed,
    providers: args.providers.map((p) => ({
      id: p.id,
      requestedModel: p.requestedModel,
      modelsReported: scoreProvider(args.rows, p.id, args.seed).modelsReported,
      price: p.price ?? null,
      terms: termsFor(p.id, args.terms)
    }))
  };
}

export function renderReport(metrics: readonly ProviderMetrics[], manifest: Manifest): string {
  const lines: string[] = [];
  lines.push(`# Decision benchmark: ${manifest.dataset.name}`);
  lines.push('');
  lines.push(
    `Items: ${manifest.dataset.items} (seed ${manifest.seed}, dataset sha256 ${manifest.dataset.sha256.slice(0, 12)}…). SDK commit ${manifest.sdkCommit.slice(0, 12)}.`
  );
  lines.push('');
  lines.push('| provider | terms | answered/attempted | accuracy (95% CI) | macro F1 | order agree | ECE | Brier | acc @80% (choice+noul) | score MAE | p50 ms | p95 ms | $/1k items |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const m of metrics) {
    const terms = manifest.providers.find((p) => p.id === m.providerId)?.terms ?? 'INTERNAL_ONLY';
    lines.push(
      `| ${m.providerId} | ${terms} | ${m.answered}/${m.attempted} | ${fmt(m.accuracy)} ${fmtCi(m.accuracyCi95)} | ${fmt(m.macroF1)} | ${m.orderConsistency === null ? 'n/a' : `${fmt(m.orderConsistency, 2)} (${m.orderGroups} groups)`} | ${fmt(m.ece)} | ${fmt(m.brier)} | ${fmt(m.selective['80'])} | ${fmt(m.scoreMae)} | ${fmt(m.latencyP50Ms, 0)} | ${fmt(m.latencyP95Ms, 0)} | ${m.costPer1000Usd === null ? 'unknown' : `$${m.costPer1000Usd.toFixed(4)}`} |`
    );
  }
  lines.push('');
  const notes: string[] = [];
  for (const m of metrics) {
    if (m.errors > 0) notes.push(`- ${m.providerId}: ${m.errors} failed call(s), counted as incorrect.`);
    if (m.latencyLowSample) notes.push(`- ${m.providerId}: latency percentiles use fewer than 1,000 calls; indicative only.`);
  }
  notes.push('- ECE, Brier and selective accuracy use choice and noul answers only; a score has no probability to calibrate.');
  if (notes.length > 0) lines.push(...notes, '');
  lines.push('Terms: INTERNAL_ONLY means the terms have not been read and results must not be published.');
  return lines.join('\n');
}
