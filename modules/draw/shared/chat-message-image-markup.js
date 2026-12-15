import { collectFilterRuleRanges } from './scene-source.js';
export { collectFilterRuleRanges };

export function normalizeChatMessageImageTags(value) {
    return String(value || '').trim().replace(/^(?:nsfw|sketchy)\s*:\s*/i, 'nsfw, ')
        .split(',').map(item => item.trim()).filter(Boolean).join(', ');
}

const DRAW_NAMES = 'img|图片|插图|绘图|生图|图像|draw|illustration|nai|novelai';
const JSON_NAME = '(?:nai|novelai)[-_]?json';
const COMIC_NAME = '(?:nai|novelai)[-_]?comic';
const raw = String.raw;
const PAD = raw`[\s\u200B]*`;
const JSON_START = raw`[\[【［]${PAD}(?<protocol>${JSON_NAME})${PAD}[\]】］]`;
const JSON_END = raw`[\[【［]${PAD}[/／]${PAD}\k<protocol>${PAD}[\]】］]`;
const COMIC_START = raw`[\[【［]${PAD}(?<comicProtocol>${COMIC_NAME})${PAD}[\]】］]`;
const COMIC_END = raw`[\[【［]${PAD}[/／]${PAD}\k<comicProtocol>${PAD}[\]】］]`;
const NOT_NEXT = raw`(?![\[【［]${PAD}${JSON_NAME}${PAD}[\]】］])`;
const NOT_DRAW = raw`(?![\[【［]${PAD}(?:${COMIC_NAME}${PAD}[\]】］]|(?:${DRAW_NAMES}|image)\s*[:：\]】]))`;
// Compact ASCII [image:id] is reserved for saved image slots.
const TAG_PATTERN = new RegExp([
    raw`\[\s*(?:(?:${DRAW_NAMES})\s*[:：]\s*|image\s*(?:：\s*|:(?![a-z0-9_-]+\])\s*))(?<plain>[^\[\]【】]+)\]`,
    raw`【\s*(?:${DRAW_NAMES}|image)\s*[:：]\s*(?<wide>[^\[\]【】]+)】`,
    raw`\[(?<paired>${DRAW_NAMES})\](?<inner>[^\[\]【】]+)\[\/\k<paired>\]`,
    raw`${JSON_START}(?<body>(?:${NOT_NEXT}[^\r\n])*?|${PAD}\{(?:${NOT_NEXT}[\s\S])*?)${JSON_END}`,
    raw`${COMIC_START}(?<comic>(?:${NOT_NEXT}${NOT_DRAW}[\s\S])*?)${COMIC_END}`,
].join('|'), 'gi');
const JSON_MARKER = new RegExp(raw`^${JSON_START}(?<body>[\s\S]*?)${JSON_END}$`, 'i');
const OPAQUE_TAGS = new Set(['code', 'pre', 'script', 'style', 'textarea']);

const BODY_IMAGE_ACTIONS = ['generate', 'img2img', 'infill', 'enhance', 'upscale', 'augment-image'];
const BODY_DIRECTOR_TOOLS = ['lineart', 'sketch', 'colorize', 'emotion', 'declutter', 'bg-removal'];

function bodyResourceId(value) {
    if (typeof value !== 'string' || !/^[a-z0-9_-]{1,120}$/i.test(value)) {
        throw new TypeError('正文绘图资源 ID 无效');
    }
    return value;
}

function bodyNumber(value, name, min, max, integer = false) {
    if (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
        value = Number(value);
    }
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
        throw new RangeError(`正文绘图参数 ${name} 超出范围`);
    }
    return value;
}

