/**
 * Jev System-1 Decision Client: OpenRouter Decisions API Provider
 * Specification: SPEC-001-jev-sdk-core-client.md (Section 3.2 #3)
 *
 * Endpoint: POST https://openrouter.ai/api/alpha/decisions
 * Default Model: typesafe/jev-latest
 */

import { JevProviderBase, type ProviderMetadata } from './base.js';
import { reportedUsage, resolvedModel } from './usage.js';
import { validateAnswers } from './reply.js';
import {
  type JevQuestion,
  type JevDecisionRequest,
  type JevDecisionResponse,
  type JevExecutionOptions,
  type InferJevAnswer,
  JevAuthenticationError,
  JevRateLimitError,
  JevTimeoutError,
  JevProviderError
} from '../types.js';

export interface OpenRouterConfig {
  readonly apiKey?: string;
  readonly endpoint?: string;
  readonly model?: string;
  /** Transport override, for tests and for callers that wrap fetch. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

export class OpenRouterProvider extends JevProviderBase {
  readonly name = 'OpenRouter Decisions API';
  readonly providerId = 'openrouter';

  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly model: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(apiKeyOrConfig: string | OpenRouterConfig, endpoint?: string, model?: string) {
    super();
    if (typeof apiKeyOrConfig === 'string') {
      this.apiKey = apiKeyOrConfig;
      this.endpoint = endpoint || 'https://openrouter.ai/api/alpha/decisions';
      this.model = model || 'typesafe/jev-1.13';
    } else {
      this.apiKey = apiKeyOrConfig.apiKey || '';
      this.endpoint = apiKeyOrConfig.endpoint || 'https://openrouter.ai/api/alpha/decisions';
      this.model = apiKeyOrConfig.model || 'typesafe/jev-1.13';
      this.fetchImpl = apiKeyOrConfig.fetch;
    }
  }

  public async execute<TState, TQuestions extends Record<string, JevQuestion>>(
    request: JevDecisionRequest<TState, TQuestions>,
    options?: JevExecutionOptions
  ): Promise<JevDecisionResponse<TQuestions>> {
    const startTime = performance.now();
    const effectiveModel = request.model || options?.model || this.model;

    if (!this.apiKey) {
      throw new JevAuthenticationError(
        'OpenRouter API key is missing. Set OPENROUTER_API_KEY or pass apiKey in constructor.'
      );
    }

    const payload = {
      model: effectiveModel,
      state: request.state,
      questions: toOpenRouterQuestions(request.questions)
    };

    const signal = options?.abortSignal;
    let res: Response;
    try {
      res = await (this.fetchImpl ?? fetch)(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://github.com/olanigan/s1sdk',
          'X-Title': 's1sdk'
        },
        body: JSON.stringify(payload),
        signal
      });
    } catch (netErr: any) {
      if (netErr?.name === 'AbortError' || netErr?.code === 'ETIMEDOUT') {
        throw new JevTimeoutError(options?.timeoutMs ?? 10_000);
      }
      throw new JevProviderError(
        `OpenRouter network dispatch failed: ${netErr?.message || String(netErr)}`,
        503,
        true,
        netErr instanceof Error ? netErr : undefined
      );
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const sanitizedErr = errText.length > 500 ? `${errText.slice(0, 500)}... (truncated)` : errText;
      if (res.status === 401 || res.status === 403) {
        throw new JevAuthenticationError(`OpenRouter unauthorized: ${sanitizedErr || res.statusText}`, res.status);
      }
      if (res.status === 429) {
        const retryAfterHeader = res.headers.get('retry-after');
        const retryAfterMs = retryAfterHeader ? parseInt(retryAfterHeader, 10) * 1000 : undefined;
        throw new JevRateLimitError(`OpenRouter rate limit exceeded: ${sanitizedErr || res.statusText}`, retryAfterMs);
      }
      if (res.status === 408 || res.status === 504) {
        throw new JevTimeoutError(options?.timeoutMs ?? 10_000);
      }
      throw new JevProviderError(
        `OpenRouter Decisions API error [${res.status}]: ${sanitizedErr || res.statusText}`,
        res.status,
        res.status >= 500
      );
    }

    let data: any;
    try {
      data = await res.json();
    } catch (parseErr: any) {
      throw new JevProviderError(
        `Failed to parse OpenRouter response as JSON: ${parseErr?.message || String(parseErr)}`,
        res.status,
        res.status >= 500,
        parseErr instanceof Error ? parseErr : undefined
      );
    }
    const elapsed = Math.round(performance.now() - startTime);

    const rawAnswers = validateAnswers(
      this.providerId,
      { ...data, answers: normalizeScoreAnswers(data?.answers, request.questions) },
      request.questions
    );

    return {
      answers: rawAnswers as { [K in keyof TQuestions]: InferJevAnswer<TQuestions[K]> },
      latencyMs: data.latency_ms || elapsed,
      latency_ms: data.latency_ms || elapsed,
      providerUsed: this.providerId,
      provider: this.providerId,
      modelUsed: resolvedModel(data.model, effectiveModel),
      requestedModel: effectiveModel,
      isFallback: false,
      usage: reportedUsage(data.usage),
      timestamp: Date.now()
    };
  }

  /** Ergonomic alias matching existing codebase calls */
  public async decide<TState, TQuestions extends Record<string, JevQuestion>>(
    request: JevDecisionRequest<TState, TQuestions>
  ): Promise<JevDecisionResponse<TQuestions>> {
    return this.execute(request);
  }

