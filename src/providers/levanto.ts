/**
 * Levanto Sage provider.
 *
 * Decisions are routed by question type, because each Levanto endpoint accepts
 * a different subset of questions:
 *   - noul, choice  -> POST {base}/v1/systemone   (one call for all of them)
 *   - score         -> POST {base}/decide          (kind "scale", one call per question)
 *
 * Extraction -> POST {base}/v1/extract.
 *
 * Not supported yet, and rejected with JevValidationError rather than dropped:
 * images, reasoning and grounding options, and the estimate and forecast field types.
 *
 * Docs: https://docs.levanto.ai  (systemone, decision-model/scale, extract)
 */

import { JevProviderBase, type ProviderMetadata } from './base.js';
import { reportedUsage, resolvedModel, sumUsage } from './usage.js';
import { validateAnswers } from './reply.js';
import { clientHeader } from '../http.js';
import {
  type JevQuestion,
  type JevScoreQuestion,
  type JevDecisionRequest,
  type JevDecisionResponse,
  type JevExecutionOptions,
  type JevTokenUsage,
  type InferJevAnswer,
  type S1ExtractField,
  type S1ExtractRequest,
  type S1ExtractResponse,
  type S1ExtractAnswer,
  type S1ExtractUsage,
  type InferExtractAnswer,
  JevAuthenticationError,
  JevRateLimitError,
  JevTimeoutError,
  JevProviderError,
  JevValidationError,
  JevPartialDecisionError
} from '../types.js';

export const LEVANTO_DEFAULT_MODEL = 'levanto-sage-2.1';
const LEVANTO_BASE_URL = 'https://api.levanto.ai';
/** Levanto's /decide scale accepts 2 to 26 distinct whole-number levels. */
const SCALE_MIN_LEVELS = 2;
const SCALE_MAX_LEVELS = 26;

export interface LevantoConfig {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly model?: string;
  /** Transport override, for tests and for callers that wrap fetch. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

/** Shape of a Levanto response body we read. Every field is optional until validated. */
interface LevantoCall {
  readonly body: any;
  readonly model: string | undefined;
  readonly usage: JevTokenUsage | undefined;
}

/** One unit of work: a call and the answers it contributes. */
interface LevantoJobResult {
  readonly call: LevantoCall;
  readonly answers: Record<string, unknown>;
}

export class LevantoProvider extends JevProviderBase {
  readonly name = 'Levanto Sage REST Provider';
  readonly providerId = 'levanto';

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(apiKeyOrConfig: string | LevantoConfig = {}, baseUrl?: string, model?: string) {
    super();
    if (typeof apiKeyOrConfig === 'string') {
      this.apiKey = apiKeyOrConfig;
      this.baseUrl = (baseUrl || LEVANTO_BASE_URL).replace(/\/+$/, '');
      this.model = model || LEVANTO_DEFAULT_MODEL;
    } else {
      this.apiKey = apiKeyOrConfig.apiKey || '';
      this.baseUrl = (apiKeyOrConfig.baseUrl || LEVANTO_BASE_URL).replace(/\/+$/, '');
      this.model = apiKeyOrConfig.model || LEVANTO_DEFAULT_MODEL;
      this.fetchImpl = apiKeyOrConfig.fetch;
    }
  }

  // ---------------------------------------------------------------------------
  // Decisions
  // ---------------------------------------------------------------------------

