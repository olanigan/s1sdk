import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  TypeSafeProvider,
  OpenRouterProvider,
  HomesteadProvider,
  JevValidationError,
  type JevDecisionRequest
} from '../src/index.js';

// Sub-2 (DE-114): providers whose wire format cannot carry images must refuse
// them loudly instead of silently dropping the media.

const questions = {} as const;
const imageRequest = {
  state: 'Invoice total is 42',
  questions,
  images: [{ content_type: 'image/png', base64: 'iVBORw0KGgo=' }]
} as unknown as JevDecisionRequest<string, any>;

const emptyImagesRequest = {
  state: 'Invoice total is 42',
  questions,
  images: []
} as unknown as JevDecisionRequest<string, any>;

function stubFetchOk() {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ answers: {}, usage: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const providers: Array<[string, () => { execute: (r: any) => Promise<unknown> }]> = [
  ['typesafe', () => new TypeSafeProvider({ apiKey: 'test-key' })],
  ['openrouter', () => new OpenRouterProvider({ apiKey: 'test-key' })],
  ['homestead', () => new HomesteadProvider({ endpoint: 'http://127.0.0.1:18765/v1/systemone' })]
];

describe.each(providers)('%s provider image guard (Sub-2)', (_id, make) => {
  it('rejects non-empty images with JevValidationError', async () => {
    const fetchMock = stubFetchOk();
    await expect(make().execute(imageRequest)).rejects.toBeInstanceOf(JevValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names the provider and the image count in the error', async () => {
    stubFetchOk();
    await expect(make().execute(imageRequest)).rejects.toThrow(/does not accept images.*1 image/);
  });

  it('does not treat an empty images array as media', async () => {
    stubFetchOk();
    await make()
      .execute(emptyImagesRequest)
      .catch((err: unknown) => {
        // Any failure must be unrelated to the image guard.
        expect(String((err as Error).message)).not.toMatch(/does not accept images/);
      });
  });
});
