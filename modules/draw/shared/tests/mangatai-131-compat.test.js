import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { parseChatImageTags, findRenderedChatImageTags } from '../chat-message-image-markup.js';
import { prepareImageInput } from '../prepared-image-input.js';
import { compileDrawRunImages } from '../../node-entry.js';
import { projectMessageProse } from '../../../story-summary/vector/utils/message-prose.js';
import {
    extractStylesFromPreset,
    parseMangaStyleImportJson,
    parseStyleContent,
    sanitizeComicNegativePrompt,
} from '../../providers/novelai/manga-style-library.js';
import { createApiPresetRotator } from '../../providers/novelai/novel-api-rotation.js';
import {
    buildPageRerollRequest,
    buildSlotRerollRequest,
    detectComicMessageMode,
    parsePageBlocks,
    parseRerollResponse,
    updateComicPlanAtPage,
    updatePageBlocks,
} from '../comic-page-reroll.js';
import { buildFloorMobi } from '../comic-mobi-export.js';

test('MangaTai 1.3.1 <image> v1.2 section protocol parses, compiles safely on V5, and strips prose', () => {
    const raw = [
        '<think_nya>小猫规划中</think_nya>',
        '<game>',
        '<comic_plan>',
        '[Page 1]',
        '- 布局: 两格漫画',
        '</comic_plan>',
        '<image>',
        '@page',
        '1boy, 1girl, comic, 2 panels, 見開きページ, text, chinese text',
        '@non_character',
        'sound effects',
        'Text: 咚！',
        '@panel P1',
        'This is the wide panel in the upper half of the page. rainy street.',
        '@character C1',
        'girl, long_black_hair, blue_eyes, school_uniform, speech bubble, 縦書き',
        'Text: 等等，别走！',
        '@negative',
        'short hair, male',
        '@panel P2',
        'This is the lower panel. close-up.',
        '@character C2',
        'boy, short_brown_hair, @_@ face, looking back',
        '</image>',
        '</game>',
    ].join('\n');

    const tags = parseChatImageTags(raw);
    assert.equal(tags.length, 1);
    assert.equal(tags[0].error, undefined);
    assert.equal(tags[0].comic, true);
    assert.equal(tags[0].novelAI.characterPrompts.length, 2);
    assert.match(tags[0].novelAI.scene, /見開きページ/);
    assert.match(tags[0].novelAI.scene, /Text: 咚！$/);
    assert.equal(tags[0].novelAI.characterPrompts[0].uc, 'short hair, male');
    assert.match(tags[0].novelAI.characterPrompts[1].prompt, /@_@ face/);

    // Verify V5 comic safety guard disables built-in V5 "no text" & "screentone/multiple views" presets automatically.
    const tasks = [{ ...tags[0].novelAI, novelBody: true, comicMode: true, placement: tags[0] }];
    const recipe = {
        params: { model: 'nai-diffusion-5-full', width: 832, height: 1216, v5QualityPresetId: 'standard', v5UcPresetId: 'heavy' },
        timeout: 5000, requestDelay: { min: 0, max: 0 }, seeds: [7], autoLearnEnabled: false,
        autoLearnMode: 'new_only', positivePrefix: 'artist:2015x127', negativePrefix: 'lowres, bad anatomy',
    };
    const direct = prepareImageInput('novelai', tasks, { ...recipe, resolveForBackend: false });
    const server = compileDrawRunImages('novelai', tasks, { ...recipe, resolveForBackend: true });
    assert.deepEqual(direct.compiledBatch.items, server.items);
    const params = server.items[0].request.payload.parameters;
    assert.equal(params.width, 1216);
    assert.equal(params.height, 832);
    assert.equal(params.qualityPresetId, 'none');
    assert.equal(params.ucPresetId, 'none');
    assert.doesNotMatch(params.v4_prompt.caption.base_caption, /\bno text\b/i);
    assert.doesNotMatch(params.negative_prompt, /\bscreentone\b|\bmultiple views\b|\bnsfw\b/i);
    assert.equal(projectMessageProse('前文' + tags[0].marker + '后文'), '前文后文');
});

