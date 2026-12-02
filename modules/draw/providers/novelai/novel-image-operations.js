import { buildNovelAIRequestBody } from './compiler.js';

export const DIRECTOR_TOOL_TYPES = Object.freeze([
    'lineart',
    'sketch',
    'colorize',
    'emotion',
    'declutter',
    'bg-removal',
]);

export const UPSCALE_BLUR_SIGMA_VALUES = Object.freeze([0.0, 0.30, 0.35, 0.40, 0.45, 0.50]);

export const INPAINTING_MODEL_MAP = Object.freeze({
    'nai-diffusion-3': 'nai-diffusion-3-inpainting',
    'nai-diffusion-3-inpainting': 'nai-diffusion-3-inpainting',
    'nai-diffusion-furry-3': 'nai-diffusion-furry-3-inpainting',
    'nai-diffusion-furry-3-inpainting': 'nai-diffusion-furry-3-inpainting',
    'nai-diffusion-4-full': 'nai-diffusion-4-full-inpainting',
    'nai-diffusion-4-full-inpainting': 'nai-diffusion-4-full-inpainting',
    'nai-diffusion-4-curated-preview': 'nai-diffusion-4-curated-inpainting',
    'nai-diffusion-4-curated-inpainting': 'nai-diffusion-4-curated-inpainting',
    'nai-diffusion-4-5-full': 'nai-diffusion-4-5-full-inpainting',
    'nai-diffusion-4-5-full-inpainting': 'nai-diffusion-4-5-full-inpainting',
    'nai-diffusion-4-5-curated': 'nai-diffusion-4-5-curated-inpainting',
    'nai-diffusion-4-5-curated-inpainting': 'nai-diffusion-4-5-curated-inpainting',
    'nai-diffusion-5-full': 'nai-diffusion-5-full',
    'nai-diffusion-5-curated': 'nai-diffusion-5-curated',
});

