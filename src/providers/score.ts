/**
 * One numbering for score answers across providers.
 *
 * TypeSafe (also via OpenRouter and Cloudflare), Ollama and OpenAI number levels
 * from 0 by position. The SDK reports the caller's own level numbers instead, so
 * `score('...', [1, 2, 3, 4, 5])` answers on a 1 to 5 scale everywhere, and
 * `probabilities` is keyed by the levels as the caller wrote them.
 */

import { JevProviderError, type JevQuestion, type JevScoreQuestion } from '../types.js';

/** "3", "3: x", "Level 3: x", "3 - x". Not a range such as "1-2 days". */
const LEVEL_NUMBER = /^\s*(?:level\s*)?(-?\d+)\s*(?:$|[:)]|[.\-](?!\d))/i;
/** Providers round their replies, so an index may sit just outside the range. */
const TOLERANCE = 0.01;

/** The number a level label states, or `undefined` when it states none. */
export function levelNumber(level: string | number): number | undefined {
  if (typeof level === 'number') return level;
  const match = LEVEL_NUMBER.exec(level);
  return match ? Number(match[1]) : undefined;
}

/**
 * The number of each level. Labels that do not all state a distinct number are
 * numbered by position, starting at 1.
 */
export function levelNumbers(levels: readonly (string | number)[]): number[] {
  const stated = levels.map(levelNumber);
  const usable = stated.every((n) => n !== undefined) && new Set(stated).size === stated.length;
  return usable ? (stated as number[]) : levels.map((_, i) => i + 1);
}

/** Converts a 0-based expected index into the level scale. */
function toScale(index: number, values: number[], probabilities: Record<string, unknown> | undefined): number {
  const first = values[0]!;
  const step = values.length > 1 ? values[1]! - first : 1;
  if (values.every((v, i) => v === first + i * step)) return first + index * step;

  // Uneven levels: the expectation has to be taken over the level numbers.
  const weights = values.map((_, i) => Number(probabilities?.[String(i)] ?? 0));
  const total = weights.reduce((a, b) => a + b, 0);
  if (total > 0) return weights.reduce((sum, w, i) => sum + w * values[i]!, 0) / total;

  const low = Math.min(Math.floor(index), values.length - 1);
  const high = Math.min(low + 1, values.length - 1);
  return values[low]! + (index - low) * (values[high]! - values[low]!);
}

/**
 * Rewrites the score answers of a reply that uses 0-based level positions.
 * Other answers pass through unchanged. `legend` is dropped: it is keyed by
 * position and would contradict the rekeyed `probabilities`.
 */
export function toLevelNumbers(
  providerId: string,
  answers: Record<string, unknown>,
  questions: Record<string, JevQuestion>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...answers };

  for (const [key, question] of Object.entries(questions)) {
    if (question.type !== 'score') continue;
    const answer = answers[key] as Record<string, any> | undefined;
    if (typeof answer?.score !== 'number') continue;

    const { levels: declared, criteria } = question as JevScoreQuestion;
    const levels = declared ?? criteria ?? [1, 2, 3, 4, 5];
    const top = levels.length - 1;
    if (answer.score < -TOLERANCE || answer.score > top + TOLERANCE) {
      throw new JevProviderError(
        `${providerId} reply is malformed: score for question "${key}" is outside the level positions 0 to ${top}`,
        502,
        false
      );
    }

    const { legend: _legend, probabilities, ...rest } = answer;
    const score = Number(toScale(answer.score, levelNumbers(levels), probabilities).toFixed(6));
    out[key] = {
      ...rest,
      score,
      ...(probabilities
        ? {
            probabilities: Object.fromEntries(
              Object.entries(probabilities).map(([position, p]) => [String(levels[Number(position)] ?? position), p])
            )
          }
        : {})
    };
  }

  return out;
}
