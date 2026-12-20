import { describe, it, expect, vi, afterEach } from 'vitest';
import { LevantoProvider, LEVANTO_DEFAULT_MODEL } from '../src/providers/levanto.js';
import {
  noul,
  choice,
  score,
  JevAuthenticationError,
  JevRateLimitError,
  JevPartialDecisionError,
  JevProviderError,
  JevValidationError
} from '../src/types.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

// Real replies captured from the live Levanto API during the smoke checks.
const SYSTEMONE_REPLY = {
  model: 'levanto-sage-2.1',
  answers: {
    is_urgent: { type: 'noul', noul: 0.12064081232171482, confidence: 0.8793591876782851 },
    reason: {
      type: 'choice',
      choice: 'shipping',
      confidence: 0.5058577200140091,
      probabilities: { shipping: 0.5058577200140091, damage: 0.4315291899751534, other: 0.06261309001083755 }
    }
  },
  usage: { input_tokens: 247, output_tokens: 0 }
};

const DECIDE_REPLY = {
  id: 'priority_level',
  kind: 'scale',
  result: {
    expectation: 2.5567375846000817,
    probabilities: [
      { level: 1, probability: 0.058407827805025965 },
      { level: 2, probability: 0.3858477175466992 },
      { level: 3, probability: 0.49821479982972894 },
      { level: 4, probability: 0.05565835188025864 },
      { level: 5, probability: 0.0018713029382872216 }
    ],
    confidence: 0.3457429034493893
  },
  meta: {
    model: 'levanto-sage-2.1',
    latency_ms: 184.5,
    usage: { billed_input_tokens: 130, input_tokens: 130, output_tokens: 0 }
  }
};

const EXTRACT_REPLY = {
  values: { total: { amount: 540.0, currency: 'EUR' }, vendor: 'Nordlicht GmbH', due_date: null },
  results: {
    total: {
      value: { amount: 540.0, currency: 'EUR' },
      text: '540.00 EUR',
      start: 157,
      end: 167,
      probability: 0.9863,
      probabilities: [
        { value: { amount: 540.0, currency: 'EUR' }, text: '540.00 EUR', start: 157, end: 167, probability: 0.9863 },
        { value: null, probability: 0.0137 }
      ]
    },
    vendor: { value: 'Nordlicht GmbH', text: 'Nordlicht GmbH', start: 0, end: 14, probability: 0.97 },
    due_date: { value: null, probability: 0.8 }
  },
  meta: { model: 'levanto-sage-2', usage: { input_tokens: 265, output_tokens: 440 }, latency_ms: 127.3 }
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Routes each request by path, so one test can answer both decision routes. */
function stubRoutes(routes: Record<string, () => Response>) {
  const calls: Array<{ url: string; body: any }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push({ url, body: JSON.parse(String(init.body)) });
      const handler = routes[path];
      if (!handler) throw new Error(`unexpected path ${path}`);
      return handler();
    })
  );
  return calls;
}

const QUESTIONS = {
  is_urgent: noul('Is this urgent?', { true: 'Urgent', false: 'Not urgent' }),
  reason: choice('Complaint category', { shipping: 'Shipping delay', damage: 'Damaged item', other: 'Other' }),
  priority_level: score('How urgent is this support message?', [1, 2, 3, 4, 5])
};
const STATE = 'The package arrived two days late and the box was crushed.';

