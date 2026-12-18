/**
 * Shared response-normalization helpers for decision providers.
 *
 * Cost and reproducibility depend on these two values being real, so they are
 * read from the provider's reply and never invented.
 */

import type { JevTokenUsage } from '../types.js';

function firstFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * Token usage as reported by the provider. Never estimated.
 *
 * - Input tokens must be reported (under any of the supported keys, or the
 *   provider-specific `aliases`). If none is present, returns `undefined`, so
 *   callers see "no usage" rather than a guessed count that would skew cost.
 * - Output tokens default to `0` when only input is reported. This is not a
 *   guess: System-1 decisions are single forward passes that generate no output
 *   tokens (the SDK README: "$0.00 output token generation costs").
 */
export function reportedUsage(
  usage: any,
  aliases: { input?: unknown; output?: unknown } = {}
): JevTokenUsage | undefined {
  const inputTokens = firstFiniteNumber(usage?.input_tokens, usage?.inputTokens, aliases.input);
  if (inputTokens === undefined) return undefined;

  const outputTokens =
    firstFiniteNumber(usage?.output_tokens, usage?.outputTokens, aliases.output) ?? 0;

  return {
    inputTokens,
    outputTokens,
    input_tokens: inputTokens,
    output_tokens: outputTokens
  };
}

/**
 * The model a provider says it actually ran (e.g. `jev-1.14.0` for the
 * `jev-latest` alias). Falls back to the requested model only when the reply
 * does not name one.
 */
export function resolvedModel(reported: unknown, requested: string): string {
  return typeof reported === 'string' && reported.trim() !== '' ? reported : requested;
}
