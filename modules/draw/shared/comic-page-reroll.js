// Single-page comic AI reroll protocol ported from MangaTai 1.3.1,
// upgraded to support both <image>...</image> and [nai-comic]...[/nai-comic]
// as well as Meowssiah's <think_nya> round planning.
import { parseChatImageTags } from './chat-message-image-markup.js';

const PAGE_BLOCK_RE = /<image(?:\s[^>]*)?>([\s\S]*?)<\/image\s*>|[【［[]\s*(?:nai|novelai)[-_]?comic\s*[\]】］]([\s\S]*?)[【［[]\s*[/／]\s*(?:nai|novelai)[-_]?comic\s*[\]】］]/gi;

export function detectComicMessageMode(message) {
    const text = String(message || '');
    const roundThinking = /<(?:thinking|think_nya)\b[^>]*>([\s\S]*?)<\/(?:thinking|think_nya)>/i.exec(text);
    const roundComic = /<comic_plan\b[^>]*>([\s\S]*?)<\/comic_plan>/i.exec(text);
    if (roundThinking && /(?:^|\n)\s*-\s*角色DNA\s*[:：]/m.test(roundThinking[1])) return 'new';
    if (roundComic && /(?:^|\n)\s*-\s*角色母表\s*[:：]/m.test(roundComic[1])) return 'legacy';
    if (roundThinking && roundComic) return roundThinking.index < roundComic.index ? 'new' : 'legacy';
    return roundComic ? 'new' : 'legacy';
}

export function extractRoundPlan(message) {
    const text = String(message || '');
    const mode = detectComicMessageMode(text);
    const tags = mode === 'new' ? ['thinking', 'think_nya', 'comic_plan'] : ['comic_plan', 'thinking', 'think_nya'];
    for (const tag of tags) {
        const rx = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
        const m = rx.exec(text);
        if (m && String(m[1] || '').trim()) {
            return { mode, tag, inner: String(m[1]).trim() };
        }
    }
    return null;
}

export function findComicPageBlocks(message) {
    const text = String(message || '');
    const matches = [];
    PAGE_BLOCK_RE.lastIndex = 0;
    let m;
    while ((m = PAGE_BLOCK_RE.exec(text)) !== null) {
        const isXml = m[1] !== undefined;
        matches.push({
            raw: m[0],
            inner: String(isXml ? m[1] : m[2]).trim(),
            wrapper: isXml ? 'xml' : 'bracket',
            start: m.index,
            end: PAGE_BLOCK_RE.lastIndex,
        });
    }
    return matches;
}

export function parsePageBlocks(message, pageNo) {
    const pNo = Number(pageNo);
    const text = String(message || '');
    if (!Number.isInteger(pNo) || pNo < 1) return { ok: false, reason: '无效页码' };
    const matches = findComicPageBlocks(text);
    if (pNo > matches.length) return { ok: false, reason: `未找到第 ${pNo} 页分镜` };
    const mode = detectComicMessageMode(text);
    const tag = mode === 'new' ? 'comic_plan' : 'thinking';
    const prevEnd = pNo > 1 ? matches[pNo - 2].end : 0;
    const segment = text.slice(prevEnd, matches[pNo - 1].start);
    const rx = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
    let last = null;
    let m;
    while ((m = rx.exec(segment)) !== null) {
        last = { inner: String(m[1] || '').trim(), index: m.index, raw: m[0] };
    }
    return {
        ok: true,
        mode,
        planTag: tag,
        wrapper: matches[pNo - 1].wrapper,
        planningInner: last ? last.inner : '',
        imageInner: matches[pNo - 1].inner,
        hasPlanning: Boolean(last),
    };
}

export function updatePageBlocks(message, pageNo, newPlanning, newImage) {
    const pNo = Number(pageNo);
    const text = String(message || '');
    if (!Number.isInteger(pNo) || pNo < 1 || !text) throw new Error('无效参数');
    const matches = findComicPageBlocks(text);
    if (pNo > matches.length) throw new Error(`未找到第 ${pNo} 页分镜`);
    const target = matches[pNo - 1];
    const prevEnd = pNo > 1 ? matches[pNo - 2].end : 0;
    const segment = text.slice(prevEnd, target.start);
    const tag = detectComicMessageMode(text) === 'new' ? 'comic_plan' : 'thinking';
    const rx = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
    let last = null;
    let m;
    while ((m = rx.exec(segment)) !== null) last = { index: m.index, length: m[0].length };
    const cleanPlanning = String(newPlanning ?? '').trim();
    const cleanImage = String(newImage ?? '').trim();
    const wrappedImage = target.wrapper === 'bracket'
        ? `[nai-comic]\n${cleanImage}\n[/nai-comic]`
        : `<image>\n${cleanImage}\n</image>`;
    if (last) {
        const newSegment = `${segment.slice(0, last.index)}<${tag}>\n${cleanPlanning}\n</${tag}>${segment.slice(last.index + last.length)}`;
        return text.slice(0, prevEnd) + newSegment + wrappedImage + text.slice(target.end);
    }
    const insert = cleanPlanning ? `<${tag}>\n${cleanPlanning}\n</${tag}>\n` : '';
    return text.slice(0, target.start) + insert + wrappedImage + text.slice(target.end);
}