function parseBodyOperation(value) {
    const { operation = 'generate', imageId, maskId, strength, noise, reqType, defry, declaredBlurSigma } = value;
    if (!BODY_IMAGE_ACTIONS.includes(operation)) throw new TypeError('不支持的 operation');
    const diffusion = ['img2img', 'infill', 'enhance'].includes(operation);
    const accepts = { imageId: operation !== 'generate', maskId: operation === 'infill',
        strength: diffusion, noise: diffusion, reqType: operation === 'augment-image',
        defry: operation === 'augment-image', declaredBlurSigma: ['enhance', 'upscale'].includes(operation) };
    const operationFields = { imageId, maskId, strength, noise, reqType, defry, declaredBlurSigma };
    for (const [key, data] of Object.entries(operationFields)) {
        if (data !== undefined && !accepts[key]) throw new TypeError(`operation 不接受 ${key}`);
    }
    if (operation === 'generate') return undefined;
    const result = { operation, imageId: bodyResourceId(imageId) };
    if (operation === 'infill') result.maskId = bodyResourceId(maskId);
    if (operation === 'augment-image') {
        if (!BODY_DIRECTOR_TOOLS.includes(reqType)) throw new TypeError('不支持的 reqType');
        result.reqType = reqType;
    }
    if (strength !== undefined) result.strength = bodyNumber(strength, 'strength', 0.01, 0.99);
    if (noise !== undefined) result.noise = bodyNumber(noise, 'noise', 0, 0.99);
    if (defry !== undefined) result.defry = bodyNumber(defry, 'defry', 0, 5, true);
    if (declaredBlurSigma !== undefined) {
        const sigma = bodyNumber(declaredBlurSigma, 'declaredBlurSigma', 0, 0.5);
        if (![0, 0.3, 0.35, 0.4, 0.45, 0.5].includes(sigma)) throw new RangeError('不支持的 declaredBlurSigma');
        result.declaredBlurSigma = sigma;
    }
    return result;
}

const BODY_DRAW_PARAMS = Object.freeze({
    seed: [0, 0xffffffff, true],
    steps: [1, 50, true],
    scale: [0, 20],
    cfg_rescale: [0, 1],
    width: [64, 2048, true],
    height: [64, 2048, true],
});

export function normalizeNovelBodyOverrides(value) {
    return Array.isArray(value) ? [...new Set(value.filter(key => Object.hasOwn(BODY_DRAW_PARAMS, key)))] : [];
}

function parseBodyProfile(profile, allowFields, prompt) {
    allowFields(profile, ['name', 'species', 'aliases', 'appearance', 'outfit', 'form', 'injuries']);
    const name = prompt(profile.name).trim();
    if (!name || name.length > 120) throw new TypeError('档案 name 必须为 1 到 120 字符');
    const aliases = Array.isArray(profile.aliases)
        ? profile.aliases.filter(alias => alias !== null && !(typeof alias === 'string' && !alias.trim()))
        : profile.aliases;
    if (aliases !== undefined && (!Array.isArray(aliases) || aliases.length > 12)) {
        throw new TypeError('档案 aliases 必须为最多 12 项的数组');
    }
    return {
        canonical_name: name,
        species: prompt(profile.species),
        aliases: (aliases || []).map(alias => prompt(alias)),
        core_visual: { other_visual_traits: prompt(profile.appearance) },
        current_state: { current_outfit: prompt(profile.outfit), transformation: prompt(profile.form), injuries: prompt(profile.injuries) },
    };
}