  public async execute<TState, TQuestions extends Record<string, JevQuestion>>(
    request: JevDecisionRequest<TState, TQuestions>,
    options?: JevExecutionOptions
  ): Promise<JevDecisionResponse<TQuestions>> {
    const startTime = performance.now();
    const requestedModel = request.model || options?.model || this.model;
    this.assertKey();
    this.assertNoUnsupportedDecisionOptions(request.images);

    const state = toText(request.state);
    const systemOneQuestions: Record<string, JevQuestion> = {};
    const scaleQuestions: Array<[string, JevScoreQuestion]> = [];

    for (const [key, question] of Object.entries(request.questions)) {
      if (question.type === 'score') {
        scaleQuestions.push([key, question]);
      } else if (question.type === 'noul' || question.type === 'choice') {
        systemOneQuestions[key] = question;
      } else {
        throw new JevValidationError(
          `Levanto does not support question type "${(question as { type: string }).type}" (question "${key}").`
        );
      }
    }

    const allQuestions: Record<string, JevQuestion> = request.questions;
    const jobs: Array<{ keys: string[]; run: () => Promise<LevantoJobResult> }> = [];
    const systemOneKeys = Object.keys(systemOneQuestions);
    if (systemOneKeys.length > 0) {
      jobs.push({
        keys: systemOneKeys,
        run: async () => {
          const call = await this.callSystemOne(state, systemOneQuestions, requestedModel, options);
          return { call, answers: (call.body?.answers ?? {}) as Record<string, unknown> };
        }
      });
    }
    for (const [key, question] of scaleQuestions) {
      jobs.push({
        keys: [key],
        run: async () => {
          const call = await this.callScale(key, question, state, options);
          return { call, answers: { [key]: call.answer } };
        }
      });
    }

    // Every call is billed on its own, so wait for all of them. One failure must not discard the
    // calls that completed: they were billed, and their answers are still valid.
    const settled = await Promise.allSettled(jobs.map((job) => job.run()));
    const completed = settled.flatMap((s, i) =>
      s.status === 'fulfilled' ? [{ job: jobs[i]!, value: s.value }] : []
    );
    const failed = settled.flatMap((s, i) =>
      s.status === 'rejected' ? [{ job: jobs[i]!, reason: s.reason }] : []
    );
    const mergeAnswers = (list: typeof completed): Record<string, unknown> =>
      Object.assign({}, ...list.map((c) => c.value.answers));

    if (failed.length > 0) {
      // Nothing completed, so nothing was billed: surface the original error, as before.
      if (completed.length === 0) throw failed[0]!.reason;

      const completedKeys = completed.flatMap((c) => c.job.keys);
      const failedKeys = failed.flatMap((f) => f.job.keys);
      const partialQuestions = Object.fromEntries(completedKeys.map((k) => [k, allQuestions[k]!]));
      throw new JevPartialDecisionError(
        `Levanto completed ${completed.length} of ${jobs.length} calls. Failed questions: ${failedKeys.join(', ')}.`,
        {
          answers: validateAnswers(this.providerId, { answers: mergeAnswers(completed) }, partialQuestions),
          usage: sumUsage(completed.map((c) => c.value.call.usage)),
          failedQuestions: failedKeys
        },
        failed[0]!.reason as Error
      );
    }

    // Merge every answer into one object, then validate it against the requested questions.
    const answers = validateAnswers(this.providerId, { answers: mergeAnswers(completed) }, request.questions);
    const calls = completed.map((c) => c.value.call);
    const elapsed = Math.round(performance.now() - startTime);

    return {
      answers: answers as { [K in keyof TQuestions]: InferJevAnswer<TQuestions[K]> },
      latencyMs: elapsed,
      latency_ms: elapsed,
      providerUsed: this.providerId,
      provider: this.providerId,
      modelUsed: joinResolvedModels(calls.map((c) => c.model), requestedModel),
      requestedModel,
      isFallback: false,
      usage: sumUsage(calls.map((c) => c.usage)),
      timestamp: Date.now()
    };
  }

  /** Ergonomic alias matching the other providers. */
  public async decide<TState, TQuestions extends Record<string, JevQuestion>>(
    request: JevDecisionRequest<TState, TQuestions>
  ): Promise<JevDecisionResponse<TQuestions>> {
    return this.execute(request);
  }

  private async callSystemOne(
    state: string,
    questions: Record<string, JevQuestion>,
    model: string,
    options?: JevExecutionOptions
  ): Promise<LevantoCall> {
    const { body } = await this.post('/v1/systemone', { model, state, questions }, options);
    return {
      body,
      model: typeof body?.model === 'string' ? body.model : undefined,
      usage: reportedUsage(body?.usage)
    };
  }

  private async callScale(
    key: string,
    question: JevScoreQuestion,
    state: string,
    options?: JevExecutionOptions
  ): Promise<LevantoCall & { answer: unknown }> {
    const entries = toScaleLevels(key, question.levels);
    const labelFor = new Map(entries.map((e) => [e.level, e.label]));
    const { body } = await this.post(
      '/decide',
      {
        content: state,
        question: {
          id: key,
          kind: 'scale',
          instructions: question.instructions,
          levels: entries.map(({ level, description }) => ({ level, description }))
        }
      },
      options
    );

    // Levanto's `expectation` is the expected level; probabilities come back as a list.
    const result = body?.result;
    const answer =
      result && typeof result === 'object'
        ? {
            score: result.expectation,
            confidence: result.confidence,
            probabilities: Array.isArray(result.probabilities)
              ? Object.fromEntries(
                  result.probabilities.map((p: { level: unknown; probability: unknown }) => [
                    String(labelFor.get(p.level as number) ?? p.level),
                    p.probability
                  ])
                )
              : undefined
          }
        : undefined;

    return {
      body,
      answer,
      model: typeof body?.meta?.model === 'string' ? body.meta.model : undefined,
      usage: reportedUsage(body?.meta?.usage)
    };
  }

