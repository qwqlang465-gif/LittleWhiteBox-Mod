import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { parseChatImageTags, findRenderedChatImageTags } from '../chat-message-image-markup.js';
import { prepareImageInput } from '../prepared-image-input.js';
import { compileDrawRunImages } from '../../node-entry.js';
import { projectMessageProse } from '../../../story-summary/vector/utils/message-prose.js';

const block = body => '[nai-comic]\n' + body + '\n[/nai-comic]';
const one = body => parseChatImageTags(block(body))[0];
const speech = 'red scarf\nText: “等等，别走！”\n\n回来、回来！';
const second = 'blue coat\nText: Hello, world!\n\n"我在这里。"';
const comic = [
    '@position manual', '@page', 'manga, 見開きページ,,', 'Text: 雨停了。', '@negative', 'noise,',
    '@negative', 'blur', '@non_character', 'bridge.', 'Text: 滴答', '@panel P1', 'close-up',
    '@character C1', speech, '@negative', 'hat', '@center 0.25，0.5',
    '@panel P2', 'window', 'Text: 次日', '@non_character', 'bell', 'Text: 叮！',
    '@character C2', '@id blue', second, '@center .75, .5', '@negative', 'gloves',
].join('\n');

function compile(body) {
    const tag = one(body);
    assert.equal(tag.error, undefined);
    const tasks = [{ ...tag.novelAI, novelBody: true, placement: tag }];
    const recipe = {
        params: { model: 'nai-diffusion-5-full', width: 832, height: 1216, v5QualityPresetId: 'none', v5UcPresetId: 'none' },
        timeout: 5000, requestDelay: { min: 0, max: 0 }, seeds: [42], autoLearnEnabled: false,
        autoLearnMode: 'new_only', positivePrefix: 'artist:first', positiveSuffix: 'ink',
        registryProfiles: new Map([['blue', { core_visual: {}, current_state: {} }]]),
    };
    const direct = prepareImageInput('novelai', tasks, { ...recipe, resolveForBackend: false });
    const server = compileDrawRunImages('novelai', tasks, { ...recipe, resolveForBackend: true });
    assert.deepEqual(direct.compiledBatch.items, server.items);
    assert.deepEqual(direct.metadata[0].providerMetadata.novelBody, tag.novelAI);
    return server.items[0].request.payload.parameters;
}

test('comic: panels, page and per-slot text, negatives and explicit centers survive both compilers', () => {
    const page = one(comic).novelAI;
    assert.equal(page.scene, 'manga, 見開きページ, bridge. close-up, window, bell\nText: 雨停了。\n\n滴答\n\n次日\n\n叮！');
    assert.equal(page.negativePrompt, 'noise, blur');
    assert.equal(page.characterPrompts[1].characterId, 'blue');
    const p = compile(comic);
    assert.deepEqual([p.width, p.height, p.v4_prompt.use_order, p.v4_prompt.use_coords], [1216, 832, true, true]);
    assert.equal(p.v4_prompt.caption.base_caption, page.scene.replace('manga', 'artist:first, manga').replace('bell', 'bell, ink'));
    assert.deepEqual(p.v4_prompt.caption.char_captions.map(c => c.char_caption), [speech, second]);
    assert.deepEqual(p.v4_negative_prompt.caption.char_captions.map(c => c.char_caption), ['hat', 'gloves']);
    assert.deepEqual(p.v4_prompt.caption.char_captions.map(c => c.centers[0]), [{ x: .25, y: .5 }, { x: .75, y: .5 }]);
});

test('comic: inline text stays visual, dialogue never flips, empty and auto slots stay unpositioned', () => {
    const p = compile('@page\nsign with text: open\nText: 見開きページ');
    assert.equal(p.v4_prompt.caption.base_caption, 'artist:first, sign with text: open, ink\nText: 見開きページ');
    assert.deepEqual([p.width, p.height, p.v4_prompt.caption.char_captions], [832, 1216, []]);
    const q = compile('@position AUTO\n@page\ncomic\n@character\ncat\nText: wide spread');
    assert.deepEqual([q.width, q.height, q.v4_prompt.use_coords], [832, 1216, false]);
    const slots = one('@page\nsky\n@character\ncat\n@center 0,1\n@character\ndog').novelAI.characterPrompts;
    assert.deepEqual(slots, [{ prompt: 'cat', uc: '', center: { x: 0, y: 1 } }, { prompt: 'dog', uc: '' }]);
});

