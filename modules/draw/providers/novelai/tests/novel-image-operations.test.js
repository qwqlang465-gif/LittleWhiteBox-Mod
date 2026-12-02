import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import {
    DIRECTOR_TOOL_TYPES,
    INPAINTING_MODEL_MAP,
    buildNovelDirectorToolRequest,
    buildNovelEnhanceRequest,
    buildNovelImage2ImageRequest,
    buildNovelInpaintRequest,
    buildNovelRequestInspectorSnapshot,
    buildNovelUpscaleRequest,
    decodeImageMetadataFromBase64,
    resolveInpaintingModel,
    roundDeclaredBlurSigma,
    validateRealImageBase64,
} from '../novel-image-operations.js';
import { extractImageFromResponse } from '../novel-image-response.js';
import adapter from '../../../server/providers/novelai/adapter.js';

function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (const byte of bytes) {
        crc ^= byte;
        for (let i = 0; i < 8; i++) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
        }
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function makePngChunk(type, data) {
    const chunk = new Uint8Array(12 + data.length);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
    chunk.set(data, 8);
    view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)), false);
    return chunk;
}

function makeRealPngBytes(width, height) {
    const ihdr = new Uint8Array(13);
    const iv = new DataView(ihdr.buffer);
    iv.setUint32(0, width, false);
    iv.setUint32(4, height, false);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA

    const rowSize = 1 + width * 4;
    const raw = new Uint8Array(rowSize * height);
    const compressed = new Uint8Array(zlib.deflateSync(raw));

    const sig = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const ihdrChunk = makePngChunk('IHDR', ihdr);
    const idatChunk = makePngChunk('IDAT', compressed);
    const iendChunk = makePngChunk('IEND', new Uint8Array(0));

    const out = new Uint8Array(sig.length + ihdrChunk.length + idatChunk.length + iendChunk.length);
    let offset = 0;
    for (const part of [sig, ihdrChunk, idatChunk, iendChunk]) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

function bytesToBase64(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}

function makeFakeHeaderOnlyPngBase64(width, height) {
    const buf = new Uint8Array(24);
    buf.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], 0);
    buf.set([0x49, 0x48, 0x44, 0x52], 12);
    const view = new DataView(buf.buffer);
    view.setUint32(16, width, false);
    view.setUint32(20, height, false);
    return bytesToBase64(buf);
}

