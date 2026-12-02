'use strict';

const { webcrypto } = require('node:crypto');
const references = require('../../../providers/novelai/character-reference-contract.cjs');
const { readReferenceFile } = require('./reference-files.cjs');
const {
    generateImageBuffer,
    generateV5ImageBuffer,
} = require('./client.js');

function createUpstreamError(result) {
    const error = new Error(result.error || `NovelAI upstream returned HTTP ${result.status || 502}`);
    error.code = 'upstream_error';
    error.status = result.status;
    return error;
}

async function execute({ owner, context, item, signal }) {
    const { key, insecure } = context;
    const { transport, url, characterReferenceFile, preciseReferences } = item.request;
    let { payload } = item.request;
    if (Array.isArray(preciseReferences) && preciseReferences.length > 0) {
        const { createIdentifier } = await import('../../../../../shared/common/identifier.js');
        const resolvedRefs = await Promise.all(preciseReferences.map(async (ref) => ({
            ...ref,
            data: ref.data || await readReferenceFile(owner, ref.file, signal),
            cacheKey: ref.cacheKey || createIdentifier(webcrypto),
        })));
        payload = references.withPreciseReferences(payload, resolvedRefs);
    } else if (characterReferenceFile) {
        const bytes = await readReferenceFile(owner, characterReferenceFile, signal);
        const { createIdentifier } = await import('../../../../../shared/common/identifier.js');
        payload = references.withCharacterReference(payload, bytes, createIdentifier(webcrypto));
    }
    const result = transport === 'msgpack-stream'
        ? await generateV5ImageBuffer({ url, key, payload, insecure, signal })
        : await generateImageBuffer({ url, key, payload, insecure, signal });
    if (!result.ok) throw createUpstreamError(result);
    return {
        buffer: result.buffer,
        mime: result.mime,
    };
}

function normalize(context, items, { parseTimeout, parseUrl }) {
    const key = String(context?.key || '').trim();
    if (!key) return { error: 'NovelAI API key is required' };
    const normalized = [];
    for (let index = 0; index < items.length; index++) {
        const source = items[index];
        const request = source?.request;
        if (!source || typeof source !== 'object' || !request || typeof request !== 'object' || Array.isArray(request)) {
            return { error: `items[${index}].request is required` };
        }
        if (request.transport !== 'legacy-image' && request.transport !== 'msgpack-stream'
            && request.transport !== 'upscale' && request.transport !== 'augment-image') {
            return { error: `items[${index}].request.transport is invalid` };
        }
        const url = parseUrl(request.url);
        if (!url) return { error: `items[${index}].request.url must be a complete HTTP(S) URL` };
        if (!request.payload || typeof request.payload !== 'object' || Array.isArray(request.payload)) return { error: `items[${index}].request.payload is required` };
        const timeout = parseTimeout(source.timeout);
        if (timeout === null) return { error: `items[${index}].timeout must be a positive number` };
        const characterReferenceFile = request.characterReferenceFile;
        if (characterReferenceFile !== undefined && !references.isCharacterReferenceFile(characterReferenceFile)) {
            return { error: `items[${index}].request.characterReferenceFile is invalid` };
        }
        const preciseReferences = request.preciseReferences;
        if (preciseReferences !== undefined) {
            if (!Array.isArray(preciseReferences)) {
                return { error: `items[${index}].request.preciseReferences must be an array` };
            }
            for (const ref of preciseReferences) {
                if (ref?.file !== undefined && !references.isCharacterReferenceFile(ref.file)) {
                    return { error: `items[${index}].request.preciseReferences file is invalid` };
                }
            }
        }
        normalized.push({ kind: request.transport, request: { transport: request.transport, url, payload: request.payload,
            ...(characterReferenceFile ? { characterReferenceFile } : {}),
            ...(preciseReferences ? { preciseReferences } : {}) }, timeout });
    }
    return { context: { key, insecure: context?.insecure === true }, items: normalized };
}

module.exports = {
    execute,
    normalize,
};
