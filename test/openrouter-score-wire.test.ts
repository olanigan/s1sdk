import { describe, it, expect, vi, afterEach } from 'vitest';
import { OpenRouterProvider, score, choice, noul, toWireQuestions } from '../src/index';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpenRouter wire format for score questions', () => {
  it('sends score criteria as strings, keeps levels numeric, and leaves other questions alone', () => {
    const q = {
      frustration: score('How frustrated is the customer?', [1, 2, 3, 4, 5]),
      tool: choice('Route it', { refund: 'Offer a refund', faq: 'Search the FAQ' }),
      urgent: noul('Is it urgent?'),
    };
    const wire = toWireQuestions(q) as any;
    expect(wire.frustration.criteria).toEqual(['1', '2', '3', '4', '5']);
    expect(wire.frustration.levels).toEqual([1, 2, 3, 4, 5]);
    expect(wire.tool).toBe(q.tool);
    expect(wire.urgent).toBe(q.urgent);
    // The caller's question object is not mutated.
    expect(q.frustration.criteria).toEqual([1, 2, 3, 4, 5]);
  });

  it('the request body that goes to OpenRouter carries string criteria', async () => {
    let sent: any;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify({
        answers: {
          frustration: { score: 3, confidence: 0.9, probabilities: { '1': 0.05, '2': 0.05, '3': 0.8, '4': 0.05, '5': 0.05 } },
        },
        usage: { input_tokens: 10, output_tokens: 2 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    const provider = new OpenRouterProvider('sk-or-test');
    await provider.execute({
      state: 'Where is my order?',
      questions: { frustration: score('How frustrated is the customer?', [1, 2, 3, 4, 5]) },
    } as any);

    expect(sent.questions.frustration.criteria).toEqual(['1', '2', '3', '4', '5']);
    expect(sent.questions.frustration.criteria.every((c: unknown) => typeof c === 'string')).toBe(true);
  });
});