function makeStoredZip(name, contentBytes) {
    const nameBytes = new TextEncoder().encode(name);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint32(18, contentBytes.length, true);
    lv.setUint32(22, contentBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint32(20, contentBytes.length, true);
    cv.setUint32(24, contentBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cd.set(nameBytes, 46);

    const cdOffset = local.length + contentBytes.length;
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, 1, true);
    ev.setUint16(10, 1, true);
    ev.setUint32(12, cd.length, true);
    ev.setUint32(16, cdOffset, true);

    const out = new Uint8Array(cdOffset + cd.length + eocd.length);
    out.set(local, 0);
    out.set(contentBytes, local.length);
    out.set(cd, cdOffset);
    out.set(eocd, cdOffset + cd.length);
    return out;
}

const REAL_PNG_64_64_BYTES = makeRealPngBytes(64, 64);
const REAL_PNG_64_64 = bytesToBase64(REAL_PNG_64_64_BYTES);
const REAL_PNG_128_128 = bytesToBase64(makeRealPngBytes(128, 128));

const BASE_ARGS = {
    scene: '1girl, sunny meadow',
    characterPrompts: [{ prompt: 'blonde hair', uc: 'bad eyes', center: { x: 0.3, y: 0.5 } }],
    negativePrompt: 'lowres',
    params: { model: 'nai-diffusion-4-5-full', width: 64, height: 64, steps: 28, scale: 7, sampler: 'k_euler_ancestral', scheduler: 'karras' },
    seed: 12345,
};

test('validateRealImageBase64 decodes real PNG and rejects forged headers, truncated images, and corrupt bitstreams', async () => {
    const meta = await validateRealImageBase64(`data:image/png;base64,${REAL_PNG_64_64}`);
    assert.equal(meta.mime, 'image/png');
    assert.equal(meta.width, 64);
    assert.equal(meta.height, 64);

    // 24-byte header-only fake PNG must be rejected
    const fakeHeader = makeFakeHeaderOnlyPngBase64(64, 64);
    assert.throws(() => decodeImageMetadataFromBase64(fakeHeader), /不是完整有效/);
    await assert.rejects(() => validateRealImageBase64(fakeHeader), /不是完整有效/);

    // Truncated real PNG (missing IEND) must be rejected
    const truncated = bytesToBase64(REAL_PNG_64_64_BYTES.slice(0, -12));
    await assert.rejects(() => validateRealImageBase64(truncated), /不是完整有效/);

    // PNG with valid container chunks but corrupt IDAT zlib bitstream must fail real pixel decoding
    const ihdr = new Uint8Array(13);
    const iv = new DataView(ihdr.buffer);
    iv.setUint32(0, 64, false);
    iv.setUint32(4, 64, false);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const sig = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const c1 = makePngChunk('IHDR', ihdr);
    const c2 = makePngChunk('IDAT', new Uint8Array([0xFF, 0x00, 0xAA, 0x55]));
    const c3 = makePngChunk('IEND', new Uint8Array(0));
    const corrupt = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
    corrupt.set(sig, 0);
    corrupt.set(c1, sig.length);
    corrupt.set(c2, sig.length + c1.length);
    corrupt.set(c3, sig.length + c1.length + c2.length);
    await assert.rejects(() => validateRealImageBase64(bytesToBase64(corrupt)), /像素解码失败/);
});

test('Image2Image validates real image bytes and builds official img2img payload', () => {
    const req = buildNovelImage2ImageRequest({
        ...BASE_ARGS,
        image: `data:image/png;base64,${REAL_PNG_64_64}`,
        strength: 0.65,
        noise: 0.15,
        colorCorrect: true,
    });
    assert.equal(req.action, 'img2img');
    assert.equal(req.parameters.image, REAL_PNG_64_64);
    assert.equal(req.parameters.strength, 0.65);
    assert.equal(req.parameters.noise, 0.15);
    assert.equal(req.parameters.color_correct, true);
    assert.equal(req.parameters.add_original_image, true);
});

test('Inpainting uses explicit allowlist and validates real image & mask dimensions', () => {
    assert.equal(INPAINTING_MODEL_MAP['nai-diffusion-4-5-full'], 'nai-diffusion-4-5-full-inpainting');
    assert.equal(resolveInpaintingModel('nai-diffusion-5-full'), 'nai-diffusion-5-full');
    assert.throws(() => resolveInpaintingModel('nai-diffusion-5-full-medium'), /不支持官方 Inpainting/);

    assert.throws(
        () => buildNovelInpaintRequest({ ...BASE_ARGS, image: REAL_PNG_64_64, mask: REAL_PNG_128_128 }),
        /实际尺寸.*不一致/,
    );
    assert.throws(
        () => buildNovelInpaintRequest({ ...BASE_ARGS, image: REAL_PNG_128_128, mask: REAL_PNG_128_128 }),
        /必须与目标画布/,
    );

    const req = buildNovelInpaintRequest({
        ...BASE_ARGS,
        image: REAL_PNG_64_64,
        mask: REAL_PNG_64_64,
        strength: 0.8,
        noise: 0.1,
    });
    assert.equal(req.action, 'infill');
    assert.equal(req.model, 'nai-diffusion-4-5-full-inpainting');
    assert.equal(req.parameters.mask, REAL_PNG_64_64);
    assert.equal(req.parameters.img2img.strength, 0.8);
});

test('Enhance and Upscale enforce official declared_blur_sigma rounding', () => {
    assert.equal(roundDeclaredBlurSigma(0.32), 0.3);
    assert.equal(roundDeclaredBlurSigma(0.47), 0.45);

    const enhance = buildNovelEnhanceRequest({ ...BASE_ARGS, image: REAL_PNG_64_64, declaredBlurSigma: 0.36 });
    assert.equal(enhance.action, 'img2img');
    assert.equal(enhance.parameters.upscaled_enhance, true);
    assert.equal(enhance.parameters.upscale.declared_blur_sigma, 0.35);

    const upscale = buildNovelUpscaleRequest({ image: REAL_PNG_64_64, model: 'nai-diffusion-4-5-full', declaredBlurSigma: 0.44 });
    assert.equal(upscale.image, REAL_PNG_64_64);
    assert.equal(upscale.declared_blur_sigma, 0.45);
});

test('Director Tools validate req_type, integer dimensions, and defry 0..5', () => {
    assert.ok(DIRECTOR_TOOL_TYPES.includes('bg-removal'));
    assert.throws(() => buildNovelDirectorToolRequest({ reqType: 'unknown', image: REAL_PNG_64_64, width: 64, height: 64 }), /不支持/);
    const colorize = buildNovelDirectorToolRequest({
        reqType: 'colorize',
        image: REAL_PNG_64_64,
        width: 64,
        height: 64,
        prompt: 'vibrant anime colors',
        defry: 9,
    });
    assert.equal(colorize.req_type, 'colorize');
    assert.equal(colorize.defry, 5);
});

test('Request Inspector redacts api_key, access_token, refresh_token, cookie, and URL query secrets case-insensitively', () => {
    const upscaleReq = buildNovelUpscaleRequest({ image: REAL_PNG_64_64, model: 'nai-diffusion-4-5-full', declaredBlurSigma: 0.3 });
    const upscaleSnap = buildNovelRequestInspectorSnapshot({
        endpoint: 'https://image.novelai.net/ai/upscale?api_key=URL_KEY_123&token=URL_TOK_456',
        transport: 'upscale',
        payload: upscaleReq,
    });
    assert.equal(upscaleSnap.action, 'upscale');
    assert.ok(!upscaleSnap.endpoint.includes('URL_KEY_123'));
    assert.ok(!upscaleSnap.endpoint.includes('URL_TOK_456'));

    const secretSnap = buildNovelRequestInspectorSnapshot({
        endpoint: '/ai/augment-image',
        transport: 'augment-image',
        payload: {
            req_type: 'lineart',
            width: 64,
            height: 64,
            image: REAL_PNG_64_64,
            api_key: 'SECRET_API_KEY',
            Access_Token: 'SECRET_ACCESS',
            refresh_token: 'SECRET_REFRESH',
            Cookie: 'session=SECRET_COOKIE',
            Authorization: 'Bearer SECRET_BEARER',
            callback: 'https://example.com/hook?access_token=QUERY_SECRET',
        },
    });
    assert.equal(secretSnap.action, 'augment-image');
    assert.equal(secretSnap.directorTool.req_type, 'lineart');
    for (const secret of ['SECRET_API_KEY', 'SECRET_ACCESS', 'SECRET_REFRESH', 'SECRET_COOKIE', 'SECRET_BEARER', 'QUERY_SECRET', REAL_PNG_64_64]) {
        assert.ok(!secretSnap.redactedRequestJson.includes(secret), `Secret leaked: ${secret}`);
    }
});

test('Upscale and Director Tools execute end-to-end against synthetic HTTP server (both ZIP and raw PNG responses)', async () => {
    const receivedRequests = [];
    const zipResponse = makeStoredZip('upscaled.png', REAL_PNG_64_64_BYTES);

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = JSON.parse(globalThis.Buffer.concat(chunks).toString('utf8'));
            receivedRequests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
            if (req.url === '/ai/upscale') {
                res.writeHead(200, { 'Content-Type': 'application/zip' });
                res.end(zipResponse);
            } else if (req.url === '/ai/augment-image') {
                // Non-ZIP raw PNG binary response
                res.writeHead(200, { 'Content-Type': 'image/png' });
                res.end(REAL_PNG_64_64_BYTES);
            } else {
                res.writeHead(404);
                res.end();
            }
        });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
        const upscalePayload = buildNovelUpscaleRequest({ image: REAL_PNG_64_64, model: 'nai-diffusion-4-5-full', declaredBlurSigma: 0.3 });
        const directorPayload = buildNovelDirectorToolRequest({ reqType: 'lineart', image: REAL_PNG_64_64, width: 64, height: 64 });

        const normalized = adapter.normalize(
            { key: 'synth-key' },
            [
                { request: { transport: 'upscale', url: `http://127.0.0.1:${port}/ai/upscale`, payload: upscalePayload }, timeout: 10000 },
                { request: { transport: 'augment-image', url: `http://127.0.0.1:${port}/ai/augment-image`, payload: directorPayload }, timeout: 10000 },
            ],
            { parseTimeout: (v) => v, parseUrl: (u) => u },
        );
        assert.equal(normalized.error, undefined);

        // 1. Server adapter execution for /ai/upscale (ZIP response)
        const upscaleOut = await adapter.execute({ context: normalized.context, item: normalized.items[0] });
        assert.equal(upscaleOut.mime, 'image/png');
        assert.deepEqual(new Uint8Array(upscaleOut.buffer), REAL_PNG_64_64_BYTES);

        // 2. Server adapter execution for /ai/augment-image (raw non-ZIP PNG response)
        const directorOut = await adapter.execute({ context: normalized.context, item: normalized.items[1] });
        assert.equal(directorOut.mime, 'image/png');
        assert.deepEqual(new Uint8Array(directorOut.buffer), REAL_PNG_64_64_BYTES);

        assert.equal(receivedRequests[0].auth, 'Bearer synth-key');
        assert.equal(receivedRequests[0].body.declared_blur_sigma, 0.3);
        assert.equal(receivedRequests[1].body.req_type, 'lineart');

        // 3. Browser-direct response parser skips JSZip for raw PNG bytes
        let zipLoaderCalled = false;
        const rawExtracted = await extractImageFromResponse(REAL_PNG_64_64_BYTES, async () => {
            zipLoaderCalled = true;
            throw new Error('Should not invoke JSZip on raw PNG');
        });
        assert.equal(zipLoaderCalled, false);
        assert.equal(rawExtracted, REAL_PNG_64_64);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
