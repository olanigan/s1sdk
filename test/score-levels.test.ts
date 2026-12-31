import { describe, it, expect, vi, afterEach } from 'vitest';
import { S1Client } from '../src/index.js';
import { score, JevProviderError } from '../src/types.js';
import { levelNumbers, toLevelNumbers } from '../src/providers/score.js';

afterEach(() => vi.unstubAllGlobals());

// The Jev wire shape: 0-based positions, with a legend.
const wire = (value: number, probabilities: Record<string, number>) => ({
  s: { type: 'score', score: value, confidence: 0.9, legend: { '0': 'x' }, probabilities }
});

describe('score level numbers', () => {
  it('reads numbers, numbered labels, and falls back to positions', () => {
    expect(levelNumbers([1, 2, 3])).toEqual([1, 2, 3]);
    expect(levelNumbers(['0', '1'])).toEqual([0, 1]);
    expect(levelNumbers(['Level 2: a', '3 - b', '4) c'])).toEqual([2, 3, 4]);
    expect(levelNumbers(['low', 'mid', 'high'])).toEqual([1, 2, 3]);
    expect(levelNumbers(['1-2 days', '3-5 days'])).toEqual([1, 2]);
  });

  it('shifts the score and rekeys the probabilities', () => {
    const out = toLevelNumbers('p', wire(3.55, { '3': 0.45, '4': 0.55 }), { s: score('q') });
    expect(out.s).toEqual({ type: 'score', score: 4.55, confidence: 0.9, probabilities: { '4': 0.45, '5': 0.55 } });
  });

  it('takes the expectation over uneven levels', () => {
    const out = toLevelNumbers('p', wire(1, { '0': 0.5, '2': 0.5 }), { s: score('q', [0, 1, 10]) });
    expect((out.s as any).score).toBe(5);
  });

  it('rejects a score outside the level positions', () => {
    expect(() => toLevelNumbers('p', wire(5, {}), { s: score('q') })).toThrow(JevProviderError);
  });

  for (const provider of ['openrouter', 'typesafe', 'ollama', 'homestead', 'cloudflare'] as const) {
    it(`applies to ${provider}`, async () => {
      const body = { answers: wire(4, { '4': 1 }) };
      const reply = provider === 'cloudflare' ? { success: true, result: body } : body;
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(reply))));
      const client = new S1Client({ provider, apiKey: 'k', cloudflareApiToken: 't', cloudflareAccountId: 'a' });
      const res = await client.decide({ state: 's', questions: { s: score('q') } });
      expect(res.answers.s.score).toBe(5);
      expect(res.answers.s.probabilities).toEqual({ '5': 1 });
    });
  }
});
