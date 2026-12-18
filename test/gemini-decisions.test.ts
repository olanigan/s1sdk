import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  GeminiDecisionsProvider,
  toGeminiQuestion,
  fromGeminiAnswer,
  chunkKeys,
  stateToInput,
  GEMINI_DECISIONS_ENDPOINT,
  GEMINI_DECISIONS_MAX_QUESTIONS
} from '../src/providers/gemini-decisions.js';
import {
  JevAuthenticationError,
  JevRateLimitError,
  JevValidationError
} from '../src/types.js';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('toGeminiQuestion', () => {
  it('maps noul with and without criteria', () => {
    expect(toGeminiQuestion('is_urgent', { type: 'noul', instructions: 'Is it urgent?' })).toEqual({
      type: 'noul',
      instructions: 'Is it urgent?'
    });
    expect(
      toGeminiQuestion('is_urgent', {
        type: 'noul',
        instructions: 'Is it urgent?',
        criteria: { true: 'customer blocked', false: 'routine' }
      })
    ).toEqual({
      type: 'noul',
      instructions: 'Is it urgent?',
      criteria: { true: 'customer blocked', false: 'routine' }
    });
  });

  it('maps choice criteria as option key to description', () => {
    expect(
      toGeminiQuestion('dept', {
        type: 'choice',
        instructions: 'Route to?',
        criteria: { billing: 'invoices', tech: 'bugs' }
      })
    ).toEqual({ type: 'choice', instructions: 'Route to?', criteria: { billing: 'invoices', tech: 'bugs' } });
  });

  it('maps score levels, preferring levels over criteria, as strings', () => {
    expect(
      toGeminiQuestion('priority', { type: 'score', instructions: 'Rate', levels: [1, 2, 3] })
    ).toEqual({ type: 'score', instructions: 'Rate', criteria: ['1', '2', '3'] });
  });

  it('rejects a choice with fewer than 2 options', () => {
    expect(() =>
      toGeminiQuestion('dept', { type: 'choice', instructions: 'x', criteria: { only: 'one' } })
    ).toThrow(JevValidationError);
  });

  it('rejects a choice with more than 255 options', () => {
    const criteria: Record<string, string> = {};
    for (let i = 0; i < 256; i++) criteria[`opt_${i}`] = 'd';
    expect(() => toGeminiQuestion('dept', { type: 'choice', instructions: 'x', criteria })).toThrow(
      /2\.\.255 options, got 256/
    );
  });

  it('rejects an option key longer than 128 characters', () => {
    const longKey = 'k'.repeat(129);
    expect(() =>
      toGeminiQuestion('dept', { type: 'choice', instructions: 'x', criteria: { [longKey]: 'a', b: 'b' } })
    ).toThrow(/128 characters/);
  });

  it('rejects a question key longer than 64 characters', () => {
    expect(() => toGeminiQuestion('q'.repeat(65), { type: 'noul', instructions: 'x' })).toThrow(/64 characters/);
  });

  it('rejects empty instructions', () => {
    expect(() => toGeminiQuestion('q', { type: 'noul', instructions: '   ' })).toThrow(JevValidationError);
  });

  it('rejects a score with fewer than 2 levels', () => {
    expect(() => toGeminiQuestion('p', { type: 'score', instructions: 'x', levels: [1] })).toThrow(
      /2\.\.255 levels/
    );
  });
});

describe('fromGeminiAnswer', () => {
  it('maps noul to { noul }', () => {
    expect(fromGeminiAnswer({ type: 'noul', noul: 0.92, confidence: 0.9 })).toEqual({ noul: 0.92 });
  });

  it('maps choice to { choice, confidence, probabilities }', () => {
    expect(
      fromGeminiAnswer({
        type: 'choice',
        choice: 'billing',
        probabilities: { billing: 0.8, tech: 0.2 },
        confidence: 0.8
      })
    ).toEqual({ choice: 'billing', confidence: 0.8, probabilities: { billing: 0.8, tech: 0.2 } });
  });

  it('maps score to { score, confidence, probabilities }', () => {
    expect(
      fromGeminiAnswer({ type: 'score', score: 4.2, legend: {}, probabilities: { 4: 0.6 }, confidence: 0.7 })
    ).toEqual({ score: 4.2, confidence: 0.7, probabilities: { 4: 0.6 } });
  });

  it('throws on an unknown answer type', () => {
    expect(() => fromGeminiAnswer({ type: 'essay', text: 'hi' })).toThrow(/unknown answer type/);
  });
});

describe('chunkKeys and stateToInput', () => {
  it('splits at the 1000-question cap', () => {
    const keys = Array.from({ length: 2500 }, (_, i) => `q${i}`);
    const chunks = chunkKeys(keys);
    expect(chunks.map((c) => c.length)).toEqual([1000, 1000, 500]);
    expect(GEMINI_DECISIONS_MAX_QUESTIONS).toBe(1000);
  });

  it('passes strings through and serializes objects', () => {
    expect(stateToInput('hello')).toBe('hello');
    expect(stateToInput({ a: 1 })).toBe('{"a":1}');
  });
});