  public async isHealthy(): Promise<boolean> {
    return Boolean(this.apiKey && this.apiKey.length > 0);
  }

  public getMetadata(): ProviderMetadata {
    return {
      providerId: this.providerId,
      defaultModel: this.model,
      supportsLocalExecution: false,
      maxConcurrentRequests: 250
    };
  }
}

/**
 * OpenRouter rejects numeric score criteria with HTTP 400, so the level labels are sent as strings.
 * The SDK's score() builder keeps numeric levels, which Cloudflare requires; the conversion stays here.
 */
function toOpenRouterQuestions(questions: Record<string, JevQuestion>): Record<string, JevQuestion> {
  return Object.fromEntries(
    Object.entries(questions).map(([key, q]) => [
      key,
      q.type === 'score' ? { ...q, criteria: (q.criteria ?? q.levels ?? []).map(String) } : q
    ])
  );
}

/**
 * OpenRouter reports a score as 0-based legend indices, so its `score` is an index: 1.91 for a reply
 * centred on level 3. Re-express it in the caller's levels as the probability-weighted mean of the
 * legend labels, and key the probabilities by those labels, as Levanto does. A legend label that is
 * not a number leaves the answer untouched, because there is no level to map to.
 */
function normalizeScoreAnswers(answers: unknown, questions: Record<string, JevQuestion>): unknown {
  if (!answers || typeof answers !== 'object') return answers;
  const out: Record<string, unknown> = { ...(answers as Record<string, unknown>) };
  for (const [key, question] of Object.entries(questions)) {
    if (question.type !== 'score') continue;
    const answer = out[key] as Record<string, any> | undefined;
    if (!answer || typeof answer !== 'object' || !answer.legend || !answer.probabilities) continue;

    const probabilities: Record<string, number> = {};
    let expectation = 0;
    let mappable = true;
    for (const [index, p] of Object.entries(answer.probabilities as Record<string, unknown>)) {
      const label = (answer.legend as Record<string, unknown>)[index];
      const level = typeof label === 'string' ? Number(label) : Number.NaN;
      if (!Number.isFinite(level) || typeof p !== 'number') {
        mappable = false;
        break;
      }
      probabilities[String(label)] = p;
      expectation += level * p;
    }
    if (!mappable) continue;

    const rest: Record<string, unknown> = { ...answer };
    delete rest.legend;
    out[key] = { ...rest, score: expectation, probabilities };
  }
  return out;
}