// Strict JSON first. Recover typography and literal controls only when needed.
// Never interpret code, infer missing fields or change punctuation inside quotes.
function readBodyJson(input) {
    if (input.length > 24000) throw new RangeError('正文绘图指令过长');
    try {
        return JSON.parse(input);
    } catch {
        let clean = '', quoted = false;
        for (let i = 0; i < input.length; i++) {
            const ch = input[i];
            if (quoted && ch === '\\' && i + 1 < input.length) {
                clean += ch + input[++i];
                continue;
            }
            if (ch === '"') quoted = !quoted;
            if (quoted) {
                clean += ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : ch === '\t' ? '\\t' : ch;
                continue;
            }
            if (/[\uFEFF\u200B\u00A0\u3000]/.test(ch)) { clean += ' '; continue; }
            if (ch === '}' || ch === ']') clean = clean.replace(/([^\s,[{])\s*,\s*$/, '$1');
            clean += ch === '：' ? ':' : ch === '，' ? ',' : ch;
        }
        return JSON.parse(clean);
    }
}

const TRANSPARENT_INLINE = new Set(['q', 'game']);
function blockContainer(element) {
    let cur = element;
    while (cur && TRANSPARENT_INLINE.has(cur.localName)) cur = cur.parentElement;
    return cur;
}

function joinVisualLines(text) {
    return text.split(/\r?\n/).map(line => line.trim().replace(/[,，\s]+$/, '')).filter(Boolean)
        .reduce((all, part) => all ? all + (/[.。!?！？]$/.test(all) ? ' ' : ', ') + part : part, '');
}

function findComicTextBlock(source) {
    return source.search(/^[^\S\r\n]*Text[^\S\r\n]*[:：]/im);
}

function normalizeComicTextBlock(textBlock) {
    return textBlock.replace(/^([^\S\r\n]*Text)[^\S\r\n]*[:：][^\S\r\n]*/i, '$1: ').trimEnd();
}

function stripComicSlotLabel(name, arg) {
    if (!arg) return '';
    const pattern = name === 'panel'
        ? /^(?:p\d+|panel\s*\d+|\d+$)(?:[:：]\s*|\s+|$)/i
        : /^(?:c\d+|char(?:acter)?\s*\d+|\d+$)(?:[:：]\s*|\s+|$)/i;
    return arg.replace(pattern, '').trim();
}

function parseComicCenter(arg) {
    const clean = arg.replace(/^[([（【]+|[)\]）】]+$/g, '').trim();
    const parts = /[,，]/.test(clean)
        ? clean.split(/[,，]/)
        : clean.replace(/\b([xy])\s*[:=：]\s*/gi, '$1:').split(/\s+/);
    const coords = parts.map(v => v.trim().replace(/^[xy]\s*[:=：]\s*/i, '').trim());
    if (coords.length !== 2 || coords.some(v => !v)) {
        throw new TypeError('@center 坐标格式应为 x,y（0～1）');
    }
    return { x: coords[0], y: coords[1] };
}

function isComicCenterArg(arg) {
    return /[,，]/.test(arg)
        || /^\s*[([（【]?(?:x\s*[:=：]\s*)?(?:\d+\.?\d*|\.\d+)\s+(?:y\s*[:=：]\s*)?(?:\d+\.?\d*|\.\d+)[)\]）】]?\s*$/i.test(arg);
}

function parseComicBody(raw) {
    if (raw.length > 24000) throw new RangeError('漫画绘图指令过长，最多 24000 字符');
    const characters = [], visuals = [], texts = [], negatives = [];
    let position, section, slot, pendingDirective, buffer = '';
    let hasPage = false;

    function applyPosition(arg) {
        if (slot && isComicCenterArg(arg)) {
            slot.center = parseComicCenter(arg);
            return;
        }
        const mode = arg.replace(/[.,。，;\s]+$/g, '').toLowerCase();
        if (!/^(auto|manual)$/.test(mode)) {
            throw new TypeError('@position 只能声明 auto 或 manual');
        }
        if (position && position !== mode) {
            throw new TypeError('@position 不能同时声明 auto 和 manual');
        }
        position = mode;
    }

    function applyCenter(arg) {
        if (!slot) throw new TypeError('@center 必须属于 @character');
        slot.center = parseComicCenter(arg);
    }

    function applyId(arg) {
        if (!slot) throw new TypeError('@id 必须属于 @character');
        if (slot.characterId !== undefined) throw new TypeError('同一角色不能重复声明 @id');
        slot.characterId = arg;
    }

    function finish() {
        const value = buffer.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, '');
        buffer = '';
        if (!value.trim()) return;
        if (!section) throw new TypeError('漫画正文必须从 @page 开始');
        if (value.length > 8000) throw new RangeError('漫画单段提示词不能超过 8000 字符');
        if (section === 'character') {
            const index = findComicTextBlock(value);
            if (index < 0) {
                slot.positive = joinVisualLines(value);
            } else {
                const before = value.slice(0, index);
                const breakMatch = before.match(/\r?\n[ \t]*$/);
                const visual = joinVisualLines(before);
                const sep = visual ? (breakMatch ? breakMatch[0] : '\n') : '';
                slot.positive = visual + sep + normalizeComicTextBlock(value.slice(index));
            }
        } else if (section === 'negative') {
            const negative = joinVisualLines(value);
            if (slot) slot.negative = [slot.negative, negative].filter(Boolean).join(', ');
            else if (negative) negatives.push(negative);
        } else {
            const index = findComicTextBlock(value);
            const visual = joinVisualLines(index < 0 ? value : value.slice(0, index));
            if (visual) visuals.push(visual);
            if (index >= 0) {
                const text = value.slice(index).replace(/^\s*Text\s*[:：]/i, '').trim();
                if (text) texts.push(text);
            }
        }
    }

    for (const line of raw.split(/(?<=\n)|(?<=\r)(?!\n)/)) {
        const trimmed = line.trim();
        if (pendingDirective) {
            if (!trimmed) continue;
            if (trimmed.startsWith('@')) {
                throw new TypeError(`@${pendingDirective} 缺少参数`);
            }
            const val = trimmed.replace(/(?:^|\s+)#.*$/, '').trim();
            const dir = pendingDirective;
            pendingDirective = undefined;
            if (dir === 'position') applyPosition(val);
            else if (dir === 'center') applyCenter(val);
            else applyId(val);
            continue;
        }
        const marker = trimmed.match(/^@([a-z_]+)[:：]?(?:\s+(.*))?$/i);
        if (!marker) {
            if (/^@\S*/.test(trimmed)) throw new TypeError('未知漫画标记：' + trimmed.split(/\s+/)[0]);
            buffer += line; continue;
        }
        const name = marker[1].toLowerCase();
        const arg = (marker[2] || '').replace(/(?:^|\s+)#.*$/, '').trim();
        if (name === 'position') {
            if (!arg) { pendingDirective = 'position'; continue; }
            applyPosition(arg);
            continue;
        }
        if (name !== 'page' && !hasPage) throw new TypeError('漫画指令缺少 @page，不能先写 @' + name);
        if (name === 'center' || name === 'id') {
            if (!slot) throw new TypeError('@' + name + ' 必须属于 @character');
            if (!arg) { pendingDirective = name; continue; }
            if (name === 'center') applyCenter(arg);
            else applyId(arg);
            continue;
        }
        finish();
        if (name === 'page') {
            if (hasPage) throw new TypeError('漫画指令只能包含一个 @page');
            hasPage = true;
        } else if (name === 'character') {
            slot = { positive: '' };
            characters.push(slot);
        } else if (name === 'panel' || name === 'non_character') {
            slot = undefined;
        } else if (name !== 'negative') {
            throw new TypeError('未知漫画标记：@' + marker[1]);
        }
        section = name;
        const inline = (name === 'panel' || name === 'character') ? stripComicSlotLabel(name, arg) : arg;
        if (inline) buffer += inline + '\n';
    }
    if (pendingDirective) throw new TypeError(`@${pendingDirective} 缺少参数`);
    finish();
    if (!hasPage) throw new TypeError('漫画指令缺少 @page');
    if (!visuals.length && !characters.some(({ positive }) => {
        const index = findComicTextBlock(positive);
        return (index < 0 ? positive : positive.slice(0, index)).replace(/[,，\s]/g, '');
    })) throw new TypeError('漫画指令缺少正面视觉词');
    const visual = visuals.reduce((all, part) => all ? all + (/[.。!?！？]$/.test(all) ? ' ' : ', ') + part : part, '');
    return { positive: visual + (texts.length ? '\nText: ' + texts.join('\n\n') : ''),
        negative: negatives.join(', '), characters };
}

function normalizeNovelBodyObject(value) {
    function allowFields(object, keys) {
        if (!object || typeof object !== 'object' || Array.isArray(object)) throw new TypeError('正文绘图字段必须为对象');
        for (const key of Object.keys(object)) {
            if (keys.includes(key) && object[key] === null) delete object[key];
            if (!keys.includes(key)) throw new TypeError(`不支持的正文绘图字段：${key}`);
        }
    }
    function prompt(text = '') {
        if (typeof text !== 'string' || text.length > 8000) throw new TypeError('提示词必须为不超过 8000 字符的字符串');
        return text;
    }
    allowFields(value, ['positive', 'negative', 'characters', 'operation', 'imageId', 'maskId', 'strength', 'noise',
        'reqType', 'defry', 'declaredBlurSigma', 'references', 'vibe', 'params']);
    const bodyOperation = parseBodyOperation(value);
    let bodyParams;
    if (value.params !== undefined) {
        allowFields(value.params, Object.keys(BODY_DRAW_PARAMS));
        bodyParams = Object.fromEntries(Object.entries(value.params).map(([key, input]) =>
            [key, bodyNumber(input, key, ...BODY_DRAW_PARAMS[key])]));
    }
    if (value.vibe !== undefined && !['preset', 'off'].includes(value.vibe)) throw new TypeError('不支持的 vibe');
    const refs = value.references === undefined ? [] : value.references;
    if (!Array.isArray(refs) || refs.length > 4) throw new TypeError('references 必须为最多 4 项的数组');
    if (refs.length && value.vibe === 'preset') throw new TypeError('Vibe 与 Precise Reference 互斥');
    const bodyReferences = refs.map(ref => {
        allowFields(ref, ['imageId', 'type', 'strength', 'fidelity']);
        const { type = 'character', strength, fidelity } = ref;
        if (!['character', 'style', 'character&style', 'outfit'].includes(type)) throw new TypeError('不支持的参考图类型');
        return { imageId: bodyResourceId(ref.imageId), type,
            ...(strength !== undefined && { strength: bodyNumber(strength, 'reference.strength', 0, 1) }),
            ...(fidelity !== undefined && { fidelity: bodyNumber(fidelity, 'reference.fidelity', 0, 1) }) };
    });
    const characters = value.characters ?? [];
    if (!Array.isArray(characters) || characters.length > 22) throw new TypeError('正文人物槽必须为最多 22 项的数组');
    const characterPrompts = characters.map(character => {
        allowFields(character, ['positive', 'negative', 'center', 'characterId', 'profile']);
        const { center, characterId } = character;
        if (characterId !== undefined && (typeof characterId !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(characterId))) {
            throw new TypeError('人物档案 ID 无效');
        }
        if (center !== undefined) {
            allowFields(center, ['x', 'y']);
            center.x = bodyNumber(center.x, 'center.x', 0, 1);
            center.y = bodyNumber(center.y, 'center.y', 0, 1);
        }
        if (character.profile !== undefined && !characterId) throw new TypeError('档案声明需要 characterId');
        return { prompt: prompt(character.positive), uc: prompt(character.negative), ...(center !== undefined && { center }),
            ...(characterId !== undefined && { characterId }),
            ...(character.profile !== undefined && { profile: parseBodyProfile(character.profile, allowFields, prompt) }) };
    });
    const scene = prompt(value.positive);
    if (!bodyOperation && !scene.trim() && !characterPrompts.some(slot => slot.prompt.trim() || slot.characterId)) throw new TypeError('正文绘图指令缺少正面提示词');
    return { scene, negativePrompt: prompt(value.negative), characterPrompts,
        ...(bodyOperation && { bodyOperation }),
        ...(bodyParams && { bodyParams }),
        ...(bodyReferences.length && { bodyReferences }),
        ...(value.vibe !== undefined && { bodyVibe: value.vibe }) };
}

// Keep raw offsets; code examples, escaped tags and HTML attributes are not requests.
export function parseChatImageTags(value, filterRules = []) {
    const source = String(value || '');
    if (source.search(TAG_PATTERN) < 0) return [];
    const excluded = collectFilterRuleRanges(source, filterRules);
    let offset = 0;
    while (offset < source.length) {
        const rest = source.slice(offset);
        const lineStart = offset === 0 || source[offset - 1] === '\n';
        const fence = lineStart && /^( {0,3})(`{3,}|~{3,})[^\n]*(?:\n|$)/.exec(rest);
        if (fence) {
            const closing = new RegExp('^ {0,3}' + fence[2][0] + '{' + fence[2].length + ',}[ \\t]*(?:\\r?\\n|$)', 'm');
            const end = closing.exec(source.slice(offset + fence[0].length));
            const next = end ? offset + fence[0].length + end.index + end[0].length : source.length;
            excluded.push([offset, next]); offset = next; continue;
        }
        if (lineStart && /^(?: {4}|\t)/.test(rest)) {
            const end = source.indexOf('\n', offset);
            const next = end < 0 ? source.length : end + 1;
            const line = source.slice(offset, next).trim();
            if (!JSON_MARKER.test(line)) excluded.push([offset, next]);
            offset = next; continue;
        }
        if (source[offset] === '`' && source[offset - 1] !== '\\') {
            const ticks = /^`+/.exec(rest)[0];
            const end = source.indexOf(ticks, offset + ticks.length);
            if (end >= 0) { excluded.push([offset, end + ticks.length]); offset = end + ticks.length; continue; }
        }
        if (rest.startsWith('<!--')) {
            const end = source.indexOf('-->', offset + 4);
            const next = end < 0 ? source.length : end + 3;
            excluded.push([offset, next]); offset = next; continue;
        }
        const html = /^<\/?([a-z][\w:-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/i.exec(rest);
        if (html) {
            let next = offset + html[0].length;
            if (OPAQUE_TAGS.has(html[1].toLowerCase()) && !html[0].startsWith('</')) {
                const end = new RegExp('</' + html[1] + '\\s*>', 'i').exec(source.slice(next));
                next = end ? next + end.index + end[0].length : source.length;
            }
            excluded.push([offset, next]); offset = next; continue;
        }
        offset++;
    }
    return [...source.matchAll(TAG_PATTERN)].filter(match => {
        let escapes = 0;
        for (let at = match.index - 1; at >= 0 && source[at] === '\\'; at--) escapes++;
        return escapes % 2 === 0 && !excluded.some(([start, end]) => match.index >= start && match.index < end);
    }).map(match => {
        const location = { marker: match[0], start: match.index, end: match.index + match[0].length };
        if (match.groups.body === undefined && match.groups.comic === undefined) {
            return { ...location, tags: normalizeChatMessageImageTags(match.groups.plain ?? match.groups.wide ?? match.groups.inner) };
        }
        try {
            const { body, comic } = match.groups;
            const novelAI = normalizeNovelBodyObject(comic === undefined ? readBodyJson(body) : parseComicBody(comic));
            return { ...location, tags: novelAI.scene, novelAI };
        } catch (error) {
            return { ...location, tags: '', error: error.message };
        }
    }).filter(item => item.tags || item.novelAI || item.error);
}

export function findRenderedChatImageTags(root, candidates, renderedTags = new Map(), allowedCandidates = candidates) {
    const document = root?.ownerDocument;
    if (!document) return { matched: [], unmatched: [] };
    const walker = document.createTreeWalker(root, 5);
    const visible = [];
    let parent = null;
    let parts = [];
    let text = '';
    function flush() {
        for (const match of text.matchAll(TAG_PATTERN)) {
            const start = parts.findLast(part => part.offset <= match.index);
            const end = match.index + match[0].length;
            const last = parts.findLast(part => part.offset < end);
            // Only multiline plain tags may span nodes; keep inline formatting boundaries intact.
            if (start !== last && match.groups.body === undefined && match.groups.comic === undefined && !/[\r\n]/.test(match[0])) continue;
            visible.push({ node: start.node, offset: match.index - start.offset, marker: match[0],
                ...(start !== last && { endNode: last.node, endOffset: end - last.offset }) });
        }
        parts = [];
        text = '';
        parent = null;
    }
    while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.nodeType === 1) {
            const rendered = renderedTags.get(node);
            if (!rendered && node.localName === 'br' && parent === blockContainer(node.parentElement)) {
                if (!node.nextSibling?.nodeValue?.startsWith('\n')) text += '\n';
                continue;
            }
            // Showdown turns a blank line into sibling paragraphs. Only join direct
            // neighbors within the same block container, never across cards or other blocks.
            if (!rendered && node.localName === 'p'
                && parent?.localName === 'p' && node.parentElement === parent.parentElement
                && node.previousElementSibling === parent) {
                text += '\n\n';
                parent = node;
                continue;
            }
            if (rendered || !TRANSPARENT_INLINE.has(node.localName)) flush();
            if (rendered) visible.push({ node, offset: 0, marker: rendered.candidate.marker });
            continue;
        }
        if (node.parentElement?.closest('code, pre, script, style, textarea, .xb-nd-img')) { flush(); continue; }
        const container = blockContainer(node.parentElement);
        if (parent?.localName === 'p' && container === parent.parentElement
            && !node.nodeValue.trim()) continue;
        if (parent !== container) flush();
        parent = container;
        const value = node.nodeValue || '';
        if (!value) continue;
        parts.push({ node, offset: text.length });
        text += value;
    }
    flush();
    const matched = [], unmatched = [];
    const rawGroups = group(candidates), shownGroups = group(visible);
    for (const [marker, shown] of shownGroups) {
        const raw = rawGroups.get(marker) || [];
        // A display regex can hide/duplicate occurrences: do not guess which raw
        // occurrence belongs to the remaining visible tag.
        const ambiguous = raw.length > 1 && raw.some(item => item.marker !== raw[0].marker)
            && shown.some((item, i) => item.marker !== raw[i]?.marker);
        if (raw.length !== shown.length || ambiguous) { unmatched.push(...shown); continue; }
        shown.forEach((item, index) => matched.push({ ...item, candidate: raw[index] }));
    }
    // Entries above contain the candidate as well; retain text traversal order.
    matched.sort((a, b) => visible.findIndex(item => item.node === a.node && item.offset === a.offset)
        - visible.findIndex(item => item.node === b.node && item.offset === b.offset));
    const allowed = new Set(allowedCandidates.map(tag => tag.start));
    return { matched: matched.filter(item => allowed.has(item.candidate.start)), unmatched };
}

function group(items) {
    const groups = new Map();
    for (const item of items) {
        // Ignore formatting differences without changing DOM replacement offsets.
        let key = item.marker;
        const json = JSON_MARKER.exec(key);
        if (json) {
            try {
                // Showdown unescapes doubled backslashes in quoted text. Fold only
                // newline spellings in the comparison key, never in the payload.
                const body = JSON.stringify(readBodyJson(json.groups.body))
                    .replaceAll('\\\\r\\\\n', '\\r\\n').replaceAll('\\\\n', '\\n');
                key = json.groups.protocol.toLowerCase() + ':' + body;
            } catch {
                // Invalid JSON still requires a literal match.
                key = item.marker;
            }
        } else {
            // <br> can be followed by a literal newline. Never change the source
            // or replacement offsets, only the lookup key used for comparison.
            key = key.replace(/[\r\n][ \t\r\n]*/g, '\n');
        }
        const values = groups.get(key) || [];
        values.push(item); groups.set(key, values);
    }
    return groups;
}
