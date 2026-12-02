export const REGISTRY_SCHEMA_VERSION = 1;

export const AUTHORITY_RANK = Object.freeze({
    default_inferred: 1,
    ai_declaration: 2,
    confirmed_archive: 3,
    user_confirmed_state: 4,
    user_correction: 5,
});

export const CORE_VISUAL_FIELDS = Object.freeze([
    'hair',
    'eyes',
    'face',
    'body',
    'distinctive_features',
    'other_visual_traits',
]);

export const CURRENT_STATE_FIELDS = Object.freeze([
    'current_outfit',
    'current_hairstyle',
    'injuries',
    'age_stage',
    'transformation',
    'expression',
    'pose',
    'temporary_visual_traits',
]);

const FORBIDDEN_SECRET_KEYS = new Set([
    'apikey',
    'apitoken',
    'clientsecret',
    'accesstoken',
    'refreshtoken',
    'sessiontoken',
    'api_key',
    'x-api-key',
    'x_api_key',
    'token',
    'access_token',
    'refresh_token',
    'session_token',
    'authorization',
    'bearer',
    'cookie',
    'set-cookie',
    'secret',
    'password',
]);

export function sanitizeRegistryObject(value) {
    if (Array.isArray(value)) return value.map(sanitizeRegistryObject);
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (FORBIDDEN_SECRET_KEYS.has(String(k).toLowerCase())) continue;
            if (k === '__proto__') continue;
            out[k] = sanitizeRegistryObject(v);
        }
        return out;
    }
    return value;
}

/**
 * FNV-1a 32-bit checksum for accidental corruption detection (truncation / bit flips).
 * Note: Not a cryptographic MAC and not intended for adversarial tamper resistance.
 */
export function computeChecksum(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

export function createEmptyRegistryStore(chatKey = 'default') {
    return {
        version: REGISTRY_SCHEMA_VERSION,
        chatKey: String(chatKey || 'default'),
        revision: 0,
        nextSeq: 1,
        nextEventSeq: 1,
        events: [],
    };
}

export function migrateRegistryStore(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('人物视觉档案数据已损坏：根节点必须是对象');
    }
    const version = Number(raw.version ?? 1);
    if (!Number.isInteger(version) || version < 1 || version > REGISTRY_SCHEMA_VERSION) {
        throw new Error(`不支持的人物视觉档案版本：${raw.version}`);
    }
    if (!Array.isArray(raw.events)) {
        throw new Error('人物视觉档案数据已损坏：缺少 events 数组');
    }
    const sanitizedEvents = raw.events.map((evt, idx) => {
        if (!evt || typeof evt !== 'object' || typeof evt.character_id !== 'string' || !evt.character_id.trim()
            || !evt.provenance || typeof evt.provenance !== 'object' || Array.isArray(evt.provenance)
            || (evt.payload !== undefined && (!evt.payload || typeof evt.payload !== 'object' || Array.isArray(evt.payload)))) {
            throw new Error(`人物视觉档案事件第 ${idx} 条已损坏`);
        }
        return sanitizeRegistryObject(evt);
    });
    const nextEventSeq = sanitizedEvents.reduce((next, event, index) => {
        const prior = event.provenance.event_seq;
        return Math.max(next, Number.isSafeInteger(prior) && prior > 0 ? prior + 1 : index + 1);
    }, 1);
    return {
        version: REGISTRY_SCHEMA_VERSION,
        chatKey: String(raw.chatKey || 'default'),
        revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
        nextSeq: Number.isInteger(raw.nextSeq) && raw.nextSeq > 0 ? raw.nextSeq : sanitizedEvents.length + 1,
        nextEventSeq: Math.max(nextEventSeq, Number.isSafeInteger(raw.nextEventSeq) ? raw.nextEventSeq : 1),
        events: sanitizedEvents,
    };
}

export function exportRegistryBackup(store) {
    const normalized = migrateRegistryStore(store);
    const payload = JSON.stringify(normalized);
    return JSON.stringify({
        format: 'lwb-character-registry-backup',
        version: REGISTRY_SCHEMA_VERSION,
        checksum: computeChecksum(payload),
        store: normalized,
    }, null, 2);
}

export function restoreRegistryBackup(rawBackup) {
    let parsed;
    try {
        parsed = typeof rawBackup === 'string' ? JSON.parse(rawBackup) : rawBackup;
    } catch {
        throw new Error('人物视觉档案备份 JSON 解析失败');
    }
    if (!parsed || parsed.format !== 'lwb-character-registry-backup' || !parsed.store) {
        throw new Error('无效的人物视觉档案备份格式');
    }
    if (typeof parsed.checksum !== 'string' || !parsed.checksum.trim()) {
        throw new Error('人物视觉档案备份缺少有效的校验和');
    }
    const expected = computeChecksum(JSON.stringify(parsed.store));
    if (parsed.checksum !== expected) {
        throw new Error('人物视觉档案备份校验和不匹配，数据可能已损坏');
    }
    return migrateRegistryStore(parsed.store);
}
