/**
 * Per-model multimodal capability table, checked before any request is sent.
 *
 * A model missing from this table is rejected when a request contains media. It is
 * never assumed to accept media. Text-only requests skip the check, as before.
 *
 * Limits here are the ones the provider documents. Duration limits (audio 300 s,
 * video 60 s) and image pixel bounds need a media decoder, which this SDK does not
 * ship, so they are enforced by the provider and surface as JevProviderError (400).
 */

import { JevValidationError } from './types.js';
import type { S1MediaKind, NormalizedMedia } from './media.js';

export interface ModelCapabilities {
  readonly provider: 'gemini' | 'openrouter';
  readonly modalities: ReadonlySet<'text' | S1MediaKind>;
  readonly maxImages?: number;
  readonly maxAudioClips?: number;
  readonly maxVideoClips?: number;
  /** Largest decoded size of one audio or video clip, in bytes. */
  readonly maxAudioVideoClipBytes?: number;
  /** Decoded total of all audio and video clips in one request, in bytes. */
  readonly maxAudioVideoTotalBytes?: number;
  /** Largest decoded size of one PDF, in bytes. */
  readonly maxFileBytes?: number;
  /** Restricts images to these MIME types when set. */
  readonly imageMimeTypes?: readonly string[];
  /** Modalities confirmed by a real API call. Anything in `modalities` but not here is documented only. */
  readonly liveVerified: ReadonlySet<'text' | S1MediaKind>;
}

const MiB = 1024 * 1024;
const GEMINI_ALL: ReadonlySet<'text' | S1MediaKind> = new Set(['text', 'image', 'audio', 'video', 'file']);
const TEXT_IMAGE: ReadonlySet<'text' | S1MediaKind> = new Set(['text', 'image']);
const verified = (...k: Array<'text' | S1MediaKind>): ReadonlySet<'text' | S1MediaKind> => new Set(k);

const CAPABILITIES: Readonly<Record<string, ModelCapabilities>> = Object.freeze({
  'gemini-decision-2': {
    provider: 'gemini',
    modalities: GEMINI_ALL,
    maxFileBytes: 50 * MiB,
    liveVerified: verified('text', 'image', 'audio', 'video', 'file')
  },
  'gemini-decision-1': {
    provider: 'gemini',
    modalities: GEMINI_ALL,
    maxFileBytes: 50 * MiB,
    liveVerified: verified('text', 'image', 'audio', 'video', 'file')
  },
  'google/gemini-decision-1': {
    provider: 'openrouter',
    modalities: GEMINI_ALL,
    maxFileBytes: 50 * MiB,
    liveVerified: verified('text', 'image', 'audio')
  },
  'cloudflare/clef-omni': {
    provider: 'openrouter',
    modalities: new Set<'text' | S1MediaKind>(['text', 'image', 'audio', 'video']),
    maxImages: 4,
    maxAudioClips: 4,
    maxVideoClips: 2,
    maxAudioVideoClipBytes: 16 * MiB,
    maxAudioVideoTotalBytes: 16 * MiB,
    liveVerified: verified('text', 'image', 'audio', 'video')
  },
  'typesafe/jev-1.14': {
    provider: 'openrouter',
    modalities: TEXT_IMAGE,
    imageMimeTypes: ['image/png', 'image/jpeg'],
    liveVerified: verified('text', 'image')
  },
  'typesafe/jev-1.13': {
    provider: 'openrouter',
    modalities: new Set<'text' | S1MediaKind>(['text']),
    liveVerified: verified('text')
  }
});

export function capabilitiesFor(model: string): ModelCapabilities | undefined {
  return CAPABILITIES[model];
}

/**
 * Throws JevValidationError if the model cannot accept these media parts.
 * Called before every request that carries media.
 */
export function assertCapabilities(model: string, media: readonly NormalizedMedia[]): void {
  if (media.length === 0) return;

  const caps = capabilitiesFor(model);
  if (!caps) {
    throw new JevValidationError(
      `model "${model}" has no multimodal capability record; refusing to send media to an unknown model`
    );
  }

  for (const m of media) {
    if (!caps.modalities.has(m.kind)) {
      throw new JevValidationError(`model "${model}" does not accept ${m.kind} input`);
    }
    if (m.kind === 'image' && caps.imageMimeTypes && !caps.imageMimeTypes.includes(m.mimeType)) {
      throw new JevValidationError(
        `model "${model}" accepts images only as ${caps.imageMimeTypes.join(', ')}; got ${m.mimeType}`
      );
    }
    if (m.url !== undefined && caps.provider === 'openrouter') {
      throw new JevValidationError(`model "${model}" via OpenRouter requires inline data, not a URL`);
    }
    if (m.decodedBytes !== undefined && m.kind === 'file' && caps.maxFileBytes !== undefined && m.decodedBytes > caps.maxFileBytes) {
      throw new JevValidationError(`PDF exceeds ${caps.maxFileBytes} bytes for model "${model}"`);
    }
    if (
      m.decodedBytes !== undefined &&
      (m.kind === 'audio' || m.kind === 'video') &&
      caps.maxAudioVideoClipBytes !== undefined &&
      m.decodedBytes > caps.maxAudioVideoClipBytes
    ) {
      throw new JevValidationError(`${m.kind} clip exceeds ${caps.maxAudioVideoClipBytes} bytes for model "${model}"`);
    }
  }

  const count = (k: S1MediaKind) => media.filter((m) => m.kind === k).length;
  if (caps.maxImages !== undefined && count('image') > caps.maxImages) {
    throw new JevValidationError(`model "${model}" accepts at most ${caps.maxImages} images per request`);
  }
  if (caps.maxAudioClips !== undefined && count('audio') > caps.maxAudioClips) {
    throw new JevValidationError(`model "${model}" accepts at most ${caps.maxAudioClips} audio clips per request`);
  }
  if (caps.maxVideoClips !== undefined && count('video') > caps.maxVideoClips) {
    throw new JevValidationError(`model "${model}" accepts at most ${caps.maxVideoClips} video clips per request`);
  }
  if (caps.maxAudioVideoTotalBytes !== undefined) {
    const total = media
      .filter((m) => m.kind === 'audio' || m.kind === 'video')
      .reduce((sum, m) => sum + (m.decodedBytes ?? 0), 0);
    if (total > caps.maxAudioVideoTotalBytes) {
      throw new JevValidationError(
        `audio and video together exceed ${caps.maxAudioVideoTotalBytes} bytes for model "${model}"`
      );
    }
  }
}
