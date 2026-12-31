/**
 * OpenAI Decisions API provider.
 *
 * Endpoint: POST https://api.openai.com/v1/decisions
 * Default model: gpt-6-luna (the only model the endpoint supports)
 *
 * The SDK shape is keyed by question name; OpenAI's is an ordered array of
 * named questions. `noul` is called `predicate` on the wire.
 */

import { JevProviderBase, type ProviderMetadata } from './base.js';
import { reportedUsage, resolvedModel } from './usage.js';
import { validateAnswers } from './reply.js';
import { toLevelNumbers } from './score.js';
import { clientHeader, parseRetryAfterMs, truncateErrorBody } from '../http.js';
import {
  type JevQuestion,
  type JevImageInput,
  type JevDecisionRequest,
  type JevDecisionResponse,
  type JevExecutionOptions,
  type InferJevAnswer,
  JevAuthenticationError,
  JevRateLimitError,
  JevTimeoutError,
  JevProviderError,
  JevValidationError
} from '../types.js';

export const OPENAI_DEFAULT_MODEL = 'gpt-6-luna';
const OPENAI_ENDPOINT = 'https://api.openai.com/v1/decisions';

export interface OpenAIConfig {
  readonly apiKey?: string;
  readonly endpoint?: string;
  readonly model?: string;
}

export function toOpenAIQuestions(questions: Record<string, JevQuestion>): unknown[] {
  return Object.entries(questions).map(([name, q]) => {
    switch (q.type) {
      case 'noul': {
        // predicate has no criteria field, so the true/false rubric travels in the instructions.
        const { true: yes, false: no } = q.criteria ?? {};
        const instructions = [q.instructions, yes && `True when: ${yes}`, no && `False when: ${no}`]
          .filter(Boolean)
          .join('\n');
        return { type: 'predicate', name, instructions };
      }
      case 'choice':
        return {
          type: 'choice',
          name,
          instructions: q.instructions,
          choices: Object.entries(q.criteria).map(([value, description]) => ({ value, description }))
        };
      case 'score':
        return {
          type: 'score',
          name,
          instructions: q.instructions,
          levels: (q.levels ?? q.criteria ?? []).map((level) => ({ label: String(level) }))
        };
      default:
        throw new JevValidationError(`OpenAI does not support the question type of "${name}".`);
    }
  });
}

/** Turns OpenAI's answers array into the SDK's keyed answers. */
export function fromOpenAIAnswers(data: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of Array.isArray(data?.answers) ? data.answers : []) {
    if (a?.type === 'refusal') {
      throw new JevProviderError(`OpenAI refused to answer question "${a.name}"`, 422, false);
    }
    const probabilities = Array.isArray(a?.probabilities)
      ? Object.fromEntries(a.probabilities.map((p: any) => [String(p.value), p.probability]))
      : undefined;

    if (a?.type === 'predicate') out[a.name] = { noul: a.probability };
    else if (a?.type === 'choice') {
      out[a.name] = { choice: String(a.choice), confidence: a.confidence, probabilities };
    } else if (a?.type === 'score') {
      // Score and probability keys are 0-based here; toLevelNumbers converts them.
      out[a.name] = { score: a.score, confidence: a.confidence, probabilities };
    }
  }
  return out;
}

function toImageUrl(image: JevImageInput): string {
  if (typeof image !== 'string') return `data:${image.content_type};base64,${image.base64}`;
  if (/^(data:|https?:\/\/)/.test(image)) return image;
  throw new JevValidationError('OpenAI images must be a data: URL, an http(s) URL, or {content_type, base64}.');
}

function toInput(state: unknown, images: readonly JevImageInput[] | undefined): unknown {
  const text = typeof state === 'string' ? state : JSON.stringify(state);
  if (!images?.length) return text;
  return [
    {
      role: 'user',
      content: [
        { type: 'input_text', text },
        ...images.map((image) => ({ type: 'input_image', image_url: toImageUrl(image) }))
      ]
    }
  ];
}