describe('LevantoProvider decisions', () => {
  it('sends noul and choice to /v1/systemone and score to /decide, with no levels key', async () => {
    const calls = stubRoutes({
      '/v1/systemone': () => json(SYSTEMONE_REPLY),
      '/decide': () => json(DECIDE_REPLY)
    });

    await new LevantoProvider('lv_test').execute({ state: STATE, questions: QUESTIONS });

    const systemOne = calls.find((c) => c.url.endsWith('/v1/systemone'))!;
    expect(Object.keys(systemOne.body.questions)).toEqual(['is_urgent', 'reason']);
    expect(systemOne.body.model).toBe(LEVANTO_DEFAULT_MODEL);

    const decide = calls.find((c) => c.url.endsWith('/decide'))!;
    expect(decide.body.model).toBeUndefined(); // /decide rejects a model field
    expect(decide.body.content).toBe(STATE);
    expect(decide.body.question).toEqual({
      id: 'priority_level',
      kind: 'scale',
      instructions: 'How urgent is this support message?',
      levels: [1, 2, 3, 4, 5].map((level) => ({ level, description: `Level ${level}` }))
    });
    expect(decide.body.question.levels).toHaveLength(5);
  });

  it('maps the scale result onto the SDK score answer', async () => {
    stubRoutes({
      '/v1/systemone': () => json(SYSTEMONE_REPLY),
      '/decide': () => json(DECIDE_REPLY)
    });

    const res = await new LevantoProvider('lv_test').execute({ state: STATE, questions: QUESTIONS });

    expect(res.answers.priority_level.score).toBe(2.5567375846000817);
    expect(res.answers.priority_level.confidence).toBe(0.3457429034493893);
    expect(res.answers.priority_level.probabilities).toEqual({
      '1': 0.058407827805025965,
      '2': 0.3858477175466992,
      '3': 0.49821479982972894,
      '4': 0.05565835188025864,
      '5': 0.0018713029382872216
    });
    expect(res.answers.is_urgent.noul).toBe(0.12064081232171482);
    expect(res.answers.reason.choice).toBe('shipping');
  });

  it('sums usage across calls and reports the model the replies ran', async () => {
    stubRoutes({
      '/v1/systemone': () => json(SYSTEMONE_REPLY),
      '/decide': () => json(DECIDE_REPLY)
    });

    const res = await new LevantoProvider('lv_test').execute({ state: STATE, questions: QUESTIONS });

    expect(res.usage).toEqual({ inputTokens: 377, outputTokens: 0, input_tokens: 377, output_tokens: 0 });
    expect(res.modelUsed).toBe('levanto-sage-2.1');
    expect(res.requestedModel).toBe(LEVANTO_DEFAULT_MODEL);
    expect(res.providerUsed).toBe('levanto');
  });

  it('skips the systemone call when there are no noul or choice questions', async () => {
    const calls = stubRoutes({ '/decide': () => json(DECIDE_REPLY) });

    const res = await new LevantoProvider('lv_test').execute({
      state: STATE,
      questions: { priority_level: QUESTIONS.priority_level }
    });

    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(['/decide']);
    expect(res.usage?.inputTokens).toBe(130);
  });

  it('accepts labelled levels, sends each label as its description, and keys probabilities by label', async () => {
    const calls = stubRoutes({ '/decide': () => json(DECIDE_REPLY) });
    const labels = [
      'Level 1: Routine inquiry',
      'Level 2: Minor account request',
      'Level 3: Normal support',
      'Level 4: High impact',
      'Level 5: Critical emergency'
    ];

    const res = await new LevantoProvider('lv_test').execute({
      state: STATE,
      questions: { priority_level: score('How urgent?', labels) }
    });

    expect(calls[0]!.body.question.levels).toEqual(
      labels.map((description, i) => ({ level: i + 1, description }))
    );
    expect(Object.keys(res.answers.priority_level.probabilities!)).toEqual(labels);
    expect(res.answers.priority_level.probabilities![labels[2]!]).toBe(0.49821479982972894);
  });

  it('rejects a label that does not start with its level number', async () => {
    const calls = stubRoutes({ '/decide': () => json(DECIDE_REPLY) });
    await expect(
      new LevantoProvider('lv_test').execute({
        state: STATE,
        questions: { s: score('Rate it', ['low', 'medium', 'high']) }
      })
    ).rejects.toBeInstanceOf(JevValidationError);
    expect(calls).toHaveLength(0);
  });

  it('rejects a reply that leaves a requested question unanswered', async () => {
    stubRoutes({
      '/v1/systemone': () => json({ ...SYSTEMONE_REPLY, answers: { is_urgent: SYSTEMONE_REPLY.answers.is_urgent } }),
      '/decide': () => json(DECIDE_REPLY)
    });

    const err = await new LevantoProvider('lv_test')
      .execute({ state: STATE, questions: QUESTIONS })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(JevProviderError);
    expect((err as JevProviderError).retryable).toBe(false);
    expect((err as Error).message).toContain('no answer for question "reason"');
  });

  it('rejects a score scale with non-integer or duplicate levels before calling the API', async () => {
    const calls = stubRoutes({ '/decide': () => json(DECIDE_REPLY) });
    const provider = new LevantoProvider('lv_test');

    await expect(
      provider.execute({ state: STATE, questions: { s: score('Rate it', ['low', 'high']) } })
    ).rejects.toBeInstanceOf(JevValidationError);
    await expect(
      provider.execute({ state: STATE, questions: { s: score('Rate it', [1, 1, 2]) } })
    ).rejects.toBeInstanceOf(JevValidationError);
    expect(calls).toHaveLength(0);
  });

  it('rejects images, which this adapter does not send yet', async () => {
    const calls = stubRoutes({});
    await expect(
      new LevantoProvider('lv_test').execute({
        state: STATE,
        questions: QUESTIONS,
        images: [{ url: 'https://example.invalid/a.png' } as any]
      })
    ).rejects.toBeInstanceOf(JevValidationError);
    expect(calls).toHaveLength(0);
  });

  it('throws JevAuthenticationError when the key is missing, before any call', async () => {
    const calls = stubRoutes({});
    await expect(new LevantoProvider('').execute({ state: STATE, questions: QUESTIONS })).rejects.toBeInstanceOf(
      JevAuthenticationError
    );
    expect(calls).toHaveLength(0);
  });

  it('maps HTTP 401 to auth and 429 to rate limit, as the cause of a partial decision', async () => {
    // One call fails while the other completes. The completed call was billed, so the error is a
    // JevPartialDecisionError; the HTTP failure is preserved as its cause.
    stubRoutes({ '/v1/systemone': () => json({ detail: 'bad key' }, 401), '/decide': () => json(DECIDE_REPLY) });
    const authErr = await new LevantoProvider('lv_test')
      .execute({ state: STATE, questions: QUESTIONS })
      .catch((e) => e);
    expect(authErr).toBeInstanceOf(JevPartialDecisionError);
    expect(authErr.cause).toBeInstanceOf(JevAuthenticationError);

    stubRoutes({ '/v1/systemone': () => json({ detail: 'slow' }, 429), '/decide': () => json(DECIDE_REPLY) });
    const rateErr = await new LevantoProvider('lv_test')
      .execute({ state: STATE, questions: QUESTIONS })
      .catch((e) => e);
    expect(rateErr).toBeInstanceOf(JevPartialDecisionError);
    expect(rateErr.cause).toBeInstanceOf(JevRateLimitError);
  });
});