function decodeBase64ToBytes(base64, label) {
    const clean = base64.replace(/\s+/g, '');
    if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
        throw new Error(`${label} Base64 编码格式无效`);
    }
    if (typeof globalThis.Buffer !== 'undefined') {
        const buf = globalThis.Buffer.from(clean, 'base64');
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function readU16BE(bytes, offset) {
    return (bytes[offset] << 8) | bytes[offset + 1];
}

function readU32BE(bytes, offset) {
    return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function readU16LE(bytes, offset) {
    return bytes[offset] | (bytes[offset + 1] << 8);
}

function parsePngDimensions(bytes) {
    if (bytes.length < 45) return null;
    const sig = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    if (!sig.every((b, i) => bytes[i] === b)) return null;
    if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null;
    const width = readU32BE(bytes, 16);
    const height = readU32BE(bytes, 20);
    if (width <= 0 || height <= 0) return null;

    // Verify complete PNG chunk chain including at least one IDAT and trailing IEND.
    let offset = 8;
    let hasIdat = false;
    let hasIend = false;
    while (offset + 12 <= bytes.length) {
        const chunkLen = readU32BE(bytes, offset);
        const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
        const next = offset + 12 + chunkLen;
        if (next > bytes.length) return null;
        if (type === 'IDAT' && chunkLen > 0) hasIdat = true;
        if (type === 'IEND') {
            hasIend = true;
            break;
        }
        offset = next;
    }
    return hasIdat && hasIend ? { mime: 'image/png', width, height } : null;
}

function parseJpegDimensions(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return null;
    // Reject truncated JPEG without EOI marker (0xFF 0xD9).
    if (bytes[bytes.length - 2] !== 0xFF || bytes[bytes.length - 1] !== 0xD9) return null;
    let offset = 2;
    while (offset + 4 < bytes.length) {
        if (bytes[offset] !== 0xFF) return null;
        while (offset < bytes.length && bytes[offset] === 0xFF) offset++;
        if (offset >= bytes.length) break;
        const marker = bytes[offset++];
        if (marker === 0xD9 || marker === 0xDA) break;
        if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue;
        if (offset + 2 > bytes.length) break;
        const segLen = readU16BE(bytes, offset);
        if (segLen < 2 || offset + segLen > bytes.length) break;
        const isSof = (marker >= 0xC0 && marker <= 0xC3)
            || (marker >= 0xC5 && marker <= 0xC7)
            || (marker >= 0xC9 && marker <= 0xCB)
            || (marker >= 0xCD && marker <= 0xCF);
        if (isSof && segLen >= 7) {
            const height = readU16BE(bytes, offset + 3);
            const width = readU16BE(bytes, offset + 5);
            return width > 0 && height > 0 ? { mime: 'image/jpeg', width, height } : null;
        }
        offset += segLen;
    }
    return null;
}

function parseWebpDimensions(bytes) {
    if (bytes.length < 30) return null;
    const riff = String.fromCharCode(...bytes.slice(0, 4));
    const webp = String.fromCharCode(...bytes.slice(8, 12));
    if (riff !== 'RIFF' || webp !== 'WEBP') return null;
    const riffSize = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
    if (bytes.length < riffSize + 8) return null;
    const chunk = String.fromCharCode(...bytes.slice(12, 16));
    if (chunk === 'VP8 ' && bytes.length >= 30) {
        const width = readU16LE(bytes, 26) & 0x3FFF;
        const height = readU16LE(bytes, 28) & 0x3FFF;
        return width > 0 && height > 0 ? { mime: 'image/webp', width, height } : null;
    }
    if (chunk === 'VP8L' && bytes.length >= 25) {
        const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24];
        const bits = b0 | (b1 << 8) | (b2 << 16) | (b3 << 24);
        const width = (bits & 0x3FFF) + 1;
        const height = ((bits >> 14) & 0x3FFF) + 1;
        return width > 0 && height > 0 ? { mime: 'image/webp', width, height } : null;
    }
    if (chunk === 'VP8X' && bytes.length >= 30) {
        const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
        const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
        return width > 0 && height > 0 ? { mime: 'image/webp', width, height } : null;
    }
    return null;
}

/**
 * Validates Base64 image encoding, container completeness, and extracts real pixel dimensions.
 */
export function decodeImageMetadataFromBase64(input, label = '图片') {
    const raw = String(input || '').trim();
    if (!raw) throw new Error(`${label}不能为空`);
    const stripped = raw.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
    const bytes = decodeBase64ToBytes(stripped, label);
    const meta = parsePngDimensions(bytes) || parseJpegDimensions(bytes) || parseWebpDimensions(bytes);
    if (!meta) {
        throw new Error(`${label}不是完整有效的 PNG / JPEG / WEBP 图片`);
    }
    return {
        base64: stripped,
        mime: meta.mime,
        width: meta.width,
        height: meta.height,
        byteLength: bytes.length,
        bytes,
    };
}

/**
 * Performs real pixel decoding using browser `createImageBitmap` or project WASM decoder
 * to reject forged headers or corrupt bitstreams before any paid request is sent.
 */
export async function validateRealImageBase64(input, label = '图片') {
    const meta = decodeImageMetadataFromBase64(input, label);
    if (typeof globalThis.createImageBitmap === 'function') {
        const bitmap = await globalThis.createImageBitmap(new Blob([meta.bytes], { type: meta.mime })).catch(() => null);
        if (!bitmap || bitmap.width !== meta.width || bitmap.height !== meta.height) {
            bitmap?.close?.();
            throw new Error(`${label}像素解码失败，图片已损坏或被截断`);
        }
        bitmap.close?.();
        return meta;
    }
    const { isDecodableImage } = await import('../../server/providers/image-decoder.mjs');
    const ok = await isDecodableImage(meta.bytes, meta.mime);
    if (!ok) {
        throw new Error(`${label}像素解码失败，图片已损坏或被截断`);
    }
    return meta;
}

export function stripBase64ImageData(input, label = '图片') {
    return decodeImageMetadataFromBase64(input, label).base64;
}

function clampRange(value, min, max, fallback, name) {
    if (value === undefined || value === null || value === '') return fallback;
    const num = Number(value);
    if (!Number.isFinite(num)) throw new RangeError(`${name} 必须是有效数字`);
    return Math.min(max, Math.max(min, num));
}

export function roundDeclaredBlurSigma(value = 0) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 0.0;
    let best = UPSCALE_BLUR_SIGMA_VALUES[0];
    let bestDiff = Math.abs(num - best);
    for (const candidate of UPSCALE_BLUR_SIGMA_VALUES) {
        const diff = Math.abs(num - candidate);
        if (diff < bestDiff) {
            best = candidate;
            bestDiff = diff;
        }
    }
    return best;
}

