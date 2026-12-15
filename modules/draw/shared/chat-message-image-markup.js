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
const XML_IMAGE_START = raw`<image(?:\s[^>]*)?>`;
const XML_IMAGE_END = raw`</image\s*>`;
const NOT_NEXT = raw`(?![\[【［]${PAD}${JSON_NAME}${PAD}[\]】］])`;
const NOT_DRAW = raw`(?![\[【［]${PAD}(?:${COMIC_NAME}${PAD}[\]】］]|(?:${DRAW_NAMES}|image)\s*[:：\]】]))`;
const NOT_XML_IMAGE = raw`(?!<image(?:\s[^>]*)?>)`;
// Compact ASCII [image:id] is reserved for saved image slots.
const TAG_PATTERN = new RegExp([
    raw`\[\s*(?:(?:${DRAW_NAMES})\s*[:：]\s*|image\s*(?:：\s*|:(?![a-z0-9_-]+\])\s*))(?<plain>[^\[\]【】]+)\]`,
    raw`【\s*(?:${DRAW_NAMES}|image)\s*[:：]\s*(?<wide>[^\[\]【】]+)】`,
    raw`\[(?<paired>${DRAW_NAMES})\](?<inner>[^\[\]【】]+)\[\/\k<paired>\]`,
    raw`${JSON_START}(?<body>(?:${NOT_NEXT}[^\r\n])*?|${PAD}\{(?:${NOT_NEXT}[\s\S])*?)${JSON_END}`,
    raw`${COMIC_START}(?<comic>(?:${NOT_NEXT}${NOT_DRAW}${NOT_XML_IMAGE}[\s\S])*?)${COMIC_END}`,
    raw`${XML_IMAGE_START}(?<xmlImage>(?:${NOT_NEXT}${NOT_DRAW}${NOT_XML_IMAGE}[\s\S])*?)${XML_IMAGE_END}`,
].join('|'), 'gi');
const JSON_MARKER = new RegExp(raw`^${JSON_START}(?<body>[\s\S]*?)${JSON_END}$`, 'i');
const COMIC_OR_XML_MARKER = new RegExp(raw`^(?:${COMIC_START}[\s\S]*?${COMIC_END}|${XML_IMAGE_START}[\s\S]*?${XML_IMAGE_END})$`, 'i');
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

const TRANSPARENT_INLINE = new Set([
    'q', 'game', 'em', 'strong', 'i', 'b', 'span', 'del', 's', 'u', 'mark', 'small', 'sub', 'sup', 'ins', 'a',
]);
function blockContainer(element) {
    let cur = element;
    while (cur && TRANSPARENT_INLINE.has(cur.localName)) cur = cur.parentElement;
    return cur;
}

// MangaTai 1.3.1 legacy <comic_plan> 角色母表 variable dictionary (@C1 / @C1_outfit).
export function extractComicCharacterDictionary(rawText) {
    const plan = String(rawText || '').match(/<comic_plan\b[^>]*>([\s\S]*?)<\/comic_plan>/i);
    if (!plan) return null;
    const lines = plan[1].split(/\r?\n/);
    const dict = {};
    let rootIndent = -1;
    let cid = null;
    for (const line of lines) {
        const heading = /^([ \t]*)-?[ \t]*角色母表[ \t]*[:：][ \t]*$/.exec(line);
        if (rootIndent < 0) {
            if (heading) rootIndent = heading[1].length;
            continue;
        }
        if (!line.trim()) continue;
        const indent = /^[ \t]*/.exec(line)[0].length;
        if (indent <= rootIndent) break;
        const entry = /^[ \t]*-[ \t]*(C\d+)[ \t]*[:：][ \t]*$/i.exec(line);
        if (entry) {
            cid = entry[1].toUpperCase();
            dict[cid] = { identity: '', outfit: '' };
            continue;
        }
        if (!cid) continue;
        const identity = /^[ \t]*-[ \t]*固定身份词[ \t]*[:：][ \t]*([^\r\n]*)$/.exec(line);
        const outfit = /^[ \t]*-[ \t]*初始服装词(?:[（(][^）)]*[）)])?[ \t]*[:：][ \t]*([^\r\n]*)$/.exec(line);
        if (identity) dict[cid].identity = identity[1].trim();
        if (outfit) dict[cid].outfit = outfit[1].trim();
    }
    return rootIndent < 0 ? null : dict;
}

export function applyComicCharacterVariables(promptText, dict) {
    if (!dict || !Object.keys(dict).length) return promptText;
    const text = String(promptText || '');
    const expandSegment = segment => {
        const marker = /\bText[ \t]*[:：]/i.exec(segment);
        const split = marker ? marker.index : segment.length;
        const visual = segment.slice(0, split).replace(
            /(^|[^A-Za-z0-9_@])(@([Cc]\d+)(?:_([A-Za-z0-9_]+))?)(?![A-Za-z0-9_])/g,
            (match, prefix, token, cid, suffix) => {
                const entry = dict[cid.toUpperCase()];
                if (!entry) return match;
                const kind = String(suffix || '').toLowerCase();
                if (kind === '' || kind === 'id' || kind === 'identity') return prefix + (entry.identity || token);
                if (kind === 'outfit' || kind === 'costume') return prefix + (entry.outfit || token);
                return match;
            },
        );
        return visual + segment.slice(split);
    };
    let result = '', start = 0, escaped = false;
    for (let i = 0; i < text.length; i++) {
        if (escaped) { escaped = false; continue; }
        if (text[i] === '\\') { escaped = true; continue; }
        if (text[i] === '|') { result += expandSegment(text.slice(start, i)) + '|'; start = i + 1; }
    }
    return result + expandSegment(text.slice(start));
}