export class OpenAIProvider extends JevProviderBase {
  readonly name = 'OpenAI Decisions API';
  readonly providerId = 'openai';

  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly model: string;

  constructor(apiKeyOrConfig: string | OpenAIConfig = {}, endpoint?: string, model?: string) {
    super();
    const config =
      typeof apiKeyOrConfig === 'string' ? { apiKey: apiKeyOrConfig, endpoint, model } : apiKeyOrConfig;
    this.apiKey = config.apiKey || '';
    this.endpoint = config.endpoint || OPENAI_ENDPOINT;
    this.model = config.model || OPENAI_DEFAULT_MODEL;
  }

  public async execute<TState, TQuestions extends Record<string, JevQuestion>>(
    request: JevDecisionRequest<TState, TQuestions>,
    options?: JevExecutionOptions
  ): Promise<JevDecisionResponse<TQuestions>> {
    const startTime = performance.now();
    const requestedModel = request.model || options?.model || this.model;
    if (!this.apiKey) {
      throw new JevAuthenticationError(
        'OpenAI API key is missing. Set OPENAI_API_KEY or pass apiKey in the constructor.'
      );
    }

    const payload = {
      model: requestedModel,
      input: toInput(request.state, request.images),
      questions: toOpenAIQuestions(request.questions)
    };

    let res: Response;
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'X-Client': clientHeader('openai-rest')
        },
        body: JSON.stringify(payload),
        signal: options?.abortSignal
      });
    } catch (netErr: any) {
      if (netErr?.name === 'AbortError' || netErr?.code === 'ETIMEDOUT') {
        throw new JevTimeoutError(options?.timeoutMs ?? 10_000);
      }
      throw new JevProviderError(
        `OpenAI network dispatch failed: ${netErr?.message || String(netErr)}`,
        503,
        true,
        netErr instanceof Error ? netErr : undefined
      );
    }

    if (!res.ok) {
      const detail = truncateErrorBody(await res.text().catch(() => '')) || res.statusText;
      if (res.status === 401 || res.status === 403) {
        throw new JevAuthenticationError(`OpenAI unauthorized: ${detail}`, res.status);
      }
      if (res.status === 429) {
        throw new JevRateLimitError(
          `OpenAI rate limit exceeded: ${detail}`,
          parseRetryAfterMs(res.headers.get('retry-after'))
        );
      }
      if (res.status === 408 || res.status === 504) {
        throw new JevTimeoutError(options?.timeoutMs ?? 10_000);
      }
      throw new JevProviderError(`OpenAI Decisions API error [${res.status}]: ${detail}`, res.status, res.status >= 500);
    }

    let data: any;
    try {
      data = await res.json();
    } catch (parseErr: any) {
      throw new JevProviderError(
        `Failed to parse OpenAI response as JSON: ${parseErr?.message || String(parseErr)}`,
        res.status,
        false,
        parseErr instanceof Error ? parseErr : undefined
      );
    }

    const answers = toLevelNumbers(
      this.providerId,
      validateAnswers(this.providerId, { answers: fromOpenAIAnswers(data) }, request.questions),
      request.questions
    );
    const elapsed = Math.round(performance.now() - startTime);

    return {
      answers: answers as { [K in keyof TQuestions]: InferJevAnswer<TQuestions[K]> },
      latencyMs: elapsed,
      latency_ms: elapsed,
      providerUsed: this.providerId,
      provider: this.providerId,
      modelUsed: resolvedModel(data.model, requestedModel),
      requestedModel,
      isFallback: false,
      usage: reportedUsage(data.usage),
      timestamp: Date.now()
    };
  }

  public async isHealthy(): Promise<boolean> {
    return this.apiKey.length > 0;
  }

  public getMetadata(): ProviderMetadata {
    return {
      providerId: this.providerId,
      defaultModel: this.model,
      supportsLocalExecution: false,
      maxConcurrentRequests: 50
    };
  }
}