  // ---------------------------------------------------------------------------
  // Extraction
  // ---------------------------------------------------------------------------

  public override async extract<TState, TFields extends Record<string, S1ExtractField>>(
    request: S1ExtractRequest<TState, TFields>,
    options?: JevExecutionOptions
  ): Promise<S1ExtractResponse<TFields>> {
    const startTime = performance.now();
    this.assertKey();
    if (request.images?.length) {
      throw new JevValidationError('Levanto extraction does not support images in this adapter yet.');
    }
    if (request.referenceDate || request.extractOptions) {
      throw new JevValidationError(
        'Levanto extraction does not support referenceDate or extractOptions in this adapter yet.'
      );
    }

    const extractSpec: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(request.fields)) {
      extractSpec[key] = toLevantoFieldSpec(key, field);
    }

    const { body } = await this.post(
      '/v1/extract',
      { content: toText(request.state), extract: extractSpec },
      options
    );

    const values = body?.values ?? {};
    const results = body?.results ?? {};
    const answers: Record<string, S1ExtractAnswer<any>> = {};
    for (const [key, field] of Object.entries(request.fields)) {
      answers[key] = mapExtractAnswer(field, values[key], results[key]);
    }

    const elapsed = Math.round(performance.now() - startTime);
    return {
      answers: answers as { [K in keyof TFields]: InferExtractAnswer<TFields[K]> },
      latencyMs: elapsed,
      latency_ms: elapsed,
      providerUsed: this.providerId,
      provider: this.providerId,
      modelUsed: resolvedModel(body?.meta?.model, this.model),
      isFallback: false,
      // Levanto documents no pass-limit truncation, so there is nothing to report here.
      truncated: false,
      usage: reportedUsage(body?.meta?.usage) as S1ExtractUsage | undefined,
      timestamp: Date.now()
    };
  }

  // ---------------------------------------------------------------------------
  // Transport
  // ---------------------------------------------------------------------------

  private assertKey(): void {
    if (!this.apiKey) {
      throw new JevAuthenticationError(
        'Levanto API key is missing. Set LEVANTO_API_KEY or pass apiKey in the constructor.'
      );
    }
  }

  private assertNoUnsupportedDecisionOptions(images: unknown): void {
    if (Array.isArray(images) && images.length > 0) {
      throw new JevValidationError('Levanto decisions do not support images in this adapter yet.');
    }
  }

  private async post(
    path: string,
    payload: unknown,
    options?: JevExecutionOptions
  ): Promise<{ body: any }> {
    let res: Response;
    try {
      res = await (this.fetchImpl ?? fetch)(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'X-Client': clientHeader('levanto-rest')
        },
        body: JSON.stringify(payload),
        signal: options?.abortSignal
      });
    } catch (netErr: any) {
      if (netErr?.name === 'AbortError' || netErr?.code === 'ETIMEDOUT') {
        throw new JevTimeoutError(options?.timeoutMs ?? 10_000);
      }
      throw new JevProviderError(
        `Levanto network dispatch failed: ${netErr?.message || String(netErr)}`,
        503,
        true,
        netErr instanceof Error ? netErr : undefined
      );
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const sanitized = errText.length > 500 ? `${errText.slice(0, 500)}... (truncated)` : errText;
      if (res.status === 401 || res.status === 403) {
        throw new JevAuthenticationError(`Levanto unauthorized: ${sanitized || res.statusText}`, res.status);
      }
      if (res.status === 429) {
        throw new JevRateLimitError(`Levanto rate limit exceeded: ${sanitized || res.statusText}`);
      }
      if (res.status === 408 || res.status === 504) {
        throw new JevTimeoutError(options?.timeoutMs ?? 10_000);
      }
      throw new JevProviderError(
        `Levanto API error [${res.status}] on ${path}: ${sanitized || res.statusText}`,
        res.status,
        res.status >= 500
      );
    }

    let body: any;
    try {
      body = await res.json();
    } catch (parseErr: any) {
      throw new JevProviderError(
        `Failed to parse Levanto response as JSON: ${parseErr?.message || String(parseErr)}`,
        res.status,
        res.status >= 500,
        parseErr instanceof Error ? parseErr : undefined
      );
    }
    return { body };
  }

  public async isHealthy(): Promise<boolean> {
    return Boolean(this.apiKey && this.apiKey.length > 0);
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

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

/** Levanto takes text. Structured state is serialized so nothing is silently dropped. */
function toText(state: unknown): string {
  return typeof state === 'string' ? state : JSON.stringify(state);
}

/**
 * Levanto needs each scale level as a whole number with a description.
 *
 * Two label forms are accepted:
 *   - a number:  3            -> level 3, described as "Level 3"
 *   - a label:   "Level 3: Normal business support"
 *                             -> level 3, described by the full label
 *
 * The label is kept, so the answer's probabilities are keyed by the labels the
 * caller wrote, not by bare numbers. The rubric lives in the label, so it reaches Levanto.
 */
interface ScaleLevel {
  readonly level: number;
  readonly label: string | number;
  readonly description: string;
}

const LEVEL_LABEL_PREFIX = /^\s*(?:level\s*)?(-?\d+)\s*[:.)\-]/i;

