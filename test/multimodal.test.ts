import { describe, it, expect, vi, afterEach } from 'vitest';
import { content, normalizeMedia, bytesToBase64, base64DecodedLength, isS1Content } from '../src/media.js';
import { assertCapabilities } from '../src/capabilities.js';
import { buildGeminiInput, toGeminiBlock, GeminiDecisionsProvider } from '../src/providers/gemini-decisions.js';
import { buildOpenRouterState, toOpenRouterItem, OpenRouterProvider } from '../src/providers/openrouter.js';
import { JevValidationError, JevProviderError } from '../src/types.js';

const MiB = 1024 * 1024;
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46]);

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('bytesToBase64 and base64DecodedLength', () => {
  it('encodes known bytes exactly', () => {
    expect(bytesToBase64(new Uint8Array([72, 105]))).toBe('SGk=');
    expect(bytesToBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe('iVBORw==');
  });

  it('computes decoded length from padding', () => {
    expect(base64DecodedLength('SGk=')).toBe(2);
    expect(base64DecodedLength('SGVsbG8=')).toBe(5);
    expect(base64DecodedLength('SGVsbA==')).toBe(4);
  });

  it('rejects malformed base64 loudly', () => {
    expect(() => base64DecodedLength('not base64!')).toThrow(JevValidationError);
    expect(() => base64DecodedLength('abc')).toThrow(JevValidationError);
  });
});

describe('content() and normalizeMedia', () => {
  it('marks content and refuses an empty content()', () => {
    const c = content({ type: 'text', text: 'hi' });
    expect(isS1Content(c)).toBe(true);
    expect(isS1Content({ parts: [] })).toBe(false);
    expect(() => content()).toThrow(JevValidationError);
  });

  it('accepts a PNG given as bytes and reports its decoded size', () => {
    const n = normalizeMedia({ type: 'image', mimeType: 'image/png', data: png });
    expect(n.base64).toBe('iVBORw==');
    expect(n.decodedBytes).toBe(4);
    expect(n.url).toBeUndefined();
  });

  it('rejects a MIME type outside the allowlist', () => {
    expect(() => normalizeMedia({ type: 'image', mimeType: 'image/svg+xml', data: png })).toThrow(/not accepted/);
  });

  it('rejects a MIME type that does not match its kind', () => {
    expect(() => normalizeMedia({ type: 'audio', mimeType: 'image/png', data: png })).toThrow(/not accepted/);
  });

  it('requires exactly one of data or url', () => {
    expect(() => normalizeMedia({ type: 'image', mimeType: 'image/png' })).toThrow(/exactly one/);
    expect(() =>
      normalizeMedia({ type: 'image', mimeType: 'image/png', data: png, url: 'https://x.test/a.png' })
    ).toThrow(/exactly one/);
  });

  it('rejects an http-less URL', () => {
    expect(() => normalizeMedia({ type: 'image', mimeType: 'image/png', url: 'ftp://x/a.png' })).toThrow(/url must be/);
  });

  it('rejects empty data', () => {
    expect(() => normalizeMedia({ type: 'image', mimeType: 'image/png', data: '' })).toThrow(/empty/);
  });
});

describe('assertCapabilities', () => {
  const img = (mime = 'image/png') => normalizeMedia({ type: 'image', mimeType: mime, data: png });
  const aud = () => normalizeMedia({ type: 'audio', mimeType: 'audio/wav', data: wav });
  const vid = () => normalizeMedia({ type: 'video', mimeType: 'video/mp4', data: wav });

  it('does nothing for text-only requests, even on unknown models', () => {
    expect(() => assertCapabilities('some/unknown-model', [])).not.toThrow();
  });

  it('fails loudly for media on a model with no capability record', () => {
    expect(() => assertCapabilities('some/unknown-model', [img()])).toThrow(/no multimodal capability record/);
  });

  it('Jev 1.14 accepts PNG images and rejects audio, video and GIF', () => {
    expect(() => assertCapabilities('typesafe/jev-1.14', [img()])).not.toThrow();
    expect(() => assertCapabilities('typesafe/jev-1.14', [aud()])).toThrow(/does not accept audio/);
    expect(() => assertCapabilities('typesafe/jev-1.14', [vid()])).toThrow(/does not accept video/);
    expect(() => assertCapabilities('typesafe/jev-1.14', [img('image/gif')])).toThrow(/only as/);
  });

  it('Jev 1.13 is text-only', () => {
    expect(() => assertCapabilities('typesafe/jev-1.13', [img()])).toThrow(/does not accept image/);
  });

  it('Clef Omni caps images at 4 and video clips at 2', () => {
    const fiveImages = [img(), img(), img(), img(), img()];
    expect(() => assertCapabilities('cloudflare/clef-omni', fiveImages)).toThrow(/at most 4 images/);
    const threeVideos = [vid(), vid(), vid()];
    expect(() => assertCapabilities('cloudflare/clef-omni', threeVideos)).toThrow(/at most 2 video/);
  });

  it('Clef Omni accepts exactly the maximum counts (4 images, 2 videos)', () => {
    expect(() => assertCapabilities('cloudflare/clef-omni', [img(), img(), img(), img()])).not.toThrow();
    expect(() => assertCapabilities('cloudflare/clef-omni', [vid(), vid()])).not.toThrow();
  });

  it('Clef Omni refuses PDFs', () => {
    const pdf = normalizeMedia({ type: 'file', mimeType: 'application/pdf', data: png });
    expect(() => assertCapabilities('cloudflare/clef-omni', [pdf])).toThrow(/does not accept file/);
  });

  it('Clef Omni caps audio plus video at 16 MiB combined', () => {
    const big = (kind: 'audio' | 'video', mime: string) =>
      normalizeMedia({ type: kind, mimeType: mime, data: 'A'.repeat(Math.floor((10 * MiB) / 3) * 4) });
    expect(() =>
      assertCapabilities('cloudflare/clef-omni', [big('audio', 'audio/wav'), big('video', 'video/mp4')])
    ).toThrow(/together exceed/);
  });

  it('Gemini caps PDFs at 50 MiB', () => {
    const huge = normalizeMedia({ type: 'file', mimeType: 'application/pdf', data: 'A'.repeat(Math.ceil((51 * MiB) / 3) * 4) });
    expect(() => assertCapabilities('gemini-decision-2', [huge])).toThrow(/exceeds/);
  });

  it('OpenRouter models refuse URL-referenced media', () => {
    const viaUrl = normalizeMedia({ type: 'image', mimeType: 'image/png', url: 'https://x.test/a.png' });
    expect(() => assertCapabilities('google/gemini-decision-1', [viaUrl])).toThrow(/inline data, not a URL/);
  });

  it('Gemini native accepts URL-referenced media', () => {
    const viaUrl = normalizeMedia({ type: 'image', mimeType: 'image/png', url: 'https://x.test/a.png' });
    expect(() => assertCapabilities('gemini-decision-2', [viaUrl])).not.toThrow();
  });
});

describe('Gemini content blocks', () => {
  it('maps text, image, audio, video and file to documented block types', () => {
    const { blocks, media } = buildGeminiInput([
      { type: 'text', text: 'Ticket:' },
      { type: 'image', mimeType: 'image/png', data: png },
      { type: 'audio', mimeType: 'audio/wav', data: wav },
      { type: 'video', mimeType: 'video/mp4', url: 'https://x.test/v.mp4' },
      { type: 'file', mimeType: 'application/pdf', data: png }
    ]);
    expect(blocks).toEqual([
      { type: 'text', text: 'Ticket:' },
      { type: 'image', data: 'iVBORw==', mime_type: 'image/png' },
      { type: 'audio', data: 'UklGRg==', mime_type: 'audio/wav' },
      { type: 'video', uri: 'https://x.test/v.mp4', mime_type: 'video/mp4' },
      { type: 'document', data: 'iVBORw==', mime_type: 'application/pdf' }
    ]);
    expect(media).toHaveLength(4);
  });

  it('refuses an empty text part', () => {
    expect(() => buildGeminiInput([{ type: 'text', text: '  ' }])).toThrow(JevValidationError);
  });

  it('sends content blocks on the wire and validates capabilities first', async () => {
    const spy = vi.fn(async (_u: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const answers: Record<string, unknown> = {};
      for (const k of Object.keys(body.questions)) answers[k] = { type: 'noul', noul: 0.9, confidence: 0.9 };
      return new Response(JSON.stringify({ answers, usage: { total_input_tokens: 1, total_output_tokens: 0 } }), { status: 200 });
    });
    globalThis.fetch = spy as unknown as typeof fetch;

    const provider = new GeminiDecisionsProvider({ apiKey: 'k', model: 'gemini-decision-2' });
    await provider.execute({
      state: content({ type: 'text', text: 'see image' }, { type: 'image', mimeType: 'image/png', data: png }),
      questions: { ok: { type: 'noul', instructions: 'Is it fine?' } }
    } as any);
    const sent = JSON.parse(String((spy.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(Array.isArray(sent.input)).toBe(true);
    expect(sent.input[1]).toEqual({ type: 'image', data: 'iVBORw==', mime_type: 'image/png' });

    // Invalid media (MIME type does not match kind) never reaches the network.
    spy.mockClear();
    await expect(
      provider.execute({
        state: content({ type: 'audio', mimeType: 'image/png', data: wav } as any),
        questions: { ok: { type: 'noul', instructions: 'x' } }
      } as any)
    ).rejects.toBeInstanceOf(JevValidationError);
    expect(spy).not.toHaveBeenCalled();

    spy.mockClear();
    await expect(
      new GeminiDecisionsProvider({ apiKey: 'k', model: 'unknown/model' }).execute({
        state: content({ type: 'image', mimeType: 'image/png', data: png }),
        questions: { ok: { type: 'noul', instructions: 'x' } }
      } as any)
    ).rejects.toBeInstanceOf(JevValidationError);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('OpenRouter state items', () => {
  it('maps each kind to its documented item shape', () => {
    expect(toOpenRouterItem(normalizeMedia({ type: 'image', mimeType: 'image/png', data: png }))).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,iVBORw==' }
    });
    expect(toOpenRouterItem(normalizeMedia({ type: 'audio', mimeType: 'audio/wav', data: wav }))).toEqual({
      type: 'input_audio',
      input_audio: { data: 'UklGRg==', format: 'wav' }
    });
    expect(toOpenRouterItem(normalizeMedia({ type: 'video', mimeType: 'video/mp4', data: png }))).toEqual({
      type: 'video_url',
      video_url: { url: 'data:video/mp4;base64,iVBORw==' }
    });
    expect(toOpenRouterItem(normalizeMedia({ type: 'file', mimeType: 'application/pdf', data: png }))).toEqual({
      type: 'file',
      file: { file_data: 'data:application/pdf;base64,iVBORw==' }
    });
  });

  it('maps audio/mpeg to mp3 and refuses formats outside the guide list', () => {
    expect(
      (toOpenRouterItem(normalizeMedia({ type: 'audio', mimeType: 'audio/mpeg', data: wav })) as any).input_audio.format
    ).toBe('mp3');
    expect(() => toOpenRouterItem(normalizeMedia({ type: 'audio', mimeType: 'audio/l16', data: wav }))).toThrow(
      /not accepted by OpenRouter/
    );
  });

  it('builds the state array with text as plain strings and checks capabilities', () => {
    const state = buildOpenRouterState('cloudflare/clef-omni', [
      { type: 'text', text: 'Call transcript:' },
      { type: 'audio', mimeType: 'audio/wav', data: wav }
    ]);
    expect(state).toEqual(['Call transcript:', { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }]);
    expect(() =>
      buildOpenRouterState('typesafe/jev-1.14', [{ type: 'audio', mimeType: 'audio/wav', data: wav }])
    ).toThrow(/does not accept audio/);
  });

  it('sends the state array on the wire and surfaces provider errors loudly', async () => {
    const spy = vi.fn(async () => new Response('bad request', { status: 400 }));
    globalThis.fetch = spy as unknown as typeof fetch;
    await expect(
      new OpenRouterProvider({ apiKey: 'k', model: 'typesafe/jev-1.14' }).execute({
        state: content({ type: 'image', mimeType: 'image/png', data: png }),
        questions: { q: { type: 'noul', instructions: 'x' } }
      } as any)
    ).rejects.toBeInstanceOf(JevProviderError);
    const body = JSON.parse(String((spy.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.state).toEqual([{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw==' } }]);
  });
});