describe('LevantoProvider extraction', () => {
  it('sends SDK field types as Levanto extract specs', async () => {
    const calls = stubRoutes({ '/v1/extract': () => json(EXTRACT_REPLY) });

    await new LevantoProvider('lv_test').extract({
      state: 'INVOICE 2026-117 ... Total due: 540.00 EUR',
      fields: {
        total: { type: 'number', integer: false, instructions: 'the amount payable' },
        vendor: { type: 'text', instructions: 'the company issuing the invoice' },
        due_date: { type: 'date' },
        products: { type: 'list', itemType: 'text', instructions: 'a product billed' }
      }
    });

    expect(calls[0]!.body.extract).toEqual({
      total: { type: 'decimal', definition: 'the amount payable' },
      vendor: 'the company issuing the invoice',
      due_date: { type: 'date' },
      products: ['a product billed']
    });
  });

  it('maps value, confidence, p_null and span from Levanto results, without inventing any', async () => {
    stubRoutes({ '/v1/extract': () => json(EXTRACT_REPLY) });

    const res = await new LevantoProvider('lv_test').extract({
      state: 'x',
      fields: { total: { type: 'number' }, vendor: { type: 'text' }, due_date: { type: 'date' } }
    });

    expect(res.answers.total).toEqual({
      value: { amount: 540.0, currency: 'EUR' },
      confidence: 0.9863,
      p_null: 0.0137,
      span: [157, 167]
    });
    expect(res.answers.vendor).toMatchObject({ value: 'Nordlicht GmbH', confidence: 0.97, span: [0, 14] });
    // A null value has no confidence, and its probability is reported as p_null.
    expect(res.answers.due_date.value).toBeNull();
    expect(res.answers.due_date.confidence).toBeUndefined();
    expect(res.answers.due_date.p_null).toBe(0.8);
    expect(res.modelUsed).toBe('levanto-sage-2');
    expect(res.usage).toMatchObject({ inputTokens: 265, outputTokens: 440 });
  });

  it('rejects estimate and forecast fields before calling the API', async () => {
    const calls = stubRoutes({ '/v1/extract': () => json(EXTRACT_REPLY) });
    await expect(
      new LevantoProvider('lv_test').extract({
        state: 'x',
        fields: { amount: { type: 'estimate', min: 0, max: 100 } }
      })
    ).rejects.toBeInstanceOf(JevValidationError);
    expect(calls).toHaveLength(0);
  });
});