export function buildPageRerollReference(message, pageNo, currentPlanning, currentImage) {
    const source = String(message || '');
    const round = extractRoundPlan(source);
    const matches = findComicPageBlocks(source);
    const target = Number(pageNo);
    if (!Number.isInteger(target) || target < 1 || target > matches.length) {
        throw new Error('目标页不在当前消息的页面范围内');
    }
    const mode = round?.mode || detectComicMessageMode(source);
    const tag = mode === 'new' ? 'comic_plan' : 'thinking';
    const pages = [];
    for (let index = 1; index <= matches.length; index++) {
        const page = parsePageBlocks(source, index);
        if (!page.ok) throw new Error(page.reason || `读取第 ${index} 页失败`);
        const planning = index === target && currentPlanning != null ? String(currentPlanning).trim() : page.planningInner;
        const image = index === target && currentImage != null ? String(currentImage).trim() : page.imageInner;
        pages.push(`<page_reference page="${index}">\n<${tag}>\n${planning}\n</${tag}>\n<image>\n${image}\n</image>\n</page_reference>`);
    }
    const roundPart = round ? `<${round.tag}>\n${round.inner}\n</${round.tag}>\n\n` : '';
    return `<comic_reroll_reference readonly="true">\n${roundPart}${pages.join('\n\n')}\n</comic_reroll_reference>`;
}

export function buildPageRerollRequest(pageNo, sourceMessage, currentPlanning, currentImage, customRequirement) {
    const pNo = Number(pageNo);
    const mode = detectComicMessageMode(sourceMessage);
    const requirement = String(customRequirement || '').trim() || '保持人物、衣着、场景和剧情连续，优化目标页的分镜构图与提示词。';
    const tag = mode === 'new' ? 'comic_plan' : 'thinking';
    const identity = mode === 'new' ? '角色DNA' : '角色母表';
    const reference = buildPageRerollReference(sourceMessage, pNo, currentPlanning, currentImage);
    return {
        mode,
        reference,
        userPrompt: [
            '你正在执行单页漫画重roll。只读参考资料已提供，不得复述、改写或输出其他页面与整轮规划。',
            `只重写第 ${pNo} 页：必须且只能输出一组 <${tag}>...</${tag}> 和一组 <image>...</image>。`,
            '<image> 使用分段文本协议：@page 后按 @panel 编号、@character 编号组织；人物正面词接在人物标记后，独立负面词用 @negative，页面或画格非人物内容用 @non_character；无人物的格只写画格段。自动定位省略坐标，手动定位在 @page 前写 @position manual，并为每个人物写 @center x,y。不要输出 JSON。',
            `沿用只读参考中的${identity}、已生效外观变化、画风、色彩、对白语言及连续状态。可见人物必须在其所属画格独立写出本镜头可见的完整外观及衣着，不得用编号或前格代替。`,
            `用户对第 ${pNo} 页的要求：${requirement}`,
        ].join('\n'),
    };
}

export function reconstructComicSectionFromBody(body, fallbackTags = '') {
    const scene = String(body?.scene ?? fallbackTags ?? '').trim();
    const neg = String(body?.negativePrompt ?? '').trim();
    const chars = Array.isArray(body?.characterPrompts) ? body.characterPrompts : [];
    const hasManualCenter = chars.some(slot => slot?.center && Number.isFinite(Number(slot.center.x)) && Number.isFinite(Number(slot.center.y)));
    const chunks = [];
    if (hasManualCenter) chunks.push('@position manual');
    chunks.push(`@page\n${scene}`);
    if (neg) chunks.push(`@negative\n${neg}`);
    if (chars.length) {
        chunks.push('@panel P1');
        chars.forEach((slot, index) => {
            chunks.push(`@character C${index + 1}\n${String(slot?.prompt || '').trim()}`);
            if (String(slot?.uc || '').trim()) chunks.push(`@negative\n${String(slot.uc).trim()}`);
            if (hasManualCenter && slot?.center) chunks.push(`@center ${slot.center.x},${slot.center.y}`);
        });
    }
    return chunks.join('\n\n');
}