test('MangaTai 1.3.1 v8.3 JSON, pipe protocol, and legacy 角色母表 variable expansion', () => {
    const v83 = '<image>' + JSON.stringify({
        format: 'nai5-comic',
        position_mode: 'manual',
        page: { base: '1girl, comic, 2 panels', non_character: 'Text: 旁白' },
        panels: [{
            id: 'P1',
            description: 'classroom',
            characters: [{ character_id: 'C1', positive: 'girl, smile', negative: 'boy', center: { x: 0.3, y: 0.5 } }],
        }],
    }) + '</image>';
    const [t1] = parseChatImageTags(v83);
    assert.equal(t1.error, undefined);
    assert.match(t1.novelAI.scene, /classroom\nText: 旁白/);
    assert.deepEqual(t1.novelAI.characterPrompts[0].center, { x: 0.3, y: 0.5 });

    const legacy = [
        '<comic_plan>',
        '- 角色母表:',
        '  - C1:',
        '    - 固定身份词: 1girl, silver hair',
        '    - 初始服装词: white dress',
        '</comic_plan>',
        '<image>comic, cafe | @C1, @C1_outfit, smiling</image>',
    ].join('\n');
    const [t2] = parseChatImageTags(legacy);
    assert.equal(t2.error, undefined);
    assert.equal(t2.novelAI.scene, 'comic, cafe');
    assert.equal(t2.novelAI.characterPrompts[0].prompt, '1girl, silver hair, white dress, smiling');
});

test('DOM matching survives Showdown Markdown <em>/<strong> created by Danbooru underscores', () => {
    const src = '<game>\n[nai-comic]\n@page\n1girl, black_hair, blue_eyes, school_uniform\n@character C1\ngirl, long_hair, *whispering*\nText: 你好\n[/nai-comic]\n</game>';
    const candidates = parseChatImageTags(src);
    assert.equal(candidates.length, 1);
    // Simulate Showdown turning _hair, blue_ into <em>hair, blue</em> and *whispering* into <em>whispering</em>
    const html = '<div><p><game><br>[nai-comic]<br>@page<br>1girl, black<em>hair, blue</em>eyes, school_uniform<br>@character C1<br>girl, long_hair, <em>whispering</em><br>Text: 你好<br>[/nai-comic]<br></game></p></div>';
    const { document } = parseHTML(html);
    const { matched } = findRenderedChatImageTags(document.querySelector('div'), candidates);
    assert.equal(matched.length, 1);
    assert.equal(matched[0].candidate, candidates[0]);
});

test('MangaTai style library parser, preset extractor, JSON importer, and UC sanitizer', () => {
    const parsed = parseStyleContent('{{// comment}}\n[正面]\nartist:a, masterpiece\n[负面]\nlowres, blank page, screentone');
    assert.equal(parsed.positive, 'artist:a, masterpiece');
    assert.equal(parsed.negative, 'lowres, blank page, screentone');
    const sanitized = sanitizeComicNegativePrompt(parsed.negative);
    assert.equal(sanitized.value, 'lowres');
    assert.deepEqual(sanitized.dropped, ['blank page', 'screentone']);

    const extracted = extractStylesFromPreset({
        prompts: [
            { identifier: 's1', name: '画风-黑白', content: '[正面]\nmonochrome\n[负面]\ncolor' },
            { identifier: 's2', name: '普通条目', content: 'ignored' },
        ],
    });
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].name, '黑白');
    assert.equal(extracted[0].positivePrefix, 'monochrome');

    const importedArr = parseMangaStyleImportJson([{ name: '柔光', positivePrompt: 'soft light', negativePrompt: 'blur' }]);
    assert.equal(importedArr.length, 1);
    assert.equal(importedArr[0].positivePrefix, 'soft light');

    const importedObj = parseMangaStyleImportJson({ presets: { 复古: { fixedPrompt: 'retro', fixedPrompt_end: 'ink', negativePrompt: '3d' } } });
    assert.equal(importedObj.length, 1);
    assert.equal(importedObj[0].positivePrefix, 'retro, ink');
});

