/**
 * Reply validation at the provider boundary (issue #10).
 *
 * A decision reply is trusted only after every requested question has an answer
 * of the shape its question type promises. Anything else throws a non-retryable
 * JevProviderError, so a malformed reply can never reach callers as `undefined`.
 */

import { JevProviderError, type JevQuestion } from '../types.js';

const UPSTREAM_MALFORMED_STATUS = 502;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isProbability(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

/** Returns a description of what is wrong with one answer, or `null` if it is well-formed. */
function answerProblem(question: JevQuestion, answer: unknown): string | null {
  if (!isPlainObject(answer)) return 'is not an object';

  switch (question.type) {
    case 'noul':
      return isProbability(answer.noul) ? null : 'needs a "noul" probability in [0, 1]';

    case 'choice': {
      if (typeof answer.choice !== 'string') return 'needs a "choice" string';
      if (!isProbability(answer.confidence)) return 'needs a "confidence" in [0, 1]';
      if (answer.probabilities !== undefined) {
        if (!isPlainObject(answer.probabilities)) return '"probabilities" must be an object';
        const values = Object.values(answer.probabilities);
        if (!values.every(isProbability)) return '"probabilities" must hold values in [0, 1]';
      }
      return null;
    }

    case 'score':
      if (!isFiniteNumber(answer.score)) return 'needs a numeric "score"';
      if (!isProbability(answer.confidence)) return 'needs a "confidence" in [0, 1]';
      return null;

    default:
      // An unknown question type cannot be checked here; the request layer rejects it earlier.
      return null;
  }
}

/**
 * Checks a decision reply against the questions that were asked and returns its
 * `answers` object. Throws `JevProviderError` (non-retryable) on any gap or
 * malformed answer. Never falls back to the whole body as the answers.
 *
 * Error messages name the question keys only, never the reply's contents.
 */
export function validateAnswers(
  providerId: string,
  reply: unknown,
  questions: Record<string, JevQuestion>
): Record<string, unknown> {
  const fail = (detail: string): never => {
    throw new JevProviderError(
      `${providerId} reply is malformed: ${detail}`,
      UPSTREAM_MALFORMED_STATUS,
      false
    );
  };

  const answers = isPlainObject(reply) ? reply.answers : undefined;
  if (!isPlainObject(answers)) return fail('expected an "answers" object');

  for (const [key, question] of Object.entries(questions)) {
    const answer = answers[key];
    if (answer === undefined || answer === null) {
      return fail(`no answer for question "${key}"`);
    }
    const problem = answerProblem(question, answer);
    if (problem !== null) {
      return fail(`answer for question "${key}" ${problem}`);
    }
  }

  return answers;
}
