/**
 * Shared request and reply handling for REST providers.
 *
 * - validateQuestions: shape checks that every provider needs (issue #11).
 * - toWireQuestion: the question as Jev receives it, keys in Jev's order, no duplicate `levels` (issues #12, #15).
 * - extractAnswers: strict reply check, so a malformed reply is a provider error (issue #10).
 * - estimateInputTokens: a usable estimate for string and object state (issue #9).
 */

import { JevProviderError, JevValidationError, type JevQuestion } from './types.js';

/** Rough token estimate: 4 characters per token, over the text Jev actually reads. */
export function estimateInputTokens(state: unknown): number {
  if (state === undefined || state === null) return 0;
  const text = typeof state === 'string' ? state : JSON.stringify(state) ?? '';
  return Math.ceil(text.length / 4);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Rejects question shapes that providers would send and fail on remotely. Throws JevValidationError.
 * Choice criteria must be a non-empty object of label -> description; arrays are rejected.
 */
export function validateQuestions(questions: Record<string, JevQuestion>): void {
  if (!isPlainObject(questions)) {
    throw new JevValidationError('questions must be an object keyed by question name');
  }
  for (const [name, q] of Object.entries<any>(questions)) {
    if (!isPlainObject(q)) {
      throw new JevValidationError(`Question "${name}" must be an object`);
    }
    if (q.type !== 'noul' && q.type !== 'choice' && q.type !== 'score') {
      throw new JevValidationError(`Question "${name}" has unknown type "${String(q.type)}"`);
    }
    if (typeof q.instructions !== 'string') {
      throw new JevValidationError(`Question "${name}" needs string instructions`);
    }
    if (q.type === 'choice') {
      if (!isPlainObject(q.criteria) || Object.keys(q.criteria).length === 0) {
        throw new JevValidationError(
          `Choice question "${name}" requires criteria as an object of label -> description, e.g. ` +
            `{ criteria: { refund: "Customer wants a refund", replacement: "Customer wants a replacement" } }. ` +
            `Arrays are rejected by Jev.`
        );
      }
    }
  }
}

/**
 * The question as sent to Jev over the TypeSafe REST API: keys in the order `instructions, type, criteria`,
 * `levels` dropped (its values are carried by `criteria`), and noul criteria limited to non-empty entries.
 */
export function toWireQuestion(q: JevQuestion): Record<string, unknown> {
  const out: Record<string, unknown> = { instructions: q.instructions, type: q.type };
  if (q.type === 'noul') {
    const criteria = (q as any).criteria as Record<string, string> | undefined;
    if (criteria) {
      const kept = Object.fromEntries(Object.entries(criteria).filter(([, v]) => v));
      if (Object.keys(kept).length) out.criteria = kept;
    }
  } else if (q.type === 'score') {
    const criteria = (q as any).criteria ?? (q as any).levels;
    if (criteria !== undefined) out.criteria = criteria;
  } else {
    out.criteria = (q as any).criteria;
  }
  return out;
}

export function toWireQuestions(questions: Record<string, JevQuestion>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(questions).map(([name, q]) => [name, toWireQuestion(q)]));
}

/**
 * Returns the answers object from a provider reply, or throws JevProviderError (not retryable).
 * Accepts `{answers: {...}}`, or a bare answers object that carries every requested key.
 * Every requested question must have an answer of the shape its type produces.
 */
export function extractAnswers(
  data: unknown,
  questions: Record<string, JevQuestion>,
  providerId: string
): Record<string, any> {
  const fail = (detail: string): never => {
    throw new JevProviderError(`${providerId} reply is malformed: ${detail}`, 502, false);
  };
  if (!isPlainObject(data)) fail('expected a JSON object');
  const body = data as Record<string, unknown>;

  const answers: Record<string, any> = isPlainObject(body.answers)
    ? (body.answers as Record<string, any>)
    : body;

  for (const [name, q] of Object.entries(questions)) {
    const a = answers[name];
    if (!isPlainObject(a)) fail(`no answer for question "${name}"`);
    const ans = a as Record<string, any>;
    if (q.type === 'noul') {
      if (typeof ans.noul !== 'number') fail(`answer "${name}" has no numeric "noul"`);
    } else if (q.type === 'choice') {
      if (typeof ans.choice !== 'string' && !isPlainObject(ans.probabilities)) {
        fail(`answer "${name}" has neither "choice" nor "probabilities"`);
      }
    } else if (typeof ans.score !== 'number' && !isPlainObject(ans.probabilities)) {
      fail(`answer "${name}" has neither "score" nor "probabilities"`);
    }
  }
  return answers;
}