describe('GeminiDecisionsProvider.execute', () => {
  const okAnswer = { type: 'noul', noul: 0.5, confidence: 0.5 };

  function stubFetch(handler: (body: any, init: RequestInit) => Response) {
    const spy = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      return handler(JSON.parse(String(init?.body)), init as RequestInit);
    });
    globalThis.fetch = spy as unknown as typeof fetch;
    return spy;
  }

  it('sends the documented body and the x-goog-api-key header', async () => {
    const spy = stubFetch((body) => {
      const answers: Record<string, unknown> = {};
      for (const k of Object.keys(body.questions)) answers[k] = okAnswer;
      return new Response(
        JSON.stringify({ answers, usage: { total_input_tokens: 12, total_output_tokens: 0 } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const provider = new GeminiDecisionsProvider({ apiKey: 'test-key' });
    const res = await provider.execute({
      state: 'Customer cannot log in',
      questions: { is_urgent: { type: 'noul', instructions: 'Is it urgent?' } }
    } as any);

    expect(spy).toHaveBeenCalledTimes(1);
    const [url, init] = spy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(GEMINI_DECISIONS_ENDPOINT);
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('test-key');
    const sent = JSON.parse(String(init.body));
    expect(sent).toEqual({
      model: 'gemini-decision-2',
      input: 'Customer cannot log in',
      questions: { is_urgent: { type: 'noul', instructions: 'Is it urgent?' } }
    });
    expect(res.answers.is_urgent).toEqual({ noul: 0.5 });
    expect(res.usage?.outputTokens).toBe(0);
    expect(res.usage?.inputTokens).toBe(12);
    expect(res.modelUsed).toBe('gemini-decision-2');
  });

  it('chunks 2500 questions into three calls and merges the answers', async () => {
    const spy = stubFetch((body) => {
      const answers: Record<string, unknown> = {};
      for (const k of Object.keys(body.questions)) answers[k] = okAnswer;
      return new Response(JSON.stringify({ answers, usage: { total_input_tokens: 5, total_output_tokens: 0 } }), {
        status: 200
      });
    });

    const questions: Record<string, any> = {};
    for (let i = 0; i < 2500; i++) questions[`q${i}`] = { type: 'noul', instructions: 'x' };

    const res = await new GeminiDecisionsProvider({ apiKey: 'k' }).execute({ state: 'in', questions } as any);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(Object.keys(res.answers)).toHaveLength(2500);
    expect(res.usage?.inputTokens).toBe(15);
  });

  it('refuses to call the network without a key', async () => {
    const spy = stubFetch(() => new Response('{}', { status: 200 }));
    await expect(
      new GeminiDecisionsProvider({ apiKey: '' }).execute({
        state: 'x',
        questions: { q: { type: 'noul', instructions: 'x' } }
      } as any)
    ).rejects.toBeInstanceOf(JevAuthenticationError);
    expect(spy).not.toHaveBeenCalled();
  });

  it('validates every question before any network call', async () => {
    const spy = stubFetch(() => new Response('{}', { status: 200 }));
    await expect(
      new GeminiDecisionsProvider({ apiKey: 'k' }).execute({
        state: 'x',
        questions: {
          ok: { type: 'noul', instructions: 'fine' },
          bad: { type: 'choice', instructions: 'x', criteria: { only: 'one' } }
        }
      } as any)
    ).rejects.toBeInstanceOf(JevValidationError);
    expect(spy).not.toHaveBeenCalled();
  });

  it('maps 401 to JevAuthenticationError and 429 to JevRateLimitError', async () => {
    stubFetch(() => new Response('bad key', { status: 401 }));
    await expect(
      new GeminiDecisionsProvider({ apiKey: 'k' }).execute({
        state: 'x',
        questions: { q: { type: 'noul', instructions: 'x' } }
      } as any)
    ).rejects.toBeInstanceOf(JevAuthenticationError);

    stubFetch(() => new Response('slow down', { status: 429, headers: { 'retry-after': '2' } }));
    await expect(
      new GeminiDecisionsProvider({ apiKey: 'k' }).execute({
        state: 'x',
        questions: { q: { type: 'noul', instructions: 'x' } }
      } as any)
    ).rejects.toBeInstanceOf(JevRateLimitError);
  });

  it('reports metadata with the gemini-decision-2 default', () => {
    const meta = new GeminiDecisionsProvider({ apiKey: 'k' }).getMetadata();
    expect(meta.providerId).toBe('gemini');
    expect(meta.defaultModel).toBe('gemini-decision-2');
    expect(meta.supportsLocalExecution).toBe(false);
  });
});