function toScaleLevels(key: string, levels: readonly (string | number)[] | undefined): ScaleLevel[] {
  const values = levels ?? [];
  const entries: ScaleLevel[] = values.map((value) => {
    if (typeof value === 'number') {
      if (!Number.isInteger(value)) {
        throw new JevValidationError(`Levanto score question "${key}" has a non-whole level ${value}.`);
      }
      return { level: value, label: value, description: `Level ${value}` };
    }
    const match = LEVEL_LABEL_PREFIX.exec(value);
    if (!match) {
      throw new JevValidationError(
        `Levanto score question "${key}" needs each label to start with its level number, e.g. "Level 3: ...". Got "${value}".`
      );
    }
    return { level: Number(match[1]), label: value, description: value };
  });

  const distinct = new Set(entries.map((e) => e.level)).size === entries.length;
  if (!distinct || entries.length < SCALE_MIN_LEVELS || entries.length > SCALE_MAX_LEVELS) {
    throw new JevValidationError(
      `Levanto score question "${key}" needs ${SCALE_MIN_LEVELS} to ${SCALE_MAX_LEVELS} distinct levels.`
    );
  }
  return entries;
}

function joinResolvedModels(resolved: Array<string | undefined>, requested: string): string {
  const names = [...new Set(resolved.filter((m): m is string => typeof m === 'string' && m !== ''))];
  return names.length > 0 ? names.join(', ') : requested;
}

/** Maps an SDK extraction field to Levanto's `extract` spec. */
function toLevantoFieldSpec(key: string, field: S1ExtractField): unknown {
  const definition = field.instructions;
  const typed = (type: string) => (definition ? { type, definition } : { type });

  switch (field.type) {
    case 'text':
      return definition ?? '';
    case 'number':
      return typed(field.integer ? 'integer' : 'decimal');
    case 'date':
      return typed('date');
    case 'time':
      return typed('time');
    case 'datetime':
      return typed('datetime');
    case 'duration':
      return typed('duration');
    case 'list': {
      const itemType = field.itemType === 'number' ? (field.integer ? 'integer' : 'decimal') : field.itemType;
      const item = itemType === 'text' ? (definition ?? '') : { type: itemType, ...(definition ? { definition } : {}) };
      return [item];
    }
    case 'estimate':
    case 'forecast':
      throw new JevValidationError(
        `Levanto does not support the "${field.type}" field type (field "${key}"). Use Clairic for estimate and forecast.`
      );
    default:
      throw new JevValidationError(`Unknown extraction field type for "${key}".`);
  }
}

/**
 * Maps one Levanto extraction result onto the SDK answer shape. Only probabilities
 * Levanto reports are used. A missing value stays `undefined`, never a guessed 0 or 1.
 */
function mapExtractAnswer(
  field: S1ExtractField,
  value: unknown,
  result: any
): S1ExtractAnswer<any> {
  if (field.type === 'list') {
    const items: unknown[] = Array.isArray(result) ? result : Array.isArray(result?.values) ? result.values : [];
    const spans = items
      .map((item: any) => (typeof item?.start === 'number' && typeof item?.end === 'number' ? [item.start, item.end] : null))
      .filter((s): s is [number, number] => s !== null);
    return {
      value: Array.isArray(value) ? value : null,
      ...(spans.length > 0 ? { spans } : {})
    } as S1ExtractAnswer<any>;
  }

  const present = value !== undefined && value !== null;
  const probability = typeof result?.probability === 'number' ? result.probability : undefined;
  const nullEntry = Array.isArray(result?.probabilities)
    ? result.probabilities.find((p: any) => p?.value === null)?.probability
    : undefined;

  return {
    value: present ? value : null,
    // Confidence is the probability of the returned value. Absent when there is none.
    ...(present && probability !== undefined ? { confidence: probability } : {}),
    // p_null is the probability the field is absent, from the candidate list when given.
    ...(typeof nullEntry === 'number'
      ? { p_null: nullEntry }
      : !present && probability !== undefined
        ? { p_null: probability }
        : {}),
    ...(typeof result?.start === 'number' && typeof result?.end === 'number'
      ? { span: [result.start, result.end] as const }
      : {})
  } as S1ExtractAnswer<any>;
}
