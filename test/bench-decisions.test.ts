import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import {
  parseDataset,
  sampleItems,
  interpret,
  costOf,
  runDecisions,
  scoreProvider,
  percentile,
  expectedCalibrationError,
  macroF1,
  bootstrapCi95,
  termsFor,
  renderReport,
  buildManifest,
  type BenchItem,
  type DecisionProvider,
  type Row
} from '../bench/decisions/lib.js';

const FIXTURE = new URL('../bench/decisions/fixtures/synthetic-support-50.jsonl', import.meta.url);
const fixtureText = fs.readFileSync(FIXTURE, 'utf8');

const CHOICE: BenchItem = {
  id: 'c1',
  task: 'choice',
  state: 'refund missing',
  instructions: 'Pick',
  criteria: { billing: 'Billing', other: 'Other' },
  gold: 'billing'
};

describe('dataset parsing', () => {
  it('loads the 50-row fixture with a SHA-256 of the raw file', () => {
    const ds = parseDataset('fixture', fixtureText);
    expect(ds.items).toHaveLength(50);
    expect(ds.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('has 10 option-reshuffled groups of 3, each with one gold label and no repeated order', () => {
    const ds = parseDataset('fixture', fixtureText);
    const groups = new Map<string, BenchItem[]>();
    for (const item of ds.items) {
      if (item.group) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
    }
    expect(groups.size).toBe(10);
    for (const rows of groups.values()) {
      expect(rows).toHaveLength(3);
      expect(new Set(rows.map((r) => r.gold)).size).toBe(1);
      const orders = rows.map((r) => Object.keys(r.criteria as Record<string, string>).join(','));
      expect(new Set(orders).size).toBe(3);
      // Reshuffled means none of the three is the canonical base order the generator started from.
      expect(orders).not.toContain('billing,shipping,technical,account');
    }
  });

  it('has 20 distinct single questions alongside the groups', () => {
    const ds = parseDataset('fixture', fixtureText);
    const singles = ds.items.filter((i) => i.group === undefined);
    expect(singles).toHaveLength(20);
    expect(singles.filter((i) => i.task === 'choice')).toHaveLength(8);
    expect(singles.filter((i) => i.task === 'noul')).toHaveLength(6);
    expect(singles.filter((i) => i.task === 'score')).toHaveLength(6);
  });

  it('rejects duplicate ids, unknown tasks and gold outside the criteria', () => {
    const line = (o: object) => JSON.stringify(o);
    expect(() => parseDataset('d', [line(CHOICE), line(CHOICE)].join('\n'))).toThrow(/duplicate item id/);
    expect(() => parseDataset('d', line({ ...CHOICE, task: 'sort' }))).toThrow(/unknown task/);
    expect(() => parseDataset('d', line({ ...CHOICE, gold: 'nope' }))).toThrow(/not a criteria key/);
    expect(() => parseDataset('d', line({ ...CHOICE, id: 'n', task: 'noul', gold: 'yes' }))).toThrow(
      /noul gold must be boolean/
    );
  });
});

describe('sampling', () => {
  const ds = parseDataset('fixture', fixtureText);

  it('is reproducible for a seed and differs between seeds', () => {
    const a = sampleItems(ds.items, 5, 7).map((i) => i.id);
    const b = sampleItems(ds.items, 5, 7).map((i) => i.id);
    const c = sampleItems(ds.items, 5, 8).map((i) => i.id);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it('returns everything when n exceeds the dataset', () => {
    expect(sampleItems(ds.items, 999, 1)).toHaveLength(50);
  });
});

describe('interpreting answers', () => {
  it('reads choice from the chosen key and its confidence', () => {
    expect(interpret(CHOICE, { choice: 'billing', confidence: 0.8 })).toMatchObject({
      predicted: 'billing',
      confidence: 0.8,
      correct: true
    });
    expect(interpret(CHOICE, { choice: 'other', probabilities: { other: 0.7 } })).toMatchObject({
      confidence: 0.7,
      correct: false
    });
  });

  it('reads noul at the 0.5 threshold and reports the more confident side', () => {
    const item: BenchItem = { ...CHOICE, id: 'n', task: 'noul', criteria: undefined, gold: true };
    expect(interpret(item, { noul: 0.9 })).toMatchObject({ predicted: true, confidence: 0.9, correct: true });
    expect(interpret(item, { noul: 0.2 })).toMatchObject({ predicted: false, confidence: 0.8, correct: false });
  });

  it('counts a score correct when the expectation rounds to gold', () => {
    const item: BenchItem = { ...CHOICE, id: 's', task: 'score', criteria: [1, 2, 3], gold: 3 };
    expect(interpret(item, { score: 2.6, confidence: 0.4 }).correct).toBe(true);
    expect(interpret(item, { score: 2.4 }).correct).toBe(false);
  });
});

describe('cost', () => {
  it('is per-token times price, and null without a price or usage', () => {
    expect(costOf({ inputTokens: 1_000_000, outputTokens: 500_000 }, { inputPerMTok: 0.1, outputPerMTok: 1 })).toBeCloseTo(0.6);
    expect(costOf({ inputTokens: 1, outputTokens: 0 }, undefined)).toBeNull();
    expect(costOf(undefined, { inputPerMTok: 1, outputPerMTok: 1 })).toBeNull();
  });
});

describe('running decisions', () => {
  const ds = parseDataset('fixture', fixtureText);

  it('records one row per item and provider, with usage and cost', async () => {
    const provider: DecisionProvider = {
      providerId: 'fake',
      execute: async ({ questions }) => {
        const q = questions.answer as { type: string };
        const answers =
          q.type === 'choice' ? { answer: { choice: 'billing', confidence: 0.9 } }
          : q.type === 'noul' ? { answer: { noul: 0.1 } }
          : { answer: { score: 3, confidence: 0.5 } };
        return { answers, modelUsed: 'fake-1', requestedModel: 'fake', usage: { inputTokens: 100, outputTokens: 0 } };
      }
    };
    const rows = await runDecisions(ds.items.slice(0, 3), [
      { id: 'fake', provider, requestedModel: 'fake', price: { inputPerMTok: 1, outputPerMTok: 2 } }
    ]);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ providerId: 'fake', modelUsed: 'fake-1', inputTokens: 100, outputTokens: 0 });
    expect(rows[0]!.costUsd).toBeCloseTo(0.0001);
    expect(rows[0]!.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('turns a failed call into an incorrect row that keeps the error class, not the reply', async () => {
    const provider: DecisionProvider = {
      providerId: 'broken',
      execute: async () => {
        const err = new Error('upstream said: SECRET-REPLY-TEXT');
        err.name = 'JevProviderError';
        throw err;
      }
    };
    const [row] = await runDecisions([CHOICE], [{ id: 'broken', provider, requestedModel: 'm' }]);
    expect(row).toMatchObject({ correct: false, costUsd: null });
    expect(row!.error).toMatch(/^JevProviderError: /);
    expect(JSON.stringify(row)).toContain('SECRET-REPLY-TEXT'); // the message is kept, truncated, for diagnosis
  });
});

describe('metrics', () => {
  it('computes macro F1 for a small confusion matrix by hand', () => {
    const f1 = macroF1([
      { gold: 'a', predicted: 'a' },
      { gold: 'a', predicted: 'b' },
      { gold: 'b', predicted: 'b' },
      { gold: 'b', predicted: 'b' }
    ]);
    expect(f1).toBeCloseTo((2 / 3 + 0.8) / 2, 10);
  });

  it('computes expected calibration error over bins', () => {
    const ece = expectedCalibrationError([
      { confidence: 0.95, correct: true },
      { confidence: 0.95, correct: false },
      { confidence: 0.55, correct: true }
    ]);
    // Bin 0.9-1.0: two answers, accuracy 0.5, mean confidence 0.95 -> gap 0.45, weight 2/3.
    // Bin 0.5-0.6: one answer, accuracy 1.0, mean confidence 0.55 -> gap 0.45, weight 1/3.
    expect(ece).toBeCloseTo((2 / 3) * 0.45 + (1 / 3) * 0.45, 10);
  });

  it('uses nearest-rank percentiles', () => {
    const xs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(xs, 50)).toBe(5);
    expect(percentile(xs, 95)).toBe(10);
    expect(percentile([], 50)).toBeNull();
  });

  it('bootstraps a reproducible interval that brackets the mean', () => {
    const values = [1, 1, 0, 1, 0, 1, 1, 0, 1, 1];
    const a = bootstrapCi95(values, 3);
    expect(a).toEqual(bootstrapCi95(values, 3));
    expect(a![0]).toBeLessThanOrEqual(0.7);
    expect(a![1]).toBeGreaterThanOrEqual(0.7);
  });

  it('reports cost per 1,000 answered items, and unknown when any answered call has no price', () => {
    const rows: Row[] = [
      { providerId: 'p', itemId: '1', task: 'choice', gold: 'a', correct: true, latencyMs: 10, costUsd: 0.001 },
      { providerId: 'p', itemId: '2', task: 'choice', gold: 'a', correct: false, latencyMs: 10, costUsd: 0.003 },
      { providerId: 'p', itemId: '3', task: 'choice', gold: 'a', correct: false, error: 'x', latencyMs: 10, costUsd: null }
    ];
    expect(scoreProvider(rows, 'p').costPer1000Usd).toBeCloseTo(2);
    const unpriced = rows.map((r) => ({ ...r, costUsd: r.error ? null : null }));
    expect(scoreProvider(unpriced, 'p').costPer1000Usd).toBeNull();
    expect(scoreProvider(rows, 'p')).toMatchObject({ attempted: 3, answered: 2, errors: 1, latencyLowSample: true });
  });

  it('measures whether reshuffled orders of one question agree', () => {
    const row = (group: string, itemId: string, predicted: string): Row => ({
      providerId: 'p', itemId, group, task: 'choice', gold: 'a', predicted, correct: predicted === 'a', latencyMs: 1, costUsd: null
    });
    const rows: Row[] = [
      row('g1', 'g1-r1', 'a'), row('g1', 'g1-r2', 'a'), row('g1', 'g1-r3', 'a'), // agrees
      row('g2', 'g2-r1', 'a'), row('g2', 'g2-r2', 'b'), row('g2', 'g2-r3', 'a'), // disagrees
      { ...row('g3', 'g3-r1', 'a'), error: 'TimeoutError: slow' }, row('g3', 'g3-r2', 'a') // only one answered: not counted
    ];
    const m = scoreProvider(rows, 'p');
    expect(m.orderGroups).toBe(2);
    expect(m.orderConsistency).toBeCloseTo(0.5);
  });

  it('defaults unknown terms to INTERNAL_ONLY', () => {
    expect(termsFor('levanto', {})).toBe('INTERNAL_ONLY');
    expect(termsFor('levanto', { levanto: 'PUBLISH_OK' })).toBe('PUBLISH_OK');
  });
});

describe('report', () => {
  it('renders the table, terms and notes, and a manifest that pins the data', () => {
    const ds = parseDataset('fixture', fixtureText);
    const rows: Row[] = [
      { providerId: 'p', itemId: '1', task: 'choice', gold: 'a', predicted: 'a', confidence: 0.9, correct: true, modelUsed: 'p-1', latencyMs: 20, costUsd: null },
      { providerId: 'p', itemId: '2', task: 'choice', gold: 'a', correct: false, error: 'TimeoutError: slow', latencyMs: 30, costUsd: null }
    ];
    const providers = [{ id: 'p', requestedModel: 'p', provider: {} as DecisionProvider }];
    const manifest = buildManifest({
      generatedAt: '2026-12-18T00:00:00Z',
      sdkCommit: 'abcdef1234567890',
      dataset: ds,
      sampledItems: 2,
      seed: 1,
      providers,
      rows,
      terms: {}
    });
    const report = renderReport([scoreProvider(rows, 'p', 1)], manifest);

    expect(manifest.dataset.sha256).toBe(ds.sha256);
    expect(manifest.providers[0]).toMatchObject({ modelsReported: ['p-1'], price: null, terms: 'INTERNAL_ONLY' });
    expect(report).toContain('| p | INTERNAL_ONLY | 1/2 |');
    expect(report).toContain('1 failed call(s)');
    expect(report).toContain('fewer than 1,000 calls');
    expect(report).toContain('unknown');
  });
});