test('comic: shared limits and clear syntax failures', () => {
    const many = '@page\nsky' + '\n@character\ncat'.repeat(22);
    assert.equal(compile(many).v4_prompt.caption.char_captions.length, 22);
    assert.equal(one('@page\n' + 'x'.repeat(8000)).novelAI.scene.length, 8000);
    for (const [source, error] of [
        [many + '\n@character\nfox', /22/], ['@panel\nsky', /@page/], ['@page\nsky\n@typo', /@typo/],
        ['@page\nText: Hello', /正面|视觉/], ['@page\n@negative\nbad', /正面|视觉/],
        ['@page\nsky\n@position bogus', /@position/],
        ['@position auto\n@page\nsky\n@position manual', /@position/],
        ['@page\nsky\n@center 0,0', /@center/], ['@page\n@character\ncat\n@center 0,1.2', /center/],
        ['@page\n@character\ncat\n@center 0,', /center/], ['@page\n@character\ncat\n@id a/b', /档案/],
        ['@page\n' + 'x'.repeat(8001), /8000/], ['@page\n' + 'x'.repeat(24001), /过长|24000/],
    ]) assert.match(one(source).error, error, source.slice(0, 40));
});

test('comic: pairs, aliases, adjacent tags and unfinished directives keep exact offsets', () => {
    const json = '[nai-json]{"positive":"water"}[/nai-json]';
    const tag = block('@page\nsky');
    for (const name of ['nai-comic', 'NAI_COMIC', 'novelaicomic', 'NovelAI-comic']) {
        const raw = '【 \u200B' + name + ' 】\n  @PaGe  \nsky\n［ ／ ' + name + ' ］';
        assert.equal(parseChatImageTags(raw)[0].novelAI.scene, 'sky');
    }
    assert.deepEqual(parseChatImageTags('[nai-comic]\n@page\nsky\n[/novelai-comic]'), []);
    const mixed = '甲' + tag + json + '[img: tree]乙';
    const hits = parseChatImageTags(mixed);
    assert.deepEqual(hits.map(t => t.tags), ['sky', 'water', 'tree']);
    for (const t of hits) assert.equal(mixed.slice(t.start, t.end), t.marker);
    assert.equal(projectMessageProse(mixed), '甲乙');
    const broken = '[nai-comic]\n@page\nbroken\n';
    assert.deepEqual(parseChatImageTags(broken + '[img: tree]' + tag + json).map(t => t.tags), ['tree', 'sky', 'water']);
    assert.deepEqual(parseChatImageTags(broken + '[img: tree]\n[/nai-comic]').map(t => t.tags), ['tree']);
    assert.deepEqual(parseChatImageTags(broken + json + '[/nai-comic]').map(t => t.tags), ['water']);
});

test('comic: code, comments, opaque HTML, escape and filter rules are respected', () => {
    const tag = block('@page\nsky');
    const tick = String.fromCharCode(96);
    for (const fence of ['~~~', tick.repeat(3)]) assert.deepEqual(parseChatImageTags(fence + '\n' + tag + '\n' + fence), []);
    for (const name of ['pre', 'code', 'script', 'style', 'textarea']) {
        assert.deepEqual(parseChatImageTags('<' + name + '>' + tag + '</' + name + '>'), []);
    }
    for (const source of ['\\' + tag, '<!--' + tag + '-->', tick + tag + tick]) assert.deepEqual(parseChatImageTags(source), []);
    assert.deepEqual(parseChatImageTags('<cut>' + tag + '</cut>', [{ start: '<cut>', end: '</cut>' }]), []);
});

test('comic: Showdown br, CRLF, blank lines and adjacent paragraphs map to original candidate only', () => {
    const raw = block(comic).replaceAll('\n', '\r\n');
    const [candidate] = parseChatImageTags('前' + raw + '后');
    for (const sep of ['<br>', '<br>\n']) {
        const html = raw.replaceAll('\r\n\r\n', '</p>\n<p>').replaceAll('\r\n', sep);
        const { document } = parseHTML('<div><p>前' + html + '后</p></div>');
        const [hit] = findRenderedChatImageTags(document.querySelector('div'), [candidate]).matched;
        assert.equal(hit.candidate, candidate);
        assert.equal(hit.node.nodeValue.slice(0, hit.offset), '前');
        assert.equal(hit.endNode.nodeValue.slice(hit.endOffset), '后');
        assert.equal(hit.candidate.novelAI.characterPrompts[0].prompt, speech.replaceAll('\n', '\r\n'));
    }
});

