/**
 * Jev System-1 Decision Client: TypeSafe AI Provider
 * Specification: SPEC-001-jev-sdk-core-client.md (Section 3.2 #2)
 *
 * Endpoint: POST https://api.typesafe.ai/v1/systemone
 * Default Model: jev-1
 */

import { JevProviderBase, type ProviderMetadata } from './base.js';
import { reportedUsage, resolvedModel } from './usage.js';
import { validateAnswers } from './reply.js';
import { clientHeader } from '../http.js';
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

export interface TypeSafeConfig {
  readonly apiKey?: string;
  readonly endpoint?: string;
  readonly model?: string;
  /** Transport override, for tests and for callers that wrap fetch. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

export class TypeSafeProvider extends JevProviderBase {
  readonly name = 'TypeSafe AI REST Provider';
  readonly providerId = 'typesafe';

  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly model: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(apiKeyOrConfig: string | TypeSafeConfig, endpoint?: string, model?: string) {
    super();
    if (typeof apiKeyOrConfig === 'string') {
      this.apiKey = apiKeyOrConfig;
      this.endpoint = endpoint || 'https://api.typesafe.ai/v1/systemone';
      this.model = model || 'jev-latest';
    } else {
      this.apiKey = apiKeyOrConfig.apiKey || '';
      this.endpoint = apiKeyOrConfig.endpoint || 'https://api.typesafe.ai/v1/systemone';
      this.model = apiKeyOrConfig.model || 'jev-latest';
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
        'TypeSafe API key is missing. Set TYPESAFE_API_KEY or pass apiKey in constructor.'
      );
    }

    const payload = {
      model: effectiveModel,
      state: request.state,
      questions: request.questions
    };

    const signal = options?.abortSignal;
    let res: Response;
    try {
      res = await (this.fetchImpl ?? fetch)(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'X-Client': clientHeader('typesafe-rest')
        },
        body: JSON.stringify(payload),
        signal
      });
    } catch (netErr: any) {
      if (netErr?.name === 'AbortError' || netErr?.code === 'ETIMEDOUT') {
        throw new JevTimeoutError(options?.timeoutMs ?? 10_000);
      }
      throw new JevProviderError(
        `TypeSafe API network dispatch failed: ${netErr?.message || String(netErr)}`,
        503,
        true,
        netErr instanceof Error ? netErr : undefined
      );
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const sanitizedErr = errText.length > 500 ? `${errText.slice(0, 500)}... (truncated)` : errText;
      if (res.status === 401 || res.status === 403) {
        throw new JevAuthenticationError(`TypeSafe unauthorized: ${sanitizedErr || res.statusText}`, res.status);
      }
      if (res.status === 429) {
        const retryAfterHeader = res.headers.get('retry-after');
        const retryAfterMs = retryAfterHeader ? parseInt(retryAfterHeader, 10) * 1000 : undefined;
        throw new JevRateLimitError(`TypeSafe rate limit exceeded: ${sanitizedErr || res.statusText}`, retryAfterMs);
      }
      if (res.status === 408 || res.status === 504) {
        throw new JevTimeoutError(options?.timeoutMs ?? 10_000);
      }
      throw new JevProviderError(
        `TypeSafe API error [${res.status}]: ${sanitizedErr || res.statusText}`,
        res.status,
        res.status >= 500
      );
    }

    let data: any;
    try {
      data = await res.json();
    } catch (parseErr: any) {
      throw new JevProviderError(
        `Failed to parse TypeSafe response as JSON: ${parseErr?.message || String(parseErr)}`,
        res.status,
        res.status >= 500,
        parseErr instanceof Error ? parseErr : undefined
      );
    }
    const elapsed = Math.round(performance.now() - startTime);

    const rawAnswers = validateAnswers(this.providerId, data, request.questions);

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
      maxConcurrentRequests: 500
    };
  }
}
