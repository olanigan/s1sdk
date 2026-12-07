import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  S1Client,
  TypeSafeProvider,
  choice,
  noul,
  score,
  JevProviderError,
  JevValidationError,
  type JevMiddleware
} from '../src/index.js';

/** Regression tests for the s1sdk review (issues #9 to #17). Each block names the issue it pins. */

afterEach(() => {
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function stubFetch(reply: () => Response) {
  const fn = vi.fn(async (_url: unknown, _init: unknown) => reply());
  vi.stubGlobal('fetch', fn);
  return fn;
}

const sentBody = (fn: ReturnType<typeof vi.fn>) => JSON.parse((fn.mock.calls[0][1] as RequestInit).body as string);

const ENVELOPE = {
  answers: { ok: { type: 'noul', noul: 0.9 } },
  usage: { input_tokens: 3, output_tokens: 1 }
};

describe('#9 token usage for object state', () => {
  it('estimates from the serialized object, not a flat 100, when the reply has no usage', async () => {
    stubFetch(() => json({ answers: { ok: { noul: 0.9 } } }));
    const provider = new TypeSafeProvider('k');
    const state = { text: 'x'.repeat(4000) };
    const res = await provider.execute({ state, questions: { ok: noul('?') } } as any);
    expect(res.usage?.inputTokens).toBe(Math.ceil(JSON.stringify(state).length / 4));
    expect(res.usage?.inputTokens).not.toBe(100);
  });

  it('keeps the string-state estimate unchanged', async () => {
    stubFetch(() => json({ answers: { ok: { noul: 0.9 } } }));
    const res = await new TypeSafeProvider('k').execute({ state: 'y'.repeat(400), questions: { ok: noul('?') } } as any);
    expect(res.usage?.inputTokens).toBe(100);
  });
});

describe('#10 reply validation', () => {
  it('throws a non-retryable provider error when answers are missing', async () => {
    stubFetch(() => json({ model: 'jev-1', usage: { input_tokens: 5 }, error_detail: 'oops' }));
    const err = await new TypeSafeProvider('k')
      .execute({ state: 'hi', questions: { ok: noul('?') } } as any)
      .catch((e) => e);
    expect(err).toBeInstanceOf(JevProviderError);
    expect(err.retryable).toBe(false);
    expect(err.status).toBe(502);
  });

  it('throws when a requested question has no answer', async () => {
    stubFetch(() => json({ answers: { a: { noul: 0.5 } } }));
    const questions = { a: noul('?'), b: noul('?') };
    await expect(new TypeSafeProvider('k').execute({ state: 'hi', questions } as any)).rejects.toBeInstanceOf(
      JevProviderError
    );
  });

  it('throws when an answer has the wrong shape for its type', async () => {
    stubFetch(() => json({ answers: { s: { type: 'score' } } }));
    await expect(
      new TypeSafeProvider('k').execute({ state: 'hi', questions: { s: score('?', ['a', 'b']) } } as any)
    ).rejects.toBeInstanceOf(JevProviderError);
  });

  it('accepts a bare answers object that carries every requested key', async () => {
    stubFetch(() => json({ ok: { type: 'noul', noul: 0.4 } }));
    const res = await new TypeSafeProvider('k').execute({ state: 'hi', questions: { ok: noul('?') } } as any);
    expect(res.answers.ok).toEqual({ type: 'noul', noul: 0.4 });
  });
});

describe('#11 question validation runs before any provider', () => {
  it('rejects choice criteria given as an array, without calling fetch', async () => {
    const fn = stubFetch(() => json(ENVELOPE));
    const client = new S1Client({ provider: 'typesafe', apiKey: 'k' } as any);
    await expect(
      client.decide({ state: 'hi', questions: { t: { type: 'choice', instructions: 'x', criteria: ['a', 'b'] } } } as any)
    ).rejects.toBeInstanceOf(JevValidationError);
    expect(fn).not.toHaveBeenCalled();
  });

  it('rejects an unknown question type', async () => {
    const client = new S1Client({ provider: 'typesafe', apiKey: 'k' } as any);
    await expect(
      client.decide({ state: 'hi', questions: { t: { type: 'essay', instructions: 'x' } } } as any)
    ).rejects.toBeInstanceOf(JevValidationError);
  });
});

describe('#12 and #15 wire format sent to Jev', () => {
  it('sends the exact body for noul, choice and score, in Jev order, with no duplicate levels key', async () => {
    const fn = stubFetch(() =>
      json({
        answers: {
          ok: { type: 'noul', noul: 0.9 },
          team: { type: 'choice', choice: 'a' },
          urgency: { type: 'score', score: 1 }
        }
      })
    );
    const questions = {
      ok: noul('Is it bad?', { true: 'Bad', false: '' }),
      team: choice('Which team?', { a: 'A', b: 'B' }),
      urgency: score('How urgent?', ['none', 'strong'])
    };
    await new TypeSafeProvider('k', undefined, 'jev-latest').execute({ state: 'hi', questions } as any);
    const expected =
      '{"model":"jev-latest","state":"hi","questions":{' +
      '"ok":{"instructions":"Is it bad?","type":"noul","criteria":{"true":"Bad"}},' +
      '"team":{"instructions":"Which team?","type":"choice","criteria":{"a":"A","b":"B"}},' +
      '"urgency":{"instructions":"How urgent?","type":"score","criteria":["none","strong"]}}}';
    expect((fn.mock.calls[0][1] as RequestInit).body).toBe(expected);
  });

  it('keeps helper objects in Jev key order (instructions, type, criteria)', () => {
    expect(Object.keys(noul('q', { true: 'T' }))).toEqual(['instructions', 'type', 'criteria']);
    expect(Object.keys(choice('q', { a: 'A' }))).toEqual(['instructions', 'type', 'criteria']);
  });
});

describe('#13 resolved model', () => {
  it('reports the model the provider ran in resolvedModel and modelUsed', async () => {
    stubFetch(() => json({ ...ENVELOPE, model: 'jev-1.14.0' }));
    const res = await new TypeSafeProvider('k', undefined, 'jev-latest').execute({
      state: 'hi',
      questions: { ok: noul('?') }
    } as any);
    expect(res.resolvedModel).toBe('jev-1.14.0');
    expect(res.modelUsed).toBe('jev-1.14.0');
  });

  it('falls back to the requested model when the reply omits one', async () => {
    stubFetch(() => json(ENVELOPE));
    const res = await new TypeSafeProvider('k', undefined, 'jev-latest').execute({
      state: 'hi',
      questions: { ok: noul('?') }
    } as any);
    expect(res.modelUsed).toBe('jev-latest');
    expect(res.resolvedModel).toBeUndefined();
  });
});

describe('#16 abort listener is added once per call and removed', () => {
  it('adds one listener across retries and removes it when the call ends', async () => {
    let calls = 0;
    stubFetch(() => {
      calls++;
      return calls < 3 ? json({ error: 'busy' }, 503) : json(ENVELOPE);
    });
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const client = new S1Client({ provider: 'typesafe', apiKey: 'k', maxRetries: 3, timeoutMs: 5000 } as any);
    await client.decide({ state: 'hi', questions: { ok: noul('?') } } as any, { abortSignal: controller.signal });
    expect(calls).toBe(3);
    expect(add.mock.calls.filter(([t]) => t === 'abort')).toHaveLength(1);
    expect(remove.mock.calls.filter(([t]) => t === 'abort')).toHaveLength(1);
  });

  it('still aborts an in-flight attempt when the caller aborts', async () => {
    stubFetch(
      (): Response => {
        throw new Error('never reached');
      }
    );
    const controller = new AbortController();
    controller.abort();
    const client = new S1Client({ provider: 'typesafe', apiKey: 'k' } as any);
    await expect(
      client.decide({ state: 'hi', questions: { ok: noul('?') } } as any, { abortSignal: controller.signal })
    ).rejects.toThrow(/aborted/);
  });
});

describe('#17 afterResponse is awaited', () => {
  it('finishes a slow afterResponse middleware before decide() resolves', async () => {
    stubFetch(() => json(ENVELOPE));
    let finished = false;
    const slow: JevMiddleware = {
      name: 'slow',
      afterResponse: async () => {
        await new Promise((r) => setTimeout(r, 30));
        finished = true;
      }
    } as any;
    const client = new S1Client({ provider: 'typesafe', apiKey: 'k', middlewares: [slow] } as any);
    await client.decide({ state: 'hi', questions: { ok: noul('?') } } as any);
    expect(finished).toBe(true);
  });
});
