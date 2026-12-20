import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OpenRouterProvider,
  LevantoProvider,
  S1Client,
  JevPartialDecisionError,
  JevProviderError,
  choice,
  score,
  type JevQuestion
} from '../src/index.js';

/**
 * PR 1 contract: score criteria for OpenRouter, score normalization, the cost field,
 * injectable fetch, and partial results from a multi-call Levanto decision.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const here = path.dirname(fileURLToPath(import.meta.url));
const recorded = JSON.parse(
  readFileSync(path.join(here, 'fixtures/contracts/openrouter/score-success.json'), 'utf8')
);

const FRUSTRATION: Record<string, JevQuestion> = {
  frustration: score('How frustrated is the customer?', [1, 2, 3, 4, 5])
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function capturingFetch(reply: unknown) {
  const bodies: any[] = [];
  const fn = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')));
    return jsonResponse(reply);
  });
  return { fn: fn as unknown as typeof fetch & ReturnType<typeof vi.fn>, bodies };
}

describe('OpenRouter score criteria', () => {
  it('sends score criteria as strings, never numbers', async () => {
    const { fn, bodies } = capturingFetch({
      answers: { frustration: { type: 'score', score: 3, probabilities: {}, confidence: 1 } }
    });
    const provider = new OpenRouterProvider({ apiKey: 'test-key', fetch: fn });
    await provider.execute({ state: 'ticket', questions: FRUSTRATION });

    expect(bodies[0].questions.frustration.criteria).toEqual(['1', '2', '3', '4', '5']);
    // The SDK builder itself is unchanged: Cloudflare still receives numeric levels.
    expect(FRUSTRATION.frustration).toMatchObject({ levels: [1, 2, 3, 4, 5], criteria: [1, 2, 3, 4, 5] });
  });
});

describe('OpenRouter score normalization', () => {
  it('maps the recorded index-based score back onto the caller levels', async () => {
    const { fn } = capturingFetch({ model: recorded.model, answers: recorded.answers, usage: recorded.usage });
    const provider = new OpenRouterProvider({ apiKey: 'test-key', fetch: fn });
    const res = await provider.execute({ state: 'ticket', questions: FRUSTRATION });

    const answer = res.answers.frustration as any;
    // The raw reply reports 1.91, which is an index. The level-weighted mean is 2.92.
    expect(answer.score).toBeCloseTo(2.92, 2);
    expect(answer.probabilities).toEqual({
      '1': expect.any(Number),
      '2': expect.any(Number),
      '3': expect.any(Number),
      '4': expect.any(Number),
      '5': expect.any(Number)
    });
    expect(answer.probabilities['3']).toBeCloseTo(0.57, 2);
    expect(answer).not.toHaveProperty('legend');
  });

  it('exposes the reported USD cost on usage', async () => {
    const { fn } = capturingFetch({ model: recorded.model, answers: recorded.answers, usage: recorded.usage });
    const provider = new OpenRouterProvider({ apiKey: 'test-key', fetch: fn });
    const res = await provider.execute({ state: 'ticket', questions: FRUSTRATION });

    expect(res.usage?.cost).toBeCloseTo(0.00001806, 9);
    expect(res.usage?.inputTokens).toBe(430);
  });

  it('leaves the answer alone when a legend label is not a number', async () => {
    const reply = {
      answers: {
        frustration: {
          type: 'score',
          score: 1,
          legend: { '0': 'low', '1': 'high' },
          probabilities: { '0': 0.2, '1': 0.8 },
          confidence: 0.5
        }
      }
    };
    const { fn } = capturingFetch(reply);
    const provider = new OpenRouterProvider({ apiKey: 'test-key', fetch: fn });
    const res = await provider.execute({ state: 'ticket', questions: FRUSTRATION });

    expect((res.answers.frustration as any).score).toBe(1);
    expect((res.answers.frustration as any).legend).toEqual({ '0': 'low', '1': 'high' });
  });
});

describe('injectable fetch', () => {
  it('uses the injected fetch and never the global one', async () => {
    const globalSpy = vi.fn(async () => {
      throw new Error('global fetch must not be called');
    });
    vi.stubGlobal('fetch', globalSpy);
    const { fn } = capturingFetch({ answers: { frustration: { type: 'score', score: 2, probabilities: {}, confidence: 1 } } });

    const provider = new OpenRouterProvider({ apiKey: 'test-key', fetch: fn });
    await provider.execute({ state: 'ticket', questions: FRUSTRATION });

    expect(fn).toHaveBeenCalledTimes(1);
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it('passes fetch through S1Client to the hosted provider', async () => {
    const { fn } = capturingFetch({ model: recorded.model, answers: recorded.answers, usage: recorded.usage });
    const client = new S1Client({ provider: 'openrouter', apiKey: 'test-key', fetch: fn });
    const res = await client.decide({ state: 'ticket', questions: FRUSTRATION });

    expect(fn).toHaveBeenCalledTimes(1);
    expect(res.provider).toBe('openrouter');
  });
});

describe('Levanto partial results', () => {
  const MIXED = {
    tool: choice('Route the ticket', { shipping: 'shipping', refund: 'refund' }),
    frustration: score('How frustrated?', [1, 2, 3, 4, 5])
  };

  function levantoFetch(decideStatus: number) {
    return vi.fn(async (url: unknown) => {
      if (String(url).endsWith('/v1/systemone')) {
        return jsonResponse({
          model: 'levanto-sage-2.1',
          answers: { tool: { type: 'choice', choice: 'shipping', probabilities: { shipping: 0.9, refund: 0.1 }, confidence: 0.9 } },
          usage: { input_tokens: 100, output_tokens: 0 }
        });
      }
      if (decideStatus === 200) {
        return jsonResponse({
          id: 'frustration',
          kind: 'scale',
          result: { expectation: 3, probabilities: [{ level: 3, probability: 1 }], confidence: 0.7 },
          meta: { model: 'levanto-sage-2.1', usage: { input_tokens: 40, output_tokens: 0 } }
        });
      }
      return jsonResponse({ error: 'upstream' }, decideStatus);
    }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
  }

  it('returns completed answers and their usage when one call fails', async () => {
    const fn = levantoFetch(500);
    const provider = new LevantoProvider({ apiKey: 'test-key', fetch: fn });

    const err = await provider.execute({ state: 'ticket', questions: MIXED }).catch((e) => e);

    expect(err).toBeInstanceOf(JevPartialDecisionError);
    expect(err.code).toBe('JEV_PARTIAL_DECISION');
    expect(err.retryable).toBe(false);
    expect(err.failedQuestions).toEqual(['frustration']);
    expect(Object.keys(err.answers)).toEqual(['tool']);
    expect(err.answers.tool.choice).toBe('shipping');
    expect(err.usage.inputTokens).toBe(100);
    expect(err.cause).toBeInstanceOf(JevProviderError);
  });

  it('rethrows the original error when nothing completed', async () => {
    const fn = vi.fn(async () => jsonResponse({ error: 'down' }, 500)) as unknown as typeof fetch;
    const provider = new LevantoProvider({ apiKey: 'test-key', fetch: fn });

    const err = await provider.execute({ state: 'ticket', questions: MIXED }).catch((e) => e);

    expect(err).toBeInstanceOf(JevProviderError);
    expect(err).not.toBeInstanceOf(JevPartialDecisionError);
  });

  it('is not retried by the client, so completed calls are not billed twice', async () => {
    const fn = levantoFetch(500);
    const client = new S1Client({ provider: 'levanto', apiKey: 'test-key', fetch: fn, maxRetries: 2 });

    await expect(client.decide({ state: 'ticket', questions: MIXED })).rejects.toBeInstanceOf(JevPartialDecisionError);
    // One /v1/systemone call and one /decide call. No retry of either.
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('returns all answers and summed usage when every call succeeds', async () => {
    const fn = levantoFetch(200);
    const provider = new LevantoProvider({ apiKey: 'test-key', fetch: fn });
    const res = await provider.execute({ state: 'ticket', questions: MIXED });

    expect(Object.keys(res.answers).sort()).toEqual(['frustration', 'tool']);
    expect(res.usage?.inputTokens).toBe(140);
    expect(res.usage).not.toHaveProperty('cost');
  });
});
