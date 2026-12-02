import assert from 'node:assert/strict';
import test from 'node:test';

import {
    NovelImageResponseError,
    extractImageFromResponse,
    extractImagesFromResponse,
    readImageResponse,
} from '../novel-image-response.js';

function createZipLoader(chunks, secondImage) {
    return async () => ({
        async loadAsync() {
            return {
                files: {
                    ...(secondImage ? { 'second.png': secondImage } : {}),
                    'image.webp': {
                        name: 'image.webp',
                        internalStream() {
                            const handlers = {};
                            return {
                                on(event, handler) {
                                    handlers[event] = handler;
                                    return this;
                                },
                                pause() {},
                                resume() {
                                    chunks.forEach(chunk => handlers.data?.(chunk));
                                    handlers.end?.();
                                },
                            };
                        },
                    },
                },
            };
        },
    });
}

test('rejects a response declared above 128 MiB before reading it', async () => {
    const response = new Response(new Uint8Array([1]), {
        headers: { 'Content-Length': String(128 * 1024 * 1024 + 1) },
    });

    await assert.rejects(readImageResponse(response), NovelImageResponseError);
});

test('cancels an active browser response stream', async () => {
    const response = new Response(new ReadableStream({ start() {} }));
    const controller = new AbortController();
    const pending = readImageResponse(response, controller.signal);

    controller.abort();

    await assert.rejects(pending, error => error.name === 'AbortError');
});

test('preserves the MIME type of raw images', async () => {
    const jpeg = new Uint8Array([0xFF, 0xD8, 0xFF, 0x00]);
    const result = await extractImageFromResponse(jpeg, () => {
        throw new Error('ZIP loader should not run');
    });

    assert.equal(result, `data:image/jpeg;base64,${btoa(String.fromCharCode(...jpeg))}`);
});

test('classifies malformed upstream bodies as invalid ZIP responses', async () => {
    await assert.rejects(
        extractImageFromResponse(new Uint8Array([1, 2, 3]), async () => ({
            async loadAsync() { throw new Error('malformed'); },
        })),
        NovelImageResponseError,
    );
});

test('streams ZIP output and preserves its MIME type', async () => {
    const webp = new Uint8Array([
        0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
    ]);
    const result = await extractImageFromResponse(new Uint8Array([0x50, 0x4B]), createZipLoader([webp]));

    assert.equal(result, `data:image/webp;base64,${btoa(String.fromCharCode(...webp))}`);
});

test('stops ZIP extraction when decompressed output exceeds 128 MiB', async () => {
    const oversizedChunk = { byteLength: 128 * 1024 * 1024 + 1 };

    await assert.rejects(
        extractImageFromResponse(new Uint8Array([0x50, 0x4B]), createZipLoader([oversizedChunk])),
        NovelImageResponseError,
    );
});

test('returns each image with its MIME type when ZIP contains multiple samples', async () => {
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngZip = await (await createZipLoader([png])()).loadAsync();
    const decode = createZipLoader([webp], { ...pngZip.files['image.webp'], name: 'second.png' });
    const result = await extractImagesFromResponse(new Uint8Array([0x50, 0x4b]), decode);
    assert.deepEqual(result, [btoa(String.fromCharCode(...png)), `data:image/webp;base64,${btoa(String.fromCharCode(...webp))}`]);
});

test('a cancelled second ZIP entry leaves the first completed Blob available', async () => {
    const controller = new AbortController();
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    const prior = await (await createZipLoader([png])()).loadAsync();
    const first = { ...prior.files['image.webp'], name: 'sample0.png' };
    const second = {
        name: 'sample1.png',
        internalStream() {
            return { on() { return this; }, pause() {}, resume() { controller.abort(); } };
        },
    };
    const accepted = [];
    const loader = async () => ({ loadAsync: async () => ({ files: [first, second] }) });
    await assert.rejects(extractImagesFromResponse(new Uint8Array([0x50, 0x4b]), loader, controller.signal,
        (blob, index) => accepted.push({ blob, index }), { asBlob: true, sampleCount: 2 }), { name: 'AbortError' });
    assert.deepEqual(accepted.map(sample => sample.index), [0]);
    assert.deepEqual(new Uint8Array(await accepted[0].blob.arrayBuffer()), png);
});