function splitMangaTaiCaption(value) {
    const text = String(value || '').trim();
    const marker = /\bText[ \t]*[:：]/i.exec(text);
    return marker
        ? { visual: text.slice(0, marker.index).trim(), text: text.slice(marker.index + marker[0].length).trim() }
        : { visual: text, text: '' };
}

function parseMangaTaiV83Json(raw) {
    const data = readBodyJson(raw);
    if (!data || data.format !== 'nai5-comic' || !data.page || typeof data.page !== 'object') return null;
    const panels = Array.isArray(data.panels) ? data.panels : [];
    const hasTopCharacters = Object.prototype.hasOwnProperty.call(data, 'characters');
    const hasNestedCharacters = panels.some(panel => panel && Object.prototype.hasOwnProperty.call(panel, 'characters'));
    if (hasTopCharacters && hasNestedCharacters) {
        throw new TypeError('不可混用顶层与画格内人物槽位');
    }
    const isManual = data.position_mode === 'manual';
    if (hasNestedCharacters) {
        if (!panels.length || (data.position_mode && data.position_mode !== 'auto' && data.position_mode !== 'manual')) {
            throw new TypeError('无效的画格或定位模式');
        }
        const characters = [], pieces = [];
        pieces.push(splitMangaTaiCaption(data.page.base));
        pieces.push(splitMangaTaiCaption(data.page.non_character));
        for (const panel of panels) {
            if (!panel || !Array.isArray(panel.characters)) throw new TypeError('画格缺少 characters 数组');
            pieces.push(splitMangaTaiCaption(panel.description));
            pieces.push(splitMangaTaiCaption(panel.non_character));
            for (const entry of panel.characters) {
                const positive = typeof entry?.positive === 'string' ? entry.positive.trim() : '';
                if (!positive) throw new TypeError('人物槽位缺少 positive');
                const slot = { positive, negative: typeof entry.negative === 'string' ? entry.negative.trim() : '' };
                if (isManual && entry.center) slot.center = entry.center;
                characters.push(slot);
            }
        }
        const visual = pieces.map(p => p.visual.replace(/[,，]\s*$/, '')).filter(Boolean).join(', ');
        const texts = pieces.map(p => p.text).filter(Boolean);
        if (!visual && !characters.length) throw new TypeError('图片协议缺少 page.base 或画格描述');
        return {
            positive: visual + (texts.length ? '\nText: ' + texts.join('\n\n') : ''),
            negative: typeof data.page.negative === 'string' ? data.page.negative.trim() : '',
            characters,
        };
    }
    if (!Array.isArray(data.characters)) throw new TypeError('图片协议缺少画格内或顶层 characters 数组');
    const panelBits = panels.map(p => String(p?.description || p?.content || '').trim()).filter(Boolean);
    const nonCharacter = String(data.page.non_character || '').trim();
    const flatBase = [String(data.page.base || data.page.description || '').trim(), ...panelBits, ...(nonCharacter ? [nonCharacter] : [])]
        .filter(Boolean).join(', ');
    if (!flatBase) throw new TypeError('图片协议缺少 page.base 或画格描述');
    const flatCharacters = data.characters.map(entry => {
        if (!entry || typeof entry !== 'object') return null;
        const positive = String(entry.positive || '').trim();
        if (!positive) return null;
        return {
            positive,
            negative: String(entry.negative || '').trim(),
            ...(isManual && entry.center ? { center: entry.center } : {}),
        };
    }).filter(Boolean);
    return {
        positive: flatBase,
        negative: typeof data.page.negative === 'string' ? data.page.negative.trim() : '',
        characters: flatCharacters,
    };
}

function parseMangaTaiPipeProtocol(raw) {
    const text = String(raw || '').trim();
    if (!text) throw new TypeError('图片块内容为空');
    const parts = [];
    let current = '', escaped = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (escaped) { current += ch; escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '|') { parts.push(current.trim()); current = ''; continue; }
        current += ch;
    }
    parts.push(current.trim());
    const segments = parts.filter(Boolean).map(segment => {
        let body = segment.replace(/^[ \t]*@text[ \t]*:[ \t]*[^\r\n]*$/gim, '').trim();
        body = body.replace(/^[ \t]*(?:Panel\s+\d+|角色|说话人)[ \t]*[:：][ \t]*/gim, '').trim();
        return body;
    }).filter(Boolean);
    if (!segments.length) throw new TypeError('缺少页面级提示词');
    return {
        positive: segments[0],
        negative: '',
        characters: segments.slice(1).map(prompt => ({ positive: prompt, negative: '' })),
    };
}

