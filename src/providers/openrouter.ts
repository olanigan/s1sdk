/**
 * Jev System-1 Decision Client: OpenRouter Decisions API Provider
 * Specification: SPEC-001-jev-sdk-core-client.md (Section 3.2 #3)
 *
 * Endpoint: POST https://openrouter.ai/api/alpha/decisions
 * Default Model: typesafe/jev-latest
 */

import { JevProviderBase, type ProviderMetadata } from './base.js';
import { JevValidationError } from '../types.js';
import { isS1Content, normalizeMedia, type S1ContentPart, type NormalizedMedia } from '../media.js';
import { assertCapabilities } from '../capabilities.js';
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
}

/** Audio formats accepted by the OpenRouter decisions guide. Anything else throws. */
const OPENROUTER_AUDIO_FORMATS = ['wav', 'mp3', 'mpeg', 'm4a', 'mp4', 'aac', 'aiff', 'aif', 'flac', 'ogg', 'opus', 'webm'];

export type OpenRouterStateItem =
  | string
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'input_audio'; input_audio: { data: string; format: string } }
  | { type: 'video_url'; video_url: { url: string } }
  | { type: 'file'; file: { file_data: string } };

/** Maps normalized media to the OpenRouter `state` item documented for its kind. */
export function toOpenRouterItem(media: NormalizedMedia): OpenRouterStateItem {
  if (media.url !== undefined) {
    throw new JevValidationError('OpenRouter decisions require inline data, not a URL');
  }
  const b64 = media.base64 as string;
  const dataUrl = `data:${media.mimeType};base64,${b64}`;
  switch (media.kind) {
    case 'image':
      return { type: 'image_url', image_url: { url: dataUrl } };
    case 'video':
      return { type: 'video_url', video_url: { url: dataUrl } };
    case 'file':
      return { type: 'file', file: { file_data: dataUrl } };
    case 'audio': {
      const subtype = (media.mimeType.split('/')[1] ?? '').replace(/^x-/, '');
      const format = subtype === 'mpeg' ? 'mp3' : subtype;
      if (!OPENROUTER_AUDIO_FORMATS.includes(format)) {
        throw new JevValidationError(
          `audio format "${format}" is not accepted by OpenRouter decisions (allowed: ${OPENROUTER_AUDIO_FORMATS.join(', ')})`
        );
      }
      return { type: 'input_audio', input_audio: { data: b64, format } };
    }
  }
}

/** Builds the top-level `state` array for a content() request and checks capabilities first. */
export function buildOpenRouterState(
  model: string,
  parts: readonly S1ContentPart[]
): OpenRouterStateItem[] {
  const media: NormalizedMedia[] = [];
  const items: OpenRouterStateItem[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text.trim() === '') {
        throw new JevValidationError('content() text part cannot be empty');
      }
      items.push(part.text);
    } else {
      const norm = normalizeMedia(part);
      media.push(norm);
      items.push(toOpenRouterItem(norm));
    }
  }
  if (items.length === 0) {
    throw new JevValidationError('OpenRouter decisions state cannot be empty');
  }
  assertCapabilities(model, media);
  return items;
}

export class OpenRouterProvider extends JevProviderBase {
  readonly name = 'OpenRouter Decisions API';
  readonly providerId = 'openrouter';

  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly model: string;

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
      state: isS1Content(request.state)
        ? buildOpenRouterState(effectiveModel, request.state.parts)
        : request.state,
      questions: request.questions
    };

    const signal = options?.abortSignal;
    let res: Response;
    try {
      res = await fetch(this.endpoint, {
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
      maxConcurrentRequests: 250
    };
  }
}