export function updateComicPlanAtPage(message, pageNo, newPlanning) {
    const pNo = Number(pageNo);
    const text = String(message || '');
    const cleanPlanning = String(newPlanning || '').trim();
    if (!Number.isInteger(pNo) || pNo < 1 || !cleanPlanning || !text) return text;
    const rx = /<comic_plan\b[^>]*>[\s\S]*?<\/comic_plan>/gi;
    const matches = [];
    let m;
    while ((m = rx.exec(text)) !== null) {
        matches.push({ start: m.index, end: rx.lastIndex });
    }
    if (pNo > matches.length) return text;
    const target = matches[pNo - 1];
    return `${text.slice(0, target.start)}<comic_plan>\n${cleanPlanning}\n</comic_plan>${text.slice(target.end)}`;
}

export function buildSlotRerollRequest({ messageText = '', pageNo = 1, preview = null, fallbackTags = '', requirement = '' } = {}) {
    const pNo = Math.max(1, Number(pageNo) || 1);
    const source = String(messageText || '');
    const mode = detectComicMessageMode(source);
    const round = extractRoundPlan(source);
    const planMatches = [...source.matchAll(/<comic_plan\b[^>]*>([\s\S]*?)<\/comic_plan>/gi)];
    const targetPlan = planMatches[pNo - 1]?.[1]?.trim() || '';
    const body = preview?.providerMetadata?.novelBody || preview?.placement?.task?.novelAI || null;
    const reconstructedImage = reconstructComicSectionFromBody(body, preview?.tags || fallbackTags);
    const roundPart = round ? `<${round.tag}>\n${round.inner}\n</${round.tag}>\n\n` : '';
    const pageTag = mode === 'new' ? 'comic_plan' : 'thinking';
    const reference = `<comic_reroll_reference readonly="true">\n${roundPart}<page_reference page="${pNo}">\n<${pageTag}>\n${targetPlan}\n</${pageTag}>\n<image>\n${reconstructedImage}\n</image>\n</page_reference>\n</comic_reroll_reference>`;
    const reqText = String(requirement || '').trim() || '保持人物、衣着、场景和剧情连续，优化目标页的分镜构图与提示词。';
    const identity = mode === 'new' ? '角色DNA' : '角色母表';
    return {
        mode,
        reference,
        userPrompt: [
            '你正在执行单页漫画重roll。只读参考资料已提供，不得复述、改写或输出其他页面与整轮规划。',
            `只重写第 ${pNo} 页：必须且只能输出一组 <${pageTag}>...</${pageTag}> 和一组 <image>...</image>。`,
            '<image> 使用分段文本协议：@page 后按 @panel 编号、@character 编号组织；人物正面词接在人物标记后，独立负面词用 @negative，页面或画格非人物内容用 @non_character；无人物的格只写画格段。自动定位省略坐标，手动定位在 @page 前写 @position manual，并为每个人物写 @center x,y。不要输出 JSON。',
            `沿用只读参考中的${identity}、已生效外观变化、画风、色彩、对白语言及连续状态。可见人物必须在其所属画格独立写出本镜头可见的完整外观及衣着，不得用编号或前格代替。`,
            `用户对第 ${pNo} 页的要求：${reqText}`,
        ].join('\n'),
    };
}

export function parseRerollResponse(responseText, mode = 'new') {
    const text = String(responseText || '').trim();
    if (!text) return { ok: false, error: 'AI 返回内容为空' };
    const expected = mode === 'new' ? 'comic_plan' : 'thinking';
    const thinking = text.match(/<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi) || [];
    const comic = text.match(/<comic_plan\b[^>]*>[\s\S]*?<\/comic_plan>/gi) || [];
    const imageBlocks = findComicPageBlocks(text);
    const tag = mode === 'legacy' && !thinking.length && comic.length === 1 ? 'comic_plan' : expected;
    const plans = tag === 'thinking' ? thinking : comic;
    if (imageBlocks.length !== 1) {
        return { ok: false, error: '单页输出必须恰好包含一组 <image>（或 [nai-comic]）生图块' };
    }
    const planRaw = plans.length === 1
        ? plans[0].replace(new RegExp(`^<${tag}\\b[^>]*>|<\\/${tag}>$`, 'gi'), '').trim()
        : '';
    if (planRaw) {
        const pageHeadings = planRaw.match(/\[Page\s+\d+\s*\]/gi) || [];
        if (/(?:^|\n)\s*-\s*(?:角色母表|角色DNA|戏剧节拍|本轮外观变化|规划总页数|逐页剧情分配契约)\s*[:：]/m.test(planRaw) || pageHeadings.length > 1) {
            return { ok: false, error: '返回的页面规划含有整轮规划或多个页面，已停止回填' };
        }
    }
    const parsedTags = parseChatImageTags(imageBlocks[0].raw);
    if (!parsedTags.length || parsedTags[0].error || !parsedTags[0].novelAI) {
        return { ok: false, error: parsedTags[0]?.error || '重roll结果不是有效的漫画生图协议' };
    }
    return {
        ok: true,
        planning: planRaw,
        image: imageBlocks[0].inner,
        rawImageBlock: imageBlocks[0].raw,
        novelAI: parsedTags[0].novelAI,
    };
}