test('comic: folds multiline visual and negative lines while preserving Text newlines and <game> DOM spans', () => {
    const multi = one([
        '@page', '1girl, comic, 2 panels', 'rainy street.', 'white border',
        '@negative', '4koma', 'extra limbs',
        '@panel P1', 'Top panel: dark sky', 'wet ground.',
        '@character C1', 'young woman, black hair', 'white coat', 'Text: 第一句', '', '第二句',
        '@negative', 'male', 'short hair',
    ].join('\n')).novelAI;
    assert.equal(multi.scene, '1girl, comic, 2 panels, rainy street. white border, Top panel: dark sky, wet ground.');
    assert.equal(multi.negativePrompt, '4koma, extra limbs');
    assert.deepEqual(multi.characterPrompts, [{ prompt: 'young woman, black hair, white coat\nText: 第一句\n\n第二句', uc: 'male, short hair' }]);

    const src = '<game>\n正文。\n[nai-comic]\n@page\nsky\n@character C1\ngirl\nText: 你好\n\n再见\n[/nai-comic]\n</game>';
    const [cand] = parseChatImageTags(src);
    const { document } = parseHTML('<div><p><game><br>正文。<br>[nai-comic]<br>@page<br>sky<br>@character C1<br>girl<br>Text: 你好</game></p>\n<p>再见<br>[/nai-comic]<br></game></p></div>');
    const dom = findRenderedChatImageTags(document.querySelector('div'), [cand]);
    assert.equal(dom.matched.length, 1);
    assert.equal(dom.matched[0].candidate, cand);

    const tolerant = one([
        '@page: 1girl, comic, single panel, park.',
        '@negative: 4koma, extra limbs',
        '@non_character: sound effects',
        'Text：咚！   ',
        '@character: C1',
        'young woman, black hair',
        'Text：喂，别走！   ',
        '@negative: male',
    ].join('\n')).novelAI;
    assert.equal(tolerant.scene, '1girl, comic, single panel, park. sound effects\nText: 咚！');
    assert.equal(tolerant.negativePrompt, '4koma, extra limbs');
    assert.deepEqual(tolerant.characterPrompts, [{ prompt: 'young woman, black hair\nText: 喂，别走！', uc: 'male' }]);

    const inlineTag = one([
        '@page', '1girl, comic, 2 panels, cafe.',
        '@panel P1: Top panel: sunlit cafe',
        '@character 1.1::nozomi (blue archive)::, blue archive',
        'petite teen girl, light green hair',
        '@panel Bottom panel: close-up',
        '@character C2: 1.1::hikari (blue archive)::, blue archive',
        'light green hair, looking up',
    ].join('\n')).novelAI;
    assert.equal(inlineTag.scene, '1girl, comic, 2 panels, cafe. Top panel: sunlit cafe, Bottom panel: close-up');
    assert.deepEqual(inlineTag.characterPrompts, [
        { prompt: '1.1::nozomi (blue archive)::, blue archive, petite teen girl, light green hair', uc: '' },
        { prompt: '1.1::hikari (blue archive)::, blue archive, light green hair, looking up', uc: '' },
    ]);

    const latePos = compile([
        '@page', '1boy, 2girls, comic, single panel, room.',
        '@position', 'manual',
        '@character C1', 'girl on left', '@position 0.26, 0.64',
        '@character C2', 'boy in center', '@center', '(0.50, 0.36)',
        '@character C3', 'girl on right', '@center x: 0.74, y: 0.64',
    ].join('\n'));
    assert.equal(latePos.v4_prompt.use_coords, true);
    assert.deepEqual(latePos.v4_prompt.caption.char_captions.map(c => c.centers[0]), [
        { x: 0.26, y: 0.64 }, { x: 0.5, y: 0.36 }, { x: 0.74, y: 0.64 },
    ]);

    const manualNoCenter = compile('@position manual\n@page\nsky\n@character C1\ncat\n@character C2\ndog');
    assert.equal(manualNoCenter.v4_prompt.use_coords, false);

    const manualPartial = compile([
        '@position manual', '@page', 'comic, 2 panels, room.',
        '@character C1', 'girl on left', '@center 0.25 0.5',
        '@character C2', 'boy on right', '@center x: 0.75 y: 0.5', '@center 0.8, 0.4',
        '@character C3', 'close-up without center',
    ].join('\n'));
    assert.equal(manualPartial.v4_prompt.use_coords, true);
    assert.deepEqual(manualPartial.v4_prompt.caption.char_captions.map(c => c.centers[0]), [
        { x: 0.25, y: 0.5 }, { x: 0.8, y: 0.4 }, { x: 0.5, y: 0.5 },
    ]);
});