function parseXmlImageBody(raw, sourceText) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) throw new TypeError('图片块内容为空');
    if (trimmed.length > 24000) throw new RangeError('漫画绘图指令过长，最多 24000 字符');
    const dict = extractComicCharacterDictionary(sourceText);
    const expanded = dict ? applyComicCharacterVariables(trimmed, dict) : trimmed;
    if (/^\s*@(?:page|position|panel)\b/i.test(expanded)) {
        return parseComicBody(expanded);
    }
    if (/^\s*\{/.test(expanded)) {
        const v83 = parseMangaTaiV83Json(expanded);
        if (v83) return v83;
        return readBodyJson(expanded);
    }
    return parseMangaTaiPipeProtocol(expanded);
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
            if (/^@[a-z][a-z0-9_]*(?:[:：]|\s|$)/i.test(trimmed)) throw new TypeError('未知漫画标记：' + trimmed.split(/\s+/)[0]);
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
            if (html[1].toLowerCase() === 'image') {
                offset = next; continue;
            }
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
        if (match.groups.body === undefined && match.groups.comic === undefined && match.groups.xmlImage === undefined) {
            return { ...location, tags: normalizeChatMessageImageTags(match.groups.plain ?? match.groups.wide ?? match.groups.inner) };
        }
        try {
            const { body, comic, xmlImage } = match.groups;
            const parsed = xmlImage !== undefined
                ? parseXmlImageBody(xmlImage, source)
                : (comic === undefined ? readBodyJson(body) : (/^\s*\{/.test(comic) ? (parseMangaTaiV83Json(comic) ?? readBodyJson(comic)) : parseComicBody(comic)));
            const novelAI = normalizeNovelBodyObject(parsed);
            return { ...location, tags: novelAI.scene, novelAI, ...(xmlImage !== undefined || comic !== undefined ? { comic: true } : {}) };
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
            if (start !== last && match.groups.body === undefined && match.groups.comic === undefined && match.groups.xmlImage === undefined && !/[\r\n]/.test(match[0])) continue;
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
    const matchedRawStarts = new Set();
    const rawGroups = group(candidates), shownGroups = group(visible);
    const remainingShown = [];
    for (const [marker, shown] of shownGroups) {
        const raw = rawGroups.get(marker) || [];
        // A display regex can hide/duplicate occurrences: do not guess which raw
        // occurrence belongs to the remaining visible tag.
        const ambiguous = raw.length > 1 && raw.some(item => item.marker !== raw[0].marker)
            && shown.some((item, i) => item.marker !== raw[i]?.marker);
        if (raw.length !== shown.length || ambiguous) { remainingShown.push(...shown); continue; }
        shown.forEach((item, index) => {
            matchedRawStarts.add(raw[index].start);
            matched.push({ ...item, candidate: raw[index] });
        });
    }
    // Second pass for comic / <image> blocks whose underscores/asterisks/quotes
    // were consumed by Showdown Markdown emphasis (e.g. black_hair, blue_eyes -> <em>).
    if (remainingShown.length) {
        const remainingRaw = candidates.filter(c => !matchedRawStarts.has(c.start) && COMIC_OR_XML_MARKER.test(c.marker));
        const comicShown = [];
        for (const item of remainingShown) {
            if (COMIC_OR_XML_MARKER.test(item.marker)) comicShown.push(item);
            else unmatched.push(item);
        }
        if (comicShown.length && remainingRaw.length) {
            const rawLoose = groupLoose(remainingRaw), shownLoose = groupLoose(comicShown);
            for (const [key, shown] of shownLoose) {
                const raw = rawLoose.get(key) || [];
                if (raw.length !== shown.length) { unmatched.push(...shown); continue; }
                shown.forEach((item, index) => {
                    matchedRawStarts.add(raw[index].start);
                    matched.push({ ...item, candidate: raw[index] });
                });
            }
        } else {
            unmatched.push(...comicShown);
        }
    }
    // Entries above contain the candidate as well; retain text traversal order.
    matched.sort((a, b) => visible.findIndex(item => item.node === a.node && item.offset === a.offset)
        - visible.findIndex(item => item.node === b.node && item.offset === b.offset));
    const allowed = new Set(allowedCandidates.map(tag => tag.start));
    return { matched: matched.filter(item => allowed.has(item.candidate.start)), unmatched };
}

function normalizeMarkdownDisplayKey(marker) {
    return String(marker || '')
        .replace(/[\u200B\uFEFF]/g, '')
        .replace(/[\\_*~`]/g, '')
        .replace(/[“”„‟]/g, '"')
        .replace(/[‘’‚‛]/g, "'")
        .replace(/…/g, '...')
        .replace(/[—–]/g, '--')
        .replace(/[\r\n][ \t\r\n]*/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .trim();
}

function groupLoose(items) {
    const groups = new Map();
    for (const item of items) {
        const key = normalizeMarkdownDisplayKey(item.marker);
        const values = groups.get(key) || [];
        values.push(item);
        groups.set(key, values);
    }
    return groups;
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
