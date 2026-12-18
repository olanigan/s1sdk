/**
 * Jev System-1 Decision Client: Gemini Decisions API Provider
 *
 * Endpoint: POST https://generativelanguage.googleapis.com/v1beta/decisions
 * Auth:     header `x-goog-api-key`
 * Models:   gemini-decision-2 (default, latest), gemini-decision-1 (older)
 *
 * Zero output tokens: the model returns calibrated probabilities, not text.
 * Limits enforced here before any network call:
 *   - 1..1000 questions per request (larger sets are chunked into several calls)
 *   - 2..255 choice options and 2..255 score levels
 *   - question key <= 64 chars, option key <= 128 chars
 */

import { JevProviderBase, type ProviderMetadata } from './base.js';
import {
  isS1Content,
  normalizeMedia,
  type S1ContentPart,
  type NormalizedMedia
} from '../media.js';
import { assertCapabilities } from '../capabilities.js';
import {
  type JevQuestion,
  type JevNoulQuestion,
  type JevChoiceQuestion,
  type JevScoreQuestion,
  type JevAnswer,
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

export const GEMINI_DECISIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const GEMINI_DECISIONS_DEFAULT_MODEL = 'gemini-decision-2';
export const GEMINI_DECISIONS_MAX_QUESTIONS = 1000;
export const GEMINI_DECISIONS_MAX_OPTIONS = 255;
export const GEMINI_DECISIONS_MAX_QUESTION_KEY = 64;
export const GEMINI_DECISIONS_MAX_OPTION_KEY = 128;

export interface GeminiDecisionsConfig {
  readonly apiKey?: string;
  readonly endpoint?: string;
  readonly model?: string;
}

/** Wire shapes, as documented at aistudio.google.com/docs/decisions. */
export type GeminiQuestion =
  | { type: 'noul'; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] };

/** Content blocks as documented: text, image, audio, video, document (PDF). */
export type GeminiContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image' | 'audio' | 'video' | 'document'; data?: string; uri?: string; mime_type: string };

export interface GeminiDecisionsRequest {
  model: string;
  input: string | GeminiContentBlock[];
  questions: Record<string, GeminiQuestion>;
}

// ------------------------------------------------------------------
// Pure mapping functions (no I/O) — unit-tested directly.
// ------------------------------------------------------------------

/** Validates one question and converts it to the Gemini wire shape. Throws JevValidationError. */
export function toGeminiQuestion(key: string, question: JevQuestion): GeminiQuestion {
  if (key.length === 0 || key.length > GEMINI_DECISIONS_MAX_QUESTION_KEY) {
    throw new JevValidationError(
      `Gemini Decisions question key "${key}" must be 1..${GEMINI_DECISIONS_MAX_QUESTION_KEY} characters`
    );
  }
  if (!question.instructions || question.instructions.trim() === '') {
    throw new JevValidationError(`Gemini Decisions question "${key}" needs non-empty instructions`);
  }

  switch (question.type) {
    case 'noul': {
      const q = question as JevNoulQuestion;
      return q.criteria
        ? { type: 'noul', instructions: q.instructions, criteria: { ...q.criteria } }
        : { type: 'noul', instructions: q.instructions };
    }
    case 'choice': {
      const q = question as JevChoiceQuestion;
      const entries = Object.entries(q.criteria);
      if (entries.length < 2 || entries.length > GEMINI_DECISIONS_MAX_OPTIONS) {
        throw new JevValidationError(
          `Gemini Decisions choice question "${key}" needs 2..${GEMINI_DECISIONS_MAX_OPTIONS} options, got ${entries.length}`
        );
      }
      for (const [optionKey] of entries) {
        if (optionKey.length === 0 || optionKey.length > GEMINI_DECISIONS_MAX_OPTION_KEY) {
          throw new JevValidationError(
            `Gemini Decisions option key "${optionKey}" in "${key}" must be 1..${GEMINI_DECISIONS_MAX_OPTION_KEY} characters`
          );
        }
      }
      return { type: 'choice', instructions: q.instructions, criteria: { ...q.criteria } };
    }
    case 'score': {
      const q = question as JevScoreQuestion;
      const levels = (q.levels ?? q.criteria ?? []).map((l) => String(l));
      if (levels.length < 2 || levels.length > GEMINI_DECISIONS_MAX_OPTIONS) {
        throw new JevValidationError(
          `Gemini Decisions score question "${key}" needs 2..${GEMINI_DECISIONS_MAX_OPTIONS} levels, got ${levels.length}`
        );
      }
      return { type: 'score', instructions: q.instructions, criteria: levels };
    }
    default: {
      const unknown = (question as { type?: unknown }).type;
      throw new JevValidationError(`Gemini Decisions does not support question type "${String(unknown)}"`);
    }
  }
}