test('API preset rotator rotates across idle keys and queues when busy', async () => {
    const rotator = createApiPresetRotator();
    const presets = [
        { id: 'a', name: 'A', apiKey: 'key-a', apiBaseUrl: '' },
        { id: 'b', name: 'B', apiKey: 'key-b', apiBaseUrl: 'https://proxy.example' },
    ];
    const lease1 = await rotator.acquire({ apiPresets: presets });
    const lease2 = await rotator.acquire({ apiPresets: presets });
    assert.equal(lease1.id, 'a');
    assert.equal(lease2.id, 'b');
    let lease3Resolved = false;
    const p3 = rotator.acquire({ apiPresets: presets }).then(l => { lease3Resolved = true; return l; });
    await Promise.resolve();
    assert.equal(lease3Resolved, false);
    lease1.release();
    const lease3 = await p3;
    assert.equal(lease3.id, 'a');
    lease2.release();
    lease3.release();
});

test('Comic single-page reroll helpers & MOBI builder', () => {
    const msg = [
        '<think_nya>\n- 角色DNA:\n  - C1: girl\n</think_nya>',
        '<comic_plan>\n[Page 1]\n- 布局: 两格\n</comic_plan>',
        '<image>\n@page\n1girl, comic, 2 panels\n@panel P1\nroom\n</image>',
    ].join('\n');
    assert.equal(detectComicMessageMode(msg), 'new');
    const p1 = parsePageBlocks(msg, 1);
    assert.equal(p1.ok, true);
    const req = buildPageRerollRequest(1, msg, p1.planningInner, p1.imageInner, '加个特写');
    assert.match(req.reference, /comic_reroll_reference/);
    assert.match(req.userPrompt, /加个特写/);
    const resp = parseRerollResponse('<comic_plan>\n[Page 1]\n- 布局: 特写\n</comic_plan>\n<image>\n@page\n1girl, close-up\n@panel P1\nface\n</image>', 'new');
    assert.equal(resp.ok, true);
    const updated = updatePageBlocks(msg, 1, resp.planning, resp.image);
    assert.match(updated, /1girl, close-up/);

    // Verify slot-based reroll after <image> has been replaced by [image:slot-1]
    const placedMsg = [
        '<think_nya>\n- 角色DNA:\n  - C1: girl\n</think_nya>',
        '<comic_plan>\n[Page 1]\n- 布局: 两格\n</comic_plan>',
        '[image:slot-1]',
    ].join('\n');
    const slotReq = buildSlotRerollRequest({
        messageText: placedMsg,
        pageNo: 1,
        preview: {
            tags: '1girl, comic, 2 panels',
            providerMetadata: {
                comicMode: true,
                novelBody: {
                    scene: '1girl, comic, 2 panels',
                    negativePrompt: 'blur',
                    characterPrompts: [{ prompt: 'girl, smile', uc: 'boy', center: { x: 0.3, y: 0.5 } }],
                },
            },
        },
        requirement: '改成俯视特写',
    });
    assert.match(slotReq.userPrompt, /你正在执行单页漫画重roll/);
    assert.match(slotReq.reference, /<comic_reroll_reference readonly="true">/);
    assert.match(slotReq.reference, /@position manual/);
    assert.match(slotReq.reference, /@center 0\.3,0\.5/);
    const updatedPlan = updateComicPlanAtPage(placedMsg, 1, '[Page 1]\n- 布局: 俯视特写');
    assert.match(updatedPlan, /俯视特写/);

    const fakePng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const mobi = buildFloorMobi([fakePng, fakePng], '测试漫画');
    assert.ok(mobi instanceof Uint8Array && mobi.length > 300);
    const headerStr = new TextDecoder('ascii').decode(mobi.subarray(60, 68));
    assert.equal(headerStr, 'BOOKMOBI');
});
