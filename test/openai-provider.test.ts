import { describe, it, expect, vi, afterEach } from 'vitest';
import { OpenAIProvider } from '../src/providers/openai.js';
import { S1Client } from '../src/index.js';
import { noul, choice, score, JevProviderError, JevRateLimitError, JevAuthenticationError } from '../src/types.js';
import { resolveProvider } from '../examples/shared/provider.js';

afterEach(() => vi.unstubAllGlobals());

const questions = {
  urgent: noul('Urgent?', { true: 'needs action today' }),
  team: choice('Which team?', { billing: 'Charges', tech: 'Bugs' }),
  sev: score('How severe?', [1, 2, 3])
};

// Shape captured from a live /v1/decisions call.
const REPLY = {
  model: 'gpt-6-luna',
  answers: [
    { type: 'predicate', name: 'urgent', probability: 0.77 },
    { type: 'choice', name: 'team', choice: 'billing', confidence: 1,
      probabilities: [{ value: 'billing', probability: 1 }, { value: 'tech', probability: 0 }] },
    { type: 'score', name: 'sev', score: 1.25, confidence: 0.35,
      probabilities: [{ value: 0, label: '1', probability: 0.09 }, { value: 1, label: '2', probability: 0.57 },
        { value: 2, label: '3', probability: 0.34 }] }
  ],
  usage: { input_tokens: 372, output_tokens: 0 }
};

const stub = (body: unknown, status = 200) => {
  const fn = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'retry-after': '2' } }));
  vi.stubGlobal('fetch', fn);
  return fn;
};

describe('OpenAIProvider', () => {
  it('translates the request and the reply', async () => {
    const fetchFn = stub(REPLY);
    const res = await new S1Client({ provider: 'openai', apiKey: 'sk-test' }).decide({ state: { a: 1 }, questions });
    const sent = JSON.parse((fetchFn.mock.calls[0] as any)[1].body);
    expect(sent.input).toBe('{"a":1}');
    expect(sent.questions[0]).toEqual({ type: 'predicate', name: 'urgent', instructions: 'Urgent?\nTrue when: needs action today' });
    expect(sent.questions[2].levels).toEqual([{ label: '1' }, { label: '2' }, { label: '3' }]);
    expect(res.answers.urgent.noul).toBe(0.77);
    expect(res.answers.team.probabilities).toEqual({ billing: 1, tech: 0 });
    expect(res.answers.sev.score).toBe(2.25);
    expect(res.answers.sev.probabilities).toEqual({ '1': 0.09, '2': 0.57, '3': 0.34 });
    expect(res.usage?.inputTokens).toBe(372);
  });

  it('sends images as input parts', async () => {
    const fetchFn = stub(REPLY);
    await new OpenAIProvider('sk-test').execute({ state: 's', questions, images: [{ content_type: 'image/png', base64: 'AA==' }] });
    const sent = JSON.parse((fetchFn.mock.calls[0] as any)[1].body);
    expect(sent.input[0].content[1].image_url).toBe('data:image/png;base64,AA==');
  });

  it('raises on a refusal, a 429 and a missing key', async () => {
    stub({ answers: [{ type: 'refusal', name: 'urgent' }] });
    await expect(new OpenAIProvider('k').execute({ state: 's', questions })).rejects.toBeInstanceOf(JevProviderError);
    stub({}, 429);
    await expect(new OpenAIProvider('k').execute({ state: 's', questions })).rejects.toBeInstanceOf(JevRateLimitError);
    await expect(new OpenAIProvider().execute({ state: 's', questions })).rejects.toBeInstanceOf(JevAuthenticationError);
  });

  it('is picked by the resolver only when asked for', async () => {
    const env = { OPENAI_API_KEY: 'sk-test', S1_SKIP_PROBE: '1' };
    expect((await resolveProvider({ env })).provider).not.toBe('openai');
    expect((await resolveProvider({ env: { ...env, S1_PROVIDER: 'openai' } })).provider).toBe('openai');
  });
});
