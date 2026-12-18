/**
 * Multimodal input for decision requests: images, audio, video and PDF documents.
 *
 * Media is opt-in. A plain string or object `state` behaves exactly as before. Media
 * is sent only when the caller wraps parts with `content(...)`, so the SDK never has
 * to guess whether a JSON value is a content array.
 *
 * Failure policy: every problem (unknown MIME type, both or neither of data and url,
 * unsupported modality for the chosen model, over a size cap) throws JevValidationError
 * before any network call. Nothing is silently dropped or converted.
 */

import { JevValidationError } from './types.js';

export type S1MediaKind = 'image' | 'audio' | 'video' | 'file';

export interface S1TextPart {
  readonly type: 'text';
  readonly text: string;
}

export interface S1MediaPart {
  readonly type: S1MediaKind;
  /** Real MIME type, for example "image/png", "audio/wav", "video/mp4", "application/pdf". */
  readonly mimeType: string;
  /** Raw bytes, or an already base64-encoded string. Exactly one of data or url. */
  readonly data?: Uint8Array | string;
  /** Public https URL or Files API URI (Gemini only). Exactly one of data or url. */
  readonly url?: string;
}

export type S1ContentPart = S1TextPart | S1MediaPart;

/** Explicit marker produced by `content(...)`. Only these values are treated as multimodal state. */
export interface S1Content {
  readonly __s1Content: true;
  readonly parts: readonly S1ContentPart[];
}

export function content(...parts: S1ContentPart[]): S1Content {
  if (parts.length === 0) {
    throw new JevValidationError('content() needs at least one part');
  }
  return Object.freeze({ __s1Content: true as const, parts: Object.freeze([...parts]) });
}

export function isS1Content(value: unknown): value is S1Content {
  return typeof value === 'object' && value !== null && (value as S1Content).__s1Content === true;
}

/** MIME types accepted per kind, from the Gemini Decisions input table. */
const ALLOWED_MIME: Record<S1MediaKind, readonly string[]> = {
  image: ['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'image/bmp', 'image/tiff'],
  audio: [
    'audio/wav', 'audio/mp3', 'audio/mpeg', 'audio/aiff', 'audio/aac', 'audio/ogg', 'audio/flac',
    'audio/m4a', 'audio/opus', 'audio/webm', 'audio/l16', 'audio/alaw', 'audio/mulaw'
  ],
  video: [
    'video/mp4', 'video/mpeg', 'video/mov', 'video/avi', 'video/webm', 'video/wmv', 'video/x-flv', 'video/3gpp'
  ],
  file: ['application/pdf']
};

const KIND_PREFIX: Record<S1MediaKind, string> = {
  image: 'image/',
  audio: 'audio/',
  video: 'video/',
  file: 'application/'
};

export interface NormalizedMedia {
  readonly kind: S1MediaKind;
  readonly mimeType: string;
  /** Base64 payload, present when the part carried bytes. */
  readonly base64?: string;
  /** URL, present when the part referenced a remote source. */
  readonly url?: string;
  /** Decoded size in bytes for inline data; undefined for URLs. */
  readonly decodedBytes?: number;
}

/** Base64-encodes raw bytes without Node built-ins, so this runs on Workers, Bun, Node and Deno. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** Exact decoded length of a base64 string, computed from its length and padding. */
export function base64DecodedLength(b64: string): number {
  const clean = b64.replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    throw new JevValidationError('media data is not valid base64');
  }
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return (clean.length / 4) * 3 - padding;
}

export function normalizeMedia(part: S1MediaPart): NormalizedMedia {
  const label = `${part.type} part (${part.mimeType})`;
  if (!(part.type in ALLOWED_MIME)) {
    throw new JevValidationError(`unknown media kind "${String(part.type)}"`);
  }
  if (!ALLOWED_MIME[part.type].includes(part.mimeType)) {
    throw new JevValidationError(
      `${label}: MIME type not accepted for ${part.type}. Allowed: ${ALLOWED_MIME[part.type].join(', ')}`
    );
  }
  if (!part.mimeType.startsWith(KIND_PREFIX[part.type])) {
    throw new JevValidationError(`${label}: MIME type does not match kind "${part.type}"`);
  }

  const hasData = part.data !== undefined;
  const hasUrl = part.url !== undefined;
  if (hasData === hasUrl) {
    throw new JevValidationError(`${label}: set exactly one of data or url`);
  }

  if (hasUrl) {
    if (!/^(https:\/\/|https?:\/\/|gs:\/\/|files\/)/.test(part.url as string)) {
      throw new JevValidationError(`${label}: url must be https, a Files API URI, or a YouTube link`);
    }
    return { kind: part.type, mimeType: part.mimeType, url: part.url };
  }

  const base64 =
    part.data instanceof Uint8Array ? bytesToBase64(part.data) : (part.data as string);
  const decodedBytes = base64DecodedLength(base64);
  if (decodedBytes === 0) {
    throw new JevValidationError(`${label}: data is empty`);
  }
  return { kind: part.type, mimeType: part.mimeType, base64, decodedBytes };
}