/** Converts a raw Gemini answer into the SDK's JevAnswer shape. */
export function fromGeminiAnswer(raw: any): JevAnswer {
  if (!raw || typeof raw !== 'object') {
    throw new JevProviderError('Gemini Decisions returned a malformed answer', 502, true);
  }
  switch (raw.type) {
    case 'noul':
      return { noul: Number(raw.noul) };
    case 'choice':
      return {
        choice: String(raw.choice),
        confidence: Number(raw.confidence),
        probabilities: { ...raw.probabilities }
      };
    case 'score':
      return {
        score: Number(raw.score),
        confidence: Number(raw.confidence),
        probabilities: raw.probabilities ? { ...raw.probabilities } : undefined
      };
    default:
      throw new JevProviderError(`Gemini Decisions returned unknown answer type "${String(raw.type)}"`, 502, true);
  }
}

/** Splits question keys into chunks of at most `size` (Gemini's per-request cap). */
export function chunkKeys(keys: readonly string[], size = GEMINI_DECISIONS_MAX_QUESTIONS): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < keys.length; i += size) chunks.push(keys.slice(i, i + size));
  return chunks;
}

/** Maps one normalized media part to its Gemini content block. */
export function toGeminiBlock(media: NormalizedMedia): GeminiContentBlock {
  const blockType = media.kind === 'file' ? 'document' : media.kind;
  return media.url !== undefined
    ? { type: blockType, uri: media.url, mime_type: media.mimeType }
    : { type: blockType, data: media.base64, mime_type: media.mimeType };
}

/**
 * Builds Gemini input blocks from a content() array. Throws on any invalid part, so a
 * bad part never reaches the wire. Returns the blocks and the normalized media list.
 */
export function buildGeminiInput(
  parts: readonly S1ContentPart[]
): { blocks: GeminiContentBlock[]; media: NormalizedMedia[] } {
  const blocks: GeminiContentBlock[] = [];
  const media: NormalizedMedia[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text.trim() === '') {
        throw new JevValidationError('content() text part cannot be empty');
      }
      blocks.push({ type: 'text', text: part.text });
    } else {
      const norm = normalizeMedia(part);
      media.push(norm);
      blocks.push(toGeminiBlock(norm));
    }
  }
  if (blocks.length === 0) {
    throw new JevValidationError('Gemini Decisions input cannot be empty');
  }
  return { blocks, media };
}

/** Gemini takes text input; structured state is serialized to JSON. */
export function stateToInput(state: unknown): string {
  if (typeof state === 'string') return state;
  return JSON.stringify(state ?? '');
}

// ------------------------------------------------------------------
// Provider
// ------------------------------------------------------------------

export class GeminiDecisionsProvider extends JevProviderBase {
  readonly name = 'Gemini Decisions API';
  readonly providerId = 'gemini';

  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly model: string;

  constructor(apiKeyOrConfig: string | GeminiDecisionsConfig, endpoint?: string, model?: string) {
    super();
    const cfg: GeminiDecisionsConfig =
      typeof apiKeyOrConfig === 'string' ? { apiKey: apiKeyOrConfig, endpoint, model } : apiKeyOrConfig;
    this.apiKey = cfg.apiKey || '';
    this.endpoint = cfg.endpoint || GEMINI_DECISIONS_ENDPOINT;
    this.model = cfg.model || GEMINI_DECISIONS_DEFAULT_MODEL;
  }

