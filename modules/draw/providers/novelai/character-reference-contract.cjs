'use strict';

const FILE_PATTERN = /^lwb-novel-character-ref-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.png$/;
const MAX_BYTES = 10 * 1024 * 1024;
const READ_ERROR = '角色参考图读取失败，请更换图片';
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_END = [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];

const PRECISE_REFERENCE_TYPES = Object.freeze(['character', 'style', 'character&style', 'outfit']);

function isCharacterReferenceFile(name) {
    return typeof name === 'string' && FILE_PATTERN.test(name);
}

function isCharacterReferencePng(bytes) {
    return bytes instanceof Uint8Array && bytes.length <= MAX_BYTES && bytes.length > 24
        && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
        && PNG_END.every((byte, index) => bytes[bytes.length - PNG_END.length + index] === byte);
}

function clampUnit(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) throw new RangeError('Precise Reference 参数必须是 0～1 的数字');
    return Math.min(1, Math.max(0, n));
}

function assertPreciseReferenceModelSupport(model, references) {
    const id = String(model || '').trim();
    const isV5 = id.startsWith('nai-diffusion-5');
    const isV45 = id.startsWith('nai-diffusion-4-5');
    if (!isV5 && !isV45) {
        throw new Error(`模型 ${id || '(未知)'} 不支持 Precise Reference（仅 V4.5 与 V5 支持）`);
    }
    if (!isV5 && references.some((ref) => ref.type === 'outfit')) {
        throw new Error('Outfit 参考类型仅支持 NovelAI V5 系列模型');
    }
}

function normalizePreciseReferenceItem(item) {
    if (!item || typeof item !== 'object') {
        throw new Error('Precise Reference 条目必须是对象');
    }
    const type = String(item.type || 'character').trim();
    if (!PRECISE_REFERENCE_TYPES.includes(type)) {
        throw new Error(`不支持的 Precise Reference 类型：${type}`);
    }
    const data = String(item.data || '').trim();
    if (!data) {
        throw new Error('Precise Reference 缺少图片数据');
    }
    return {
        data,
        cacheKey: String(item.cacheKey || '').trim(),
        type,
        informationExtracted: clampUnit(item.informationExtracted, 1),
        strength: clampUnit(item.strength, 1),
        fidelity: clampUnit(item.fidelity, 0),
    };
}

/**
 * Attaches one or more official Precise Reference items (`character`, `style`,
 * `character&style`, `outfit`) to a NovelAI V4.5 / V5 payload.
 */
function withPreciseReferences(payload, references, { useCached = true } = {}) {
    if (!Array.isArray(references) || references.length === 0) return payload;
    const parameters = { ...payload.parameters };
    // Only one reference type may reach NovelAI. Selection occurs per image.
    if (parameters.reference_image_multiple_cached || parameters.reference_image_multiple) {
        throw new Error('NovelAI reference modes are mutually exclusive');
    }
    const normalized = references.map(normalizePreciseReferenceItem);
    assertPreciseReferenceModelSupport(payload.model, normalized);

    if (useCached) {
        parameters.director_reference_images_cached = normalized.map((ref) => ({
            cache_secret_key: ref.cacheKey,
            data: ref.data,
        }));
    } else {
        parameters.director_reference_images = normalized.map((ref) => ref.data);
    }

    parameters.director_reference_descriptions = normalized.map((ref) => ({
        caption: { base_caption: ref.type, char_captions: [] },
        legacy_uc: false,
    }));
    parameters.director_reference_information_extracted = normalized.map((ref) => ref.informationExtracted);
    parameters.director_reference_strength_values = normalized.map((ref) => ref.strength);
    parameters.director_reference_secondary_strength_values = normalized.map((ref) => ref.fidelity);

    return { ...payload, parameters };
}

function withCharacterReference(payload, data, cacheKey, options = {}) {
    return withPreciseReferences(payload, [{
        data,
        cacheKey,
        type: options.type || 'character',
        strength: options.strength ?? 1,
        fidelity: options.fidelity ?? 0,
        informationExtracted: options.informationExtracted ?? 1,
    }], options);
}

function splitMultipartCharacterReference(payload) {
    const references = payload.parameters?.director_reference_images_cached;
    if (!references?.length) return { payload, parts: [] };
    const parts = [];
    const cached = references.map((reference, index) => {
        if (!reference.data) return reference;
        const name = `director_ref_${index}`;
        parts.push({ name, base64: reference.data });
        return { ...reference, data: name };
    });
    return { payload: { ...payload, parameters: { ...payload.parameters, director_reference_images_cached: cached } }, parts };
}

module.exports = {
    PRECISE_REFERENCE_TYPES,
    isCharacterReferenceFile,
    isCharacterReferencePng,
    MAX_BYTES,
    READ_ERROR,
    withPreciseReferences,
    withCharacterReference,
    splitMultipartCharacterReference,
};
