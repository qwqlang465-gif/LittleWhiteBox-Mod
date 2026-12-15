// MangaTai 1.3.1 style library & comic negative safety utilities for NovelAI V5.

const STYLE_PREFIXES = ['🎨丨画风-', '画风-', '🎨丨画师串-', '画师串-'];

export const COMIC_FORBIDDEN_UC_TOKENS = Object.freeze([
    'no text', 'text', 'chinese text', 'speech bubble', 'thought bubble', 'narration', 'sound effects',
    'comic', 'comic panel', 'panels', 'multiple views', 'multiple scenes', '4koma', '2koma',
    'sequence', 'full page comic', 'cut-in', 'border', 'white border', 'black border',
    'ornate border', 'lace border', 'outside border', 'frame', 'outline', 'margins',
    'negative space', 'blank page', 'screentone', 'halftone', 'dithering',
]);

const COMIC_FORBIDDEN_UC_SET = new Set(COMIC_FORBIDDEN_UC_TOKENS);

export function stripMacroComments(source) {
    return String(source || '').replace(/\{\{\s*\/\/[\s\S]*?\}\}/g, '').trim();
}

export function sanitizeComicNegativePrompt(raw) {
    const input = String(raw || '').trim();
    if (!input) return { value: '', dropped: [] };
    const kept = [];
    const dropped = [];
    for (const part of input.split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const bare = trimmed
            .replace(/^-?\d+(?:\.\d+)?::([\s\S]*?)::$/, '$1')
            .replace(/^[{[\]()]+|[{[\]()]+$/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
        if (COMIC_FORBIDDEN_UC_SET.has(bare)) {
            dropped.push(trimmed);
            continue;
        }
        kept.push(trimmed);
    }
    return { value: kept.join(', '), dropped };
}

export function parseStyleContent(content) {
    const raw = stripMacroComments(content);
    const negMatch = raw.match(/(?:^|\n)[ \t]*(?:\[(?:负面|NEGATIVE|UC)\]|负面[：:]|NEGATIVE[：:])[ \t]*/i);
    let posText = '';
    let negText = '';
    if (negMatch) {
        posText = raw.slice(0, negMatch.index).trim();
        negText = raw.slice(negMatch.index + negMatch[0].length).trim();
    } else {
        posText = raw.trim();
    }
    posText = posText.replace(/^[ \t]*(?:\[(?:正面|POSITIVE)\]|正面[：:]|POSITIVE[：:])[ \t]*/i, '').trim();
    return { positive: posText, negative: negText };
}

function stripStylePrefix(name) {
    const text = String(name || '').trim();
    for (const prefix of STYLE_PREFIXES) {
        if (text.startsWith(prefix)) {
            return { matched: true, label: text.slice(prefix.length).trim() || text };
        }
    }
    return { matched: false, label: text };
}

export function extractStylesFromPreset(preset) {
    if (!preset || typeof preset !== 'object') return [];
    const prompts = [
        ...(Array.isArray(preset.prompts) ? preset.prompts : []),
        ...(Array.isArray(preset.prompts_unused) ? preset.prompts_unused : []),
    ];
    const seen = new Set();
    const out = [];
    for (const entry of prompts) {
        if (!entry || typeof entry !== 'object') continue;
        const id = String(entry.identifier || entry.id || '').trim();
        const rawName = String(entry.name || '').trim();
        const { matched, label } = stripStylePrefix(rawName);
        if (!matched) continue;
        const dedupeKey = id || rawName;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        const { positive, negative } = parseStyleContent(entry.content || '');
        if (!positive && !negative) continue;
        out.push({
            id: id || `style-${out.length + 1}`,
            name: label,
            rawName,
            positivePrefix: positive,
            negativePrefix: negative,
        });
    }
    return out;
}

export function parseMangaStyleImportJson(input) {
    const data = typeof input === 'string' ? JSON.parse(input) : input;
    const rows = [];
    if (Array.isArray(data)) {
        for (const [index, entry] of data.entries()) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
            const name = String(entry.name || entry.label || '').trim();
            const positive = String(entry.positivePrompt ?? entry.positivePrefix ?? entry.positive ?? '').trim();
            const negative = String(entry.negativePrompt ?? entry.negativePrefix ?? entry.negative ?? '').trim();
            if (!name || (!positive && !negative)) continue;
            rows.push({
                id: String(entry.id || `imported-style-${index + 1}`),
                name,
                positivePrefix: positive,
                negativePrefix: negative,
                params: entry.params && typeof entry.params === 'object' && !Array.isArray(entry.params) ? entry.params : null,
            });
        }
        return rows;
    }
    if (data && typeof data === 'object' && data.presets && typeof data.presets === 'object' && !Array.isArray(data.presets)) {
        for (const [key, entry] of Object.entries(data.presets)) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
            const name = String(entry.name || key || '').trim();
            const pos1 = typeof entry.fixedPrompt === 'string' ? entry.fixedPrompt.trim() : '';
            const pos2 = typeof entry.fixedPrompt_end === 'string' ? entry.fixedPrompt_end.trim() : '';
            const positive = [pos1, pos2].filter(Boolean).join(', ')
                || String(entry.positivePrompt ?? entry.positivePrefix ?? '').trim();
            const negative = String(entry.negativePrompt ?? entry.negativePrefix ?? '').trim();
            if (!name || (!positive && !negative)) continue;
            rows.push({
                id: `imported-style-${rows.length + 1}`,
                name,
                positivePrefix: positive,
                negativePrefix: negative,
                params: entry.params && typeof entry.params === 'object' && !Array.isArray(entry.params) ? entry.params : null,
            });
        }
        return rows;
    }
    if (data && typeof data === 'object' && Array.isArray(data.paramsPresets)) {
        return parseMangaStyleImportJson(data.paramsPresets);
    }
    throw new TypeError('画风文件必须是画风数组、含 presets 对象或含 paramsPresets 数组的有效 JSON');
}