export function resolveInpaintingModel(model) {
    const id = String(model || '').trim() || 'nai-diffusion-4-5-full';
    if (!Object.hasOwn(INPAINTING_MODEL_MAP, id)) {
        throw new Error(`模型 ${id} 不支持官方 Inpainting`);
    }
    return INPAINTING_MODEL_MAP[id];
}

export function buildNovelImage2ImageRequest({
    image,
    strength = 0.7,
    noise = 0,
    extraNoiseSeed,
    colorCorrect = false,
    ...generationArgs
}) {
    const base = buildNovelAIRequestBody(generationArgs);
    const imgMeta = decodeImageMetadataFromBase64(image, '原始图片');
    const resolvedStrength = clampRange(strength, 0.01, 0.99, 0.7, 'strength');
    const resolvedNoise = clampRange(noise, 0, 0.99, 0, 'noise');
    const noiseSeed = extraNoiseSeed !== undefined && Number.isInteger(Number(extraNoiseSeed))
        ? Number(extraNoiseSeed)
        : base.parameters.seed;

    return {
        ...base,
        action: 'img2img',
        parameters: {
            ...base.parameters,
            image: imgMeta.base64,
            strength: resolvedStrength,
            noise: resolvedNoise,
            extra_noise_seed: noiseSeed,
            color_correct: Boolean(colorCorrect),
            add_original_image: true,
        },
    };
}

export function buildNovelInpaintRequest({
    image,
    mask,
    maskWidth,
    maskHeight,
    strength = 0.7,
    noise = 0,
    extraNoiseSeed,
    colorCorrect = false,
    ...generationArgs
}) {
    const base = buildNovelAIRequestBody(generationArgs);
    const inpaintModel = resolveInpaintingModel(base.model);
    const targetWidth = base.parameters.width;
    const targetHeight = base.parameters.height;

    const srcMeta = decodeImageMetadataFromBase64(image, '原图');
    const maskMeta = decodeImageMetadataFromBase64(mask, 'Mask 蒙版');

    if (maskWidth !== undefined && maskHeight !== undefined) {
        if (Number(maskWidth) !== maskMeta.width || Number(maskHeight) !== maskMeta.height) {
            throw new RangeError(
                `传入的 Mask 尺寸 (${maskWidth}×${maskHeight}) 与实际解码尺寸 (${maskMeta.width}×${maskMeta.height}) 不一致`,
            );
        }
    }
    if (srcMeta.width !== maskMeta.width || srcMeta.height !== maskMeta.height) {
        throw new RangeError(
            `原图实际尺寸 (${srcMeta.width}×${srcMeta.height}) 与 Mask 实际尺寸 (${maskMeta.width}×${maskMeta.height}) 不一致`,
        );
    }
    if (srcMeta.width !== targetWidth || srcMeta.height !== targetHeight) {
        throw new RangeError(
            `原图/Mask 尺寸 (${srcMeta.width}×${srcMeta.height}) 必须与目标画布 (${targetWidth}×${targetHeight}) 一致`,
        );
    }

    const resolvedStrength = clampRange(strength, 0.01, 0.99, 0.7, 'strength');
    const resolvedNoise = clampRange(noise, 0, 0.99, 0, 'noise');
    const noiseSeed = extraNoiseSeed !== undefined && Number.isInteger(Number(extraNoiseSeed))
        ? Number(extraNoiseSeed)
        : base.parameters.seed;

    return {
        ...base,
        model: inpaintModel,
        action: 'infill',
        parameters: {
            ...base.parameters,
            image: srcMeta.base64,
            mask: maskMeta.base64,
            add_original_image: true,
            img2img: {
                strength: resolvedStrength,
                noise: resolvedNoise,
                extra_noise_seed: noiseSeed,
                color_correct: Boolean(colorCorrect),
            },
        },
    };
}

export function buildNovelEnhanceRequest({
    image,
    strength = 0.2,
    noise = 0,
    declaredBlurSigma = 0,
    ...generationArgs
}) {
    const img2img = buildNovelImage2ImageRequest({
        image,
        strength,
        noise,
        ...generationArgs,
    });
    return {
        ...img2img,
        parameters: {
            ...img2img.parameters,
            upscaled_enhance: true,
            upscale: {
                declared_blur_sigma: roundDeclaredBlurSigma(declaredBlurSigma),
            },
        },
    };
}

