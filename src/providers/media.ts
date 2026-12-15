/**
 * Fail-loud guard for image inputs on providers whose decision wire format
 * cannot carry them.
 *
 * TypeSafe, OpenRouter and Homestead build their request body from
 * `state` + `questions` only. Without this guard, `images` passed to
 * `decide()` would be dropped silently and the caller would get an answer
 * computed without the media it sent. Refuse instead, before any network call.
 */

import { JevValidationError } from '../types.js';

export function assertNoImageInputs(providerId: string, images: unknown): void {
  if (images === undefined || images === null) return;
  if (Array.isArray(images) && images.length === 0) return;

  const count = Array.isArray(images) ? images.length : 1;
  throw new JevValidationError(
    `Provider "${providerId}" does not accept images on decide(); received ${count} image input(s). ` +
      `This provider's request format cannot carry media, so the images would be dropped silently. ` +
      `Remove the images, or send this request to a provider with multimodal support.`
  );
}