  public async execute<TState, TQuestions extends Record<string, JevQuestion>>(
    request: JevDecisionRequest<TState, TQuestions>,
    options?: JevExecutionOptions
  ): Promise<JevDecisionResponse<TQuestions>> {
    const startTime = performance.now();
    const effectiveModel = request.model || options?.model || this.model;

    if (!this.apiKey) {
      throw new JevAuthenticationError(
        'Gemini API key is missing. Set GEMINI_API_KEY or pass apiKey in constructor.'
      );
    }

    const keys = Object.keys(request.questions);
    if (keys.length === 0) {
      throw new JevValidationError('Gemini Decisions request needs at least one question');
    }

    let input: string | GeminiContentBlock[];
    if (isS1Content(request.state)) {
      const built = buildGeminiInput(request.state.parts);
      assertCapabilities(effectiveModel, built.media);
      input = built.blocks;
    } else {
      const text = stateToInput(request.state);
      if (text.trim() === '') {
        throw new JevValidationError('Gemini Decisions input cannot be empty');
      }
      input = text;
    }

    // Validate and convert every question before any network call.
    const wire: Record<string, GeminiQuestion> = {};
    for (const key of keys) {
      wire[key] = toGeminiQuestion(key, request.questions[key] as JevQuestion);
    }

    const answers: Record<string, JevAnswer> = {};
    let inputTokens = 0;
    let outputTokens = 0;
    const chunks = chunkKeys(keys);

    for (const chunk of chunks) {
      const questions: Record<string, GeminiQuestion> = {};
      for (const key of chunk) questions[key] = wire[key] as GeminiQuestion;

      const body: GeminiDecisionsRequest = { model: effectiveModel, input, questions };
      const data = await this.post(body, options);

      for (const key of chunk) {
        answers[key] = fromGeminiAnswer(data.answers?.[key]);
      }
      inputTokens += Number(data.usage?.total_input_tokens ?? 0);
      outputTokens += Number(data.usage?.total_output_tokens ?? 0);
    }

    const elapsed = Math.round(performance.now() - startTime);
    return {
      answers: answers as { [K in keyof TQuestions]: InferJevAnswer<TQuestions[K]> },
      latencyMs: elapsed,
      latency_ms: elapsed,
      providerUsed: this.providerId,
      provider: this.providerId,
      modelUsed: effectiveModel,
      isFallback: false,
      usage: {
        inputTokens,
        outputTokens,
        input_tokens: inputTokens,
        output_tokens: outputTokens
      },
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

  private async post(body: GeminiDecisionsRequest, options?: JevExecutionOptions): Promise<any> {
    let res: Response;
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'x-goog-api-key': this.apiKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: options?.abortSignal
      });
    } catch (netErr: any) {
      if (netErr?.name === 'AbortError' || netErr?.code === 'ETIMEDOUT') {
        throw new JevTimeoutError(options?.timeoutMs ?? 10_000);
      }
      throw new JevProviderError(
        `Gemini Decisions network dispatch failed: ${netErr?.message || String(netErr)}`,
        503,
        true,
        netErr instanceof Error ? netErr : undefined
      );
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const sanitized = errText.length > 500 ? `${errText.slice(0, 500)}... (truncated)` : errText;
      if (res.status === 401 || res.status === 403) {
        throw new JevAuthenticationError(`Gemini unauthorized: ${sanitized || res.statusText}`, res.status);
      }
      if (res.status === 429) {
        const retryAfter = res.headers.get('retry-after');
        const retryAfterMs = retryAfter ? parseInt(retryAfter, 10) * 1000 : undefined;
        throw new JevRateLimitError(`Gemini rate limit exceeded: ${sanitized || res.statusText}`, retryAfterMs);
      }
      if (res.status === 408 || res.status === 504) {
        throw new JevTimeoutError(options?.timeoutMs ?? 10_000);
      }
      throw new JevProviderError(
        `Gemini Decisions API error [${res.status}]: ${sanitized || res.statusText}`,
        res.status,
        res.status >= 500
      );
    }

    try {
      return await res.json();
    } catch (parseErr: any) {
      throw new JevProviderError(
        `Failed to parse Gemini Decisions response as JSON: ${parseErr?.message || String(parseErr)}`,
        res.status,
        res.status >= 500,
        parseErr instanceof Error ? parseErr : undefined
      );
    }
  }
}