export function buildNovelUpscaleRequest({
    image,
    model = 'nai-diffusion-4-5-full',
    declaredBlurSigma = 0,
}) {
    const cleanImage = stripBase64ImageData(image, '待放大图片');
    const normalizedModel = String(model || '').trim();
    if (!normalizedModel) throw new Error('Upscale 必须指定模型名称');
    return {
        image: cleanImage,
        model: normalizedModel,
        declared_blur_sigma: roundDeclaredBlurSigma(declaredBlurSigma),
    };
}

export function buildNovelDirectorToolRequest({
    reqType,
    image,
    width,
    height,
    prompt = '',
    defry = 0,
}) {
    const type = String(reqType || '').trim();
    if (!DIRECTOR_TOOL_TYPES.includes(type)) {
        throw new Error(`不支持的 Director Tool 类型：${type}`);
    }
    const cleanImage = stripBase64ImageData(image, '输入图片');
    const w = Number(width);
    const h = Number(height);
    if (!Number.isInteger(w) || w <= 0 || !Number.isInteger(h) || h <= 0) {
        throw new RangeError('Director Tool 必须提供有效的正整数 width 与 height');
    }
    const clampedDefry = Math.round(clampRange(defry, 0, 5, 0, 'defry'));
    return {
        req_type: type,
        image: cleanImage,
        width: w,
        height: h,
        ...(prompt ? { prompt: String(prompt) } : {}),
        ...(type === 'colorize' || type === 'emotion' ? { defry: clampedDefry } : {}),
    };
}

const REDACT_IMAGE_KEYS = new Set(['image', 'mask', 'data', 'reference_image', 'controlnet_condition']);
const REDACT_IMAGE_ARRAY_KEYS = new Set(['director_reference_images', 'reference_image_multiple']);
const REDACT_SECRET_KEYS = new Set([
    'cache_secret_key',
    'apikey',
    'api_key',
    'authorization',
    'token',
    'access_token',
    'refresh_token',
    'cookie',
    'set-cookie',
    'secret',
    'key',
]);

const URL_SECRET_PARAM = /^([?&]|&)?(api_key|apikey|access_token|refresh_token|token|key|secret|authorization|cookie)$/i;

