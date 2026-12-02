const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;

export class NovelImageResponseError extends Error {
    constructor(message) {
        super(message);
        this.name = 'NovelImageResponseError';
    }
}

function createAbortError() {
    const error = new Error('已取消');
    error.name = 'AbortError';
    return error;
}

function detectImageMime(bytes) {
    const isPng = bytes.length >= 8
        && [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A].every((value, index) => bytes[index] === value);
    const isJpeg = bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;
    const isWebp = bytes.length >= 12
        && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
        && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP';
    if (isPng) return 'image/png';
    if (isJpeg) return 'image/jpeg';
    if (isWebp) return 'image/webp';
    return null;
}

function bytesToBase64(bytes) {
    const parts = [];
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        parts.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
    }
    return btoa(parts.join(''));
}

export function formatImageBase64(base64, mime) {
    return mime === 'image/png' ? base64 : `data:${mime};base64,${base64}`;
}

export async function readImageResponse(response, signal) {
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
        await response.body?.cancel().catch((caughtError) => { console.debug({ source: import.meta.url, operation: "readImageResponse" }, caughtError); });
        throw new NovelImageResponseError('图片响应超过 128 MiB 限制');
    }

    if (!response.body?.getReader) {
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > MAX_RESPONSE_BYTES) {
            throw new NovelImageResponseError('图片响应超过 128 MiB 限制');
        }
        return new Uint8Array(buffer);
    }

    const reader = response.body.getReader();
    let aborted = false;
    const abort = () => {
        aborted = true;
        reader.cancel(createAbortError()).catch((caughtError) => { console.debug({ source: import.meta.url, operation: "abort" }, caughtError); });
    };
    if (signal?.aborted) {
        abort();
        throw createAbortError();
    }
    signal?.addEventListener('abort', abort, { once: true });

    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_RESPONSE_BYTES) {
                await reader.cancel();
                throw new NovelImageResponseError('图片响应超过 128 MiB 限制');
            }
            chunks.push(value);
        }
        if (aborted) throw createAbortError();
    } finally {
        signal?.removeEventListener('abort', abort);
        reader.releaseLock();
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    chunks.forEach(chunk => {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    });
    return bytes;
}

function readZipImageEntry(file, signal, byteBudget) {
    return new Promise((resolve, reject) => {
        const stream = file.internalStream('uint8array');
        const chunks = [];
        let total = 0;
        let settled = false;

        const cleanup = () => signal?.removeEventListener('abort', abort);
        const fail = (error) => {
            if (settled) return;
            settled = true;
            stream.pause();
            cleanup();
            reject(error);
        };
        const abort = () => fail(createAbortError());

        stream.on('data', chunk => {
            if (settled) return;
            total += chunk.byteLength;
            if (total > byteBudget) {
                fail(new NovelImageResponseError('图片解压结果超过 128 MiB 限制'));
                return;
            }
            chunks.push(chunk);
        });
        stream.on('error', error => {
            if (error?.name === 'AbortError') fail(error);
            else fail(new NovelImageResponseError('ZIP 图片解压失败'));
        });
        stream.on('end', () => {
            if (settled) return;
            settled = true;
            cleanup();
            if (chunks.length === 1) {
                resolve(chunks[0]);
                return;
            }
            const bytes = new Uint8Array(total);
            let offset = 0;
            chunks.forEach(chunk => {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            });
            resolve(bytes);
        });

        if (signal?.aborted) abort();
        else {
            signal?.addEventListener('abort', abort, { once: true });
            stream.resume();
        }
    });
}

async function extractImages(responseData, loadJSZip, signal, { firstOnly, onSample, asBlob, sampleCount } = {}) {
    if (signal?.aborted) throw createAbortError();
    const format = (bytes, mime) => asBlob ? new Blob([bytes], { type: mime }) : formatImageBase64(bytesToBase64(bytes), mime);
    const rawMime = detectImageMime(responseData);
    if (rawMime) {
        const formatted = format(responseData, rawMime);
        onSample?.(formatted, 0);
        return [formatted];
    }

    const JSZip = await loadJSZip();
    let zip;
    try {
        zip = await JSZip.loadAsync(responseData);
    } catch {
        throw new NovelImageResponseError('NovelAI 返回的 ZIP 格式无效');
    }
    if (signal?.aborted) throw createAbortError();
    const entries = Object.values(zip.files).filter(item => !item.dir && /\.(png|jpe?g|webp)$/i.test(item.name));
    if (!entries.length) throw new NovelImageResponseError('ZIP 无图片');
    const images = [];
    let remainingBytes = MAX_DECOMPRESSED_BYTES;
    for (const entry of firstOnly ? entries.slice(0, 1) : entries) {
        if (images.length === sampleCount) throw new NovelImageResponseError('ZIP 图片数量超过请求数量');
        const image = await readZipImageEntry(entry, signal, remainingBytes);
        remainingBytes -= image.byteLength;
        const mime = detectImageMime(image);
        if (!mime) throw new NovelImageResponseError('ZIP 内图片格式无效');
        const formatted = format(image, mime);
        onSample?.(formatted, images.length);
        images.push(formatted);
    }
    return images;
}

export function extractImagesFromResponse(responseData, loadJSZip, signal, onSample, options) {
    return extractImages(responseData, loadJSZip, signal, { ...options, onSample });
}

export async function extractImageFromResponse(responseData, loadJSZip, signal) {
    const [image] = await extractImages(responseData, loadJSZip, signal, { firstOnly: true });
    return image;
}