export function redactUrlSecrets(urlString) {
    const raw = String(urlString || '');
    if (!raw.includes('?')) return raw;
    try {
        const url = new URL(raw, 'https://redacted.local');
        let changed = false;
        for (const key of [...url.searchParams.keys()]) {
            if (URL_SECRET_PARAM.test(key)) {
                url.searchParams.set(key, 'REDACTED');
                changed = true;
            }
        }
        if (!changed) return raw;
        return /^https?:\/\//i.test(raw) ? url.toString() : `${url.pathname}${url.search}${url.hash}`;
    } catch {
        return raw.replace(/([?&])(api_key|apikey|access_token|refresh_token|token|key|secret|authorization|cookie)=([^&#]*)/gi, '$1$2=REDACTED');
    }
}

function redactPayloadValue(key, value) {
    const lowerKey = String(key || '').toLowerCase();
    if (typeof value === 'string') {
        if (REDACT_IMAGE_KEYS.has(lowerKey)) {
            return `<redacted:${value.length}chars>`;
        }
        if (REDACT_SECRET_KEYS.has(lowerKey)) {
            return '[REDACTED:SECRET]';
        }
        if (/^Bearer\s+\S+/i.test(value)) {
            return 'Bearer [REDACTED:SECRET]';
        }
        if (value.includes('?') && /(?:api_key|apikey|access_token|refresh_token|token|key|secret|authorization|cookie)=/i.test(value)) {
            return redactUrlSecrets(value);
        }
    }
    if (Array.isArray(value)) {
        if (REDACT_IMAGE_ARRAY_KEYS.has(lowerKey)) {
            return value.map((item) => `<redacted:${String(item || '').length}chars>`);
        }
        return value.map((item) => redactPayloadValue(key, item));
    }
    if (value && typeof value === 'object') {
        const out = {};
        for (const [childKey, childVal] of Object.entries(value)) {
            out[childKey] = redactPayloadValue(childKey, childVal);
        }
        return out;
    }
    return value;
}

/**
 * Builds a complete, secret-redacted Request Inspector snapshot directly from
 * the exact compiled request payload that will be sent to NovelAI.
 */
export function buildNovelRequestInspectorSnapshot({
    endpoint = '/ai/generate-image',
    transport = 'json',
    payload,
}) {
    if (!payload || typeof payload !== 'object') {
        throw new Error('Request Inspector 需要有效的请求对象');
    }
    const params = payload.parameters || {};
    const sanitizedEndpoint = redactUrlSecrets(endpoint);
    const sanitizedPayload = redactPayloadValue('root', payload);
    const isStandaloneUpscale = !payload.action && Object.hasOwn(payload, 'declared_blur_sigma') && Object.hasOwn(payload, 'image');
    const isDirectorTool = Boolean(payload.req_type);

    const charPositive = params.v4_prompt?.caption?.char_captions
        || (Array.isArray(params.characterPrompts) ? params.characterPrompts.map((c) => ({
            char_caption: c.prompt || '',
            centers: [c.center || { x: 0.5, y: 0.5 }],
        })) : []);
    const charNegative = params.v4_negative_prompt?.caption?.char_captions
        || (Array.isArray(params.characterPrompts) ? params.characterPrompts.map((c) => ({
            char_caption: c.uc || '',
            centers: [c.center || { x: 0.5, y: 0.5 }],
        })) : []);

    return {
        endpoint: sanitizedEndpoint,
        transport,
        model: payload.model || '',
        action: payload.action || (isStandaloneUpscale ? 'upscale' : isDirectorTool ? 'augment-image' : ''),
        globalPositive: params.v4_prompt?.caption?.base_caption ?? payload.input ?? payload.prompt ?? '',
        globalNegative: params.v4_negative_prompt?.caption?.base_caption ?? params.negative_prompt ?? '',
        characterSlots: charPositive.map((slot, index) => ({
            index,
            positive: slot.char_caption || '',
            negative: charNegative[index]?.char_caption || '',
            centers: slot.centers || [],
        })),
        sampling: {
            steps: params.steps,
            scale: params.scale,
            sampler: params.sampler,
            noise_schedule: params.noise_schedule,
            seed: params.seed,
            width: params.width ?? payload.width,
            height: params.height ?? payload.height,
            sm: Boolean(params.sm),
            sm_dyn: Boolean(params.sm_dyn),
            cfg_rescale: params.cfg_rescale ?? 0,
            dynamic_thresholding: Boolean(params.dynamic_thresholding),
            skip_cfg_above_sigma: params.skip_cfg_above_sigma ?? null,
        },
        vibe: {
            count: (params.reference_image_multiple_cached || params.reference_image_multiple || []).length,
            strengths: params.reference_strength_multiple || [],
        },
        preciseReference: {
            count: (params.director_reference_descriptions || []).length,
            types: (params.director_reference_descriptions || []).map((d) => d?.caption?.base_caption || 'character'),
            strengths: params.director_reference_strength_values || [],
            fidelities: params.director_reference_secondary_strength_values || [],
            informationExtracted: params.director_reference_information_extracted || [],
        },
        image2image: payload.action === 'img2img'
            ? {
                strength: params.strength,
                noise: params.noise,
                color_correct: Boolean(params.color_correct),
                upscaled_enhance: Boolean(params.upscaled_enhance),
                upscale: params.upscale || null,
            }
            : null,
        inpainting: payload.action === 'infill'
            ? {
                hasMask: Boolean(params.mask),
                img2img: params.img2img || null,
            }
            : null,
        upscale: isStandaloneUpscale
            ? {
                model: payload.model,
                declared_blur_sigma: payload.declared_blur_sigma,
                hasImage: Boolean(payload.image),
            }
            : null,
        directorTool: isDirectorTool
            ? {
                req_type: payload.req_type,
                width: payload.width,
                height: payload.height,
                prompt: payload.prompt || '',
                defry: payload.defry ?? null,
                hasImage: Boolean(payload.image),
            }
            : null,
        redactedRequestJson: JSON.stringify(sanitizedPayload, null, 2),
        sanitizedPayload,
    };
}
