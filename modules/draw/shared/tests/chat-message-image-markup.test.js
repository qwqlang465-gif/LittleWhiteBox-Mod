import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { parseChatImageTags, findRenderedChatImageTags, normalizeChatMessageImageTags, collectFilterRuleRanges } from '../chat-message-image-markup.js';
import { DEFAULT_MESSAGE_FILTER_RULES } from '../message-filter-rules.js';

// Acceptance (cost: unwanted charges / wrong chat replacement): filtered tags
// never submit requests, while body tags retain their exact original positions.

test('tag aliases normalize input while retaining exact source offsets', () => {
    const source = '前文[图片: sketchy: 1girl,  smile, ]后文[img: tree]';
    const tags = parseChatImageTags(source);
    assert.equal(tags.length, 2);
    assert.equal(tags[0].tags, 'nsfw, 1girl, smile');
    for (const tag of tags) assert.equal(source.slice(tag.start, tag.end), tag.marker);
    assert.equal(normalizeChatMessageImageTags('a,, b'), 'a, b');
});

test('code, comments, escapes and HTML attributes are not image requests', () => {
    const source = [
        '`[img: inline]` [img: yes]',
        '```text\n[img: fenced]\n```',
        '    [img: indented]',
        '<div title="[img: attr]">[图片: visible]</div>',
        '<pre>[img: htmlcode]</pre><!--[img: comment]-->',
        '\\[img: escaped]',
        '<script>"[img: script]"</script>',
    ].join('\n');
    assert.deepEqual(parseChatImageTags(source).map(item => item.tags), ['yes', 'visible']);
});

test('identical tags remain distinct positions, in text traversal order', () => {
    const source = '[img: a] [img: b] [img: a]';
    const { document } = parseHTML(`<div>${source}</div>`);
    const { matched, unmatched } = findRenderedChatImageTags(document.querySelector('div'), parseChatImageTags(source));
    assert.deepEqual(matched.map(item => item.candidate.start), [0, 9, 18]);
    assert.equal(unmatched.length, 0);
});

test('display-only and ambiguous duplicate output is not assigned a raw position', () => {
    const { document } = parseHTML('<div>[img: a] [img: synthetic]<code>[img: c]</code></div>');
    const result = findRenderedChatImageTags(document.querySelector('div'), parseChatImageTags('[img: a] [img: a]'));
    assert.equal(result.matched.length, 0);
    assert.equal(result.unmatched.length, 2);
});

test('visible text can be matched without changing code or attributes', () => {
    const source = '<div title="[img: attribute]">[img: visible]<code>[img: code]</code></div>';
    const { document } = parseHTML(source);
    const root = document.querySelector('div');
    const result = findRenderedChatImageTags(root, parseChatImageTags(source));
    assert.equal(result.matched.length, 1);
    assert.equal(result.matched[0].candidate.tags, 'visible');
    assert.equal(root.getAttribute('title'), '[img: attribute]');
});

test('filterRules excludes tags inside <think>/<thinking>/<status> blocks', () => {
    const filterRules = [
        { start: '<think>', end: '</think>' },
        { start: '<thinking>', end: '</thinking>' },
        { start: '<status>', end: '</status>' },
        { start: '<mind>', end: '</mind>' },
    ];
    const source = [
        '<think>思考中[img: think-a][img: think-b]</think>',
        '正文[img: visible-a]',
        '<status>状态栏[img: status-a]</status>',
        '<thinking>隐藏推理[img: think-c]</thinking>',
        '第二段正文[img: visible-b]',
    ].join('\n');
    const tags = parseChatImageTags(source, filterRules);
    assert.deepEqual(tags.map(t => t.tags), ['visible-a', 'visible-b']);
});

test('collectFilterRuleRanges handles adjacent paired rules', () => {
    const source = '<think>a</think><status>b</status>[img: ok]';
    const ranges = collectFilterRuleRanges(source, [
        { start: '<think>', end: '</think>' },
        { start: '<status>', end: '</status>' },
    ]);
    assert.deepEqual(ranges, [[0, 34]]);
    assert.deepEqual(parseChatImageTags(source, [
        { start: '<think>', end: '</think>' },
        { start: '<status>', end: '</status>' },
    ]).map(t => t.tags), ['ok']);
});

test('collectFilterRuleRanges handles single-end rules (start-only)', () => {
    const source = '[img: a]<think>should-be-removed[img: b]';
    const ranges = collectFilterRuleRanges(source, [{ start: '<think>', end: '' }]);
    // start-only: everything from <think> onwards is excluded
    assert.deepEqual(ranges, [[source.indexOf('<think>'), source.length]]);
});

test('collectFilterRuleRanges handles single-end rules (end-only)', () => {
    const source = '[img: a]之前</think>[img: b]之后';
    const ranges = collectFilterRuleRanges(source, [{ start: '', end: '</think>' }]);
    // end-only: everything up to and including </think> is excluded
    const idx = source.indexOf('</think>');
    assert.deepEqual(ranges, [[0, idx + '</think>'.length]]);
    assert.deepEqual(parseChatImageTags(source, [{ start: '', end: '</think>' }]).map(t => t.tags), ['b']);
});

test('filterRules with identical case-insensitive tags match', () => {
    const source = '<Status>[img: hidden]</Status>正文[img: ok]';
    const tags = parseChatImageTags(source, [{ start: '<status>', end: '</status>' }]);
    assert.deepEqual(tags.map(t => t.tags), ['ok']);
});

test('filterRules empty or missing excludes nothing (backward compatible)', () => {
    const source = '<think>[img: a]</think>[img: b]';
    assert.equal(parseChatImageTags(source).length, 2);
    assert.equal(parseChatImageTags(source, []).length, 2);
    assert.equal(parseChatImageTags(source, null).length, 2);
});

test('filtered and body occurrences of identical tags keep the body raw position', () => {
    const source = '<private>[img: same]</private>正文[img: same]<status>[img: other]</status>';
    const rules = [{ start: '<private>', end: '</private>', keep: true }, ...DEFAULT_MESSAGE_FILTER_RULES];
    const { document } = parseHTML(`<div class="mes_text">${source}</div>`);
    const root = document.querySelector('.mes_text');
    const result = findRenderedChatImageTags(root, parseChatImageTags(source), new Map(), parseChatImageTags(source, rules));
    assert.deepEqual(result.matched.map(item => item.candidate.start), [source.indexOf('[img: same]', source.indexOf('正文'))]);
});

test('default paired and unmatched closing think rules do not consume earlier body tags', () => {
    const source = '[img: before]<think>[img: hidden]</think>[img: after]<status>[img: status]</status>';
    assert.deepEqual(parseChatImageTags(source, DEFAULT_MESSAGE_FILTER_RULES).map(tag => tag.tags), ['before', 'after']);
    const unmatched = '[img: hidden]</think>[img: body]';
    assert.deepEqual(parseChatImageTags(unmatched, DEFAULT_MESSAGE_FILTER_RULES).map(tag => tag.tags), ['body']);
});

test('all filter forms preserve raw offsets and keep blocks cannot trigger images', () => {
    const source = '[img: body]<keep>[img: hidden]</keep><cut>[img: hidden]';
    const tags = parseChatImageTags(source, [{ start: '<keep>', end: '</keep>', keep: true }, { start: '<cut>', end: '' }]);
    assert.equal(tags.length, 1);
    assert.equal(tags[0].tags, 'body');
    assert.equal(source.slice(tags[0].start, tags[0].end), tags[0].marker);
});

test('structured NovelAI markers keep offsets and per-character data, with explicit invalid fields', () => {
    const marker = '[nai-json]{"positive":"garden","negative":"rain","characters":[{"positive":"red coat","negative":"hat","center":{"x":0.2,"y":0.8}}]}[/nai-json]';
    const denied = '[nai-json]{"positive":"garden","apiKey":"fixture"}[/nai-json]';
    const source = '前文' + marker + ' `' + marker + '` [image: tree] ' + denied;
    const [structured, legacy, invalid] = parseChatImageTags(source);
    assert.equal(source.slice(structured.start, structured.end), marker);
    assert.deepEqual(structured.novelAI, {
        scene: 'garden', negativePrompt: 'rain', characterPrompts: [{ prompt: 'red coat', uc: 'hat', center: { x: 0.2, y: 0.8 } }],
    });
    assert.equal(legacy.tags, 'tree');
    assert.match(invalid.error, /apiKey/);
});

test('structured body prompts compile into the existing NovelAI request without flattening slots', async () => {
    const { compileNovelPromptForTask, buildNovelAIRequestBody } = await import('../../providers/novelai/compiler.js');
    const [marker] = parseChatImageTags('[nai-json]{"positive":"garden","negative":"rain","characters":[{"positive":"red coat","negative":"hat","center":{"x":0.2,"y":0.8}}]}[/nai-json]');
    const data = compileNovelPromptForTask({ ...marker.novelAI, novelBody: true }, { positivePrefix: 'watercolor', negativePrefix: 'blur' });
    const payload = buildNovelAIRequestBody({ ...data, params: { model: 'nai-diffusion-4-5-full' }, seed: 1 });
    assert.equal(payload.input, 'watercolor, garden');
    assert.equal(payload.parameters.negative_prompt, 'blur, rain');
    assert.equal(payload.parameters.v4_prompt.caption.char_captions[0].char_caption, 'red coat');
    assert.equal(payload.parameters.v4_negative_prompt.caption.char_captions[0].char_caption, 'hat');
});

test('body character archive links apply durable visuals and keep transient posing out', async () => {
    const { compileNovelPromptForTask } = await import('../../providers/novelai/compiler.js');
    const [marker] = parseChatImageTags('[nai-json]{"characters":[{"characterId":"char_001","positive":"running"}]}[/nai-json]');
    const profile = {
        core_visual: { eyes: 'amber eyes' },
        current_state: { current_outfit: 'green scarf', expression: 'frowning', pose: 'seated' },
    };
    const task = { ...marker.novelAI, novelBody: true };
    assert.deepEqual(compileNovelPromptForTask(task).characterPrompts, [{ prompt: 'running', uc: '' }]);
    assert.throws(() => compileNovelPromptForTask({
        ...task, characterPrompts: [{ characterId: 'missing', prompt: '' }],
    }), /缺少正面提示词/);
    const compiled = compileNovelPromptForTask(task, { registryProfiles: new Map([['char_001', profile]]) });
    assert.deepEqual(compiled.characterPrompts, [{ prompt: 'amber eyes, green scarf, running', uc: '' }]);
});

test('body editing accepts scoped image IDs and rejects credentials, URLs, and unsupported actions', () => {
    const [valid, badPath, badAction] = parseChatImageTags(
        '[nai-json]{"operation":"infill","imageId":"gallery-a","maskId":"gallery-b","positive":"garden","strength":0.5}[/nai-json] '
        + '[nai-json]{"operation":"upscale","imageId":"https://example.test/a"}[/nai-json] '
        + '[nai-json]{"operation":"other","imageId":"gallery-a"}[/nai-json]',
    );
    assert.deepEqual(valid.novelAI.bodyOperation, { operation: 'infill', imageId: 'gallery-a', maskId: 'gallery-b', strength: 0.5 });
    assert.match(badPath.error, /资源 ID/);
    assert.match(badAction.error, /operation/);
});

test('matches structured instructions split by SillyTavern quote highlighting', () => {
    const marker = '[nai-json]{"positive":"garden","negative":"rain"}[/nai-json]';
    const { document } = parseHTML('<p id="body">before [nai-json]{<q>"positive"</q>:<q>"garden"</q>,<q>"negative"</q>:<q>"rain"</q>}[/nai-json] after</p>');
    const root = document.querySelector('#body');
    const { matched } = findRenderedChatImageTags(root, parseChatImageTags(marker));
    assert.equal(matched.length, 1);
    assert.equal(matched[0].marker, marker);
    assert.equal(matched[0].offset, 7);
    assert.equal(matched[0].endNode.nodeValue.slice(0, matched[0].endOffset), '}[/nai-json]');
});

test('normalizes nullable fields and decimal strings in an indented standalone body directive', () => {
    const marker = '[nai-json]{"positive":"garden","negative":null,"params":{"seed":"42","steps":null},"characters":[{"center":{"x":"0.35","y":".5"},"profile":{"name":"A","aliases":[null," ","A Cat"],"outfit":null},"characterId":"cat"}]}[/nai-json]';
    const [item] = parseChatImageTags('    ' + marker);
    assert.deepEqual(item.novelAI.bodyParams, { seed: 42 });
    assert.deepEqual(item.novelAI.characterPrompts[0].center, { x: 0.35, y: 0.5 });
    assert.deepEqual(item.novelAI.characterPrompts[0].profile.aliases, ['A Cat']);
    assert.equal(item.novelAI.negativePrompt, '');
    assert.equal(parseChatImageTags('    example ' + marker).length, 0);
    for (const seed of [true, '', 'NaN', '4294967296']) {
        const [invalid] = parseChatImageTags('[nai-json]' + JSON.stringify({ positive: 'garden', params: { seed } }) + '[/nai-json]');
        assert.match(invalid.error, /seed/);
    }
    assert.match(parseChatImageTags('[nai-json]{"positive":"garden","apiKey":null}[/nai-json]')[0].error, /apiKey/);
});

test('preserves dialogue punctuation and removes only unweighted copies of profile tags', async () => {
    const { compileNovelPromptForTask } = await import('../../providers/novelai/compiler.js');
    const task = { novelBody: true, scene: 'comic， close-up\nText: 来吧，猫、狗！', characterPrompts: [
        { characterId: 'cat', prompt: 'gray fur, 1.2::gray fur::, running' },
    ] };
    const profile = { core_visual: { other_visual_traits: 'gray fur' }, current_state: {} };
    const compiled = compileNovelPromptForTask(task, { positivePrefix: 'watercolor', registryProfiles: new Map([['cat', profile]]) });
    assert.equal(compiled.scene, 'watercolor, comic, close-up\nText: 来吧，猫、狗！');
    assert.equal(compiled.characterPrompts[0].prompt, 'gray fur, 1.2::gray fur::, running');

});

test('uses a known species as a body slot and keeps inline text: in the visual prompt', async () => {
    const { compileNovelPromptForTask } = await import('../../providers/novelai/compiler.js');
    const task = { novelBody: true, scene: 'a sign with text: open, garden',
        characterPrompts: [{ characterId: 'cat', prompt: 'orange cat' }] };
    const profile = { identity: { species: 'orange cat' }, core_visual: {}, current_state: {} };
    const recipe = { positivePrefix: 'watercolor', registryProfiles: new Map([['cat', profile]]) };
    const compiled = compileNovelPromptForTask(task, recipe);
    assert.equal(compiled.scene, 'watercolor, a sign with text: open, garden');
    assert.equal(compiled.characterPrompts[0].prompt, 'orange cat');
    const speciesOnly = compileNovelPromptForTask({ ...task, scene: '', characterPrompts: [{ characterId: 'cat' }] }, recipe);
    assert.equal(speciesOnly.characterPrompts[0].prompt, 'orange cat');
});

test('multiline NAI survives CRLF, br, quotes and a preceding unfinished marker', () => {
    const marker = '[nai-json]\r\n{\r\n    "positive": "garden"\r\n}\r\n[/nai-json]';
    const source = '[nai-json]broken\n' + marker + '[图片：花园][img：sky]';
    const tags = parseChatImageTags(source);
    assert.deepEqual(tags.map(t => t.tags), ['garden', '花园', 'sky']);
    assert.equal(source.slice(tags[0].start, tags[0].end), marker);
    const { document } = parseHTML('<p>前[nai-json]<br>{<br><q>"positive"</q>:"garden"<br>}<br>[/nai-json]后</p>');
    const { matched } = findRenderedChatImageTags(document.querySelector('p'), tags);
    assert.equal(matched[0].candidate, tags[0]);
    assert.equal(matched[0].endNode.nodeValue.slice(matched[0].endOffset), '后');
});

test('do not consume a later image or activate fenced NAI examples', () => {
    assert.equal(parseChatImageTags('[nai-json]oops\n[img: sky]\n[/nai-json]')[0].tags, 'sky');
    assert.deepEqual(parseChatImageTags('~~~json\n[nai-json]\n{"positive":"sky"}\n[/nai-json]\n~~~'), []);
});

test('recognize drawing aliases without reinterpreting saved image slots', () => {
    for (const name of ['img', '图片', '插图', '绘图', '生图', '图像', 'draw', 'illustration', 'nai', 'novelai']) {
        for (const marker of ['[' + name + ':sky]', '【' + name + '：sky】', '[' + name + ']sky[/' + name + ']']) {
            const [item] = parseChatImageTags('前' + marker + '后');
            assert.equal(item?.tags, 'sky', marker);
            assert.equal(item.marker, marker);
        }
    }
    assert.deepEqual(parseChatImageTags('[image:slot-123][image:garden][img]a[/draw]'), []);
    assert.deepEqual(parseChatImageTags('[image:blue sky][image：花园]【image:sky】').map(t => t.tags), ['blue sky', '花园', 'sky']);
    assert.equal(parseChatImageTags('[绘图:坏掉 [img:sky]')[0].tags, 'sky');
});

test('NAI JSON spelling variants retain validation and DOM matching', () => {
    for (const name of ['nai_json', 'NAIJSON', 'novelai-json', 'nai-json']) {
        const marker = '[' + name + ']\n{"positive":"sky"}\n[/' + name + ']';
        const tags = parseChatImageTags(marker);
        assert.equal(tags[0]?.novelAI?.scene, 'sky', name);
        const { document } = parseHTML('<p>' + marker.replaceAll('\n', '<br>') + '</p>');
        assert.equal(findRenderedChatImageTags(document.querySelector('p'), tags).matched.length, 1);
        assert.match(parseChatImageTags(marker.replace('positive', 'apiKey'))[0].error, /apiKey/);
    }
});

test('project multiline tags through Showdown breaks and adjacent paragraphs', () => {
    for (const [source, html] of [
        ['[img: red,\r\nblue]', '<p>[img: red,<br>\nblue]</p>'],
        ['[绘图：\nred,\nblue\n]', '<p>[绘图：<br>red,<br>blue<br>]</p>'],
        ['[img]\n\nred\n\n[/img]', '<p>[img]</p>\n<p>red</p>\n<p>[/img]</p>'],
        ['[nai-json]\n\n{"positive":"sky"}\n\n[/nai-json]', '<p>[nai-json]</p>\n<p>{<q>"positive"</q>:<q>"sky"</q>}</p>\n<p>[/nai-json]</p>'],
    ]) {
        const raw = parseChatImageTags('前' + source + '后');
        const { document } = parseHTML('<div>' + html.replace('<p>', '<p>前').replace(/<\/p>$/, '后</p>') + '</div>');
        const { matched } = findRenderedChatImageTags(document.querySelector('div'), raw);
        assert.equal(matched.length, 1, source);
        const [hit] = matched;
        assert.equal(hit.node.nodeValue.slice(0, hit.offset), '前');
        assert.equal(hit.endNode.nodeValue.slice(hit.endOffset), '后');
        assert.equal(hit.candidate.marker, source);
    }
});

test('do not bridge unrelated content or assign a hidden duplicate across line breaks', () => {
    const raw = parseChatImageTags('[img: red,\nblue]');
    for (const gap of ['<pre>hidden</pre>', '<hr>', '<img>', '<div>hidden</div>', '<p>other</p>']) {
        const { document } = parseHTML('<div><p>[img: red,</p>' + gap + '<p>blue]</p></div>');
        assert.equal(findRenderedChatImageTags(document.querySelector('div'), raw).matched.length, 0);
    }
    const { document } = parseHTML('<div>[img: red,<br>blue]</div>');
    const root = document.querySelector('div');
    assert.equal(findRenderedChatImageTags(root, raw, new Map(), []).matched.length, 0);
    assert.equal(findRenderedChatImageTags(root, parseChatImageTags('[img: red,\nblue][img: red,\r\nblue]')).matched.length, 0);
});

test('Showdown collapses doubled newline escapes in quoted JSON without changing the original payload', () => {
    for (const separator of ['\\n', '\\r\\n']) {
        const text = 'artist.' + separator + 'Text: 明天画完～';
        const marker = '[nai-json]' + JSON.stringify({ positive: 'comic', characters: [
            { positive: 'painter' }, { positive: text },
        ] }) + '[/nai-json]';
        const shown = marker.replaceAll('\\\\', '\\').replace(/"[^"]*"/g, '<q>$&</q>');
        const { document } = parseHTML('<div><p>前' + shown + '后</p></div>');
        const root = document.querySelector('div');
        const raw = parseChatImageTags(marker);
        const { matched } = findRenderedChatImageTags(root, raw);
        assert.equal(matched.length, 1);
        assert.equal(matched[0].candidate.novelAI.characterPrompts[1].prompt, text);
        assert.equal(matched[0].candidate.marker, marker);
        assert.equal(matched[0].endNode.nodeValue.slice(matched[0].endOffset), '后');
        assert.equal(findRenderedChatImageTags(root, parseChatImageTags(marker + marker.replaceAll('\\\\', '\\'))).matched.length, 0);
        assert.equal(findRenderedChatImageTags(root, parseChatImageTags(marker.replace('painter', 'other'))).matched.length, 0);
    }
});

test('NAI tolerates common mobile and model formatting without rewriting prompts or offsets', () => {
    for (const [open, close] of [
        ['[ nai-json ]', '[ / nai-json ]'],
        ['【NAI-JSON】', '【/NAI-JSON】'],
        ['［nai_json］', '［／nai_json］'],
        ['[\u200Bnai-json]', '[/nai-json\u200B]'],
    ]) {
        const marker = open + '\uFEFF{\u200B"positive"： "sky, } \\"blue\\"\nText: 晴天", "negative":"fog",}' + close;
        const [hit] = parseChatImageTags('前' + marker + '后');
        assert.equal(hit?.novelAI?.scene, 'sky, } "blue"\nText: 晴天', open);
        assert.deepEqual([hit.start, hit.end, hit.marker], [1, 1 + marker.length, marker]);
        const { document } = parseHTML('<div>' + marker.replace('\n', '<br>\n') + '</div>');
        assert.equal(findRenderedChatImageTags(document.querySelector('div'), [hit]).matched.length, 1);
    }
});

test('format recovery does not enable unsupported fields, fragments, or mismatched protocols', () => {
    for (const body of ['{"positive":"sky", "apiKey":"x",}', '{"positive":"sky"', '{"positive": "sky" "negative":"fog"}']) {
        const [hit] = parseChatImageTags('[nai-json]' + body + '[/nai-json]');
        assert.ok(hit.error);
        assert.equal(hit.novelAI, undefined);
    }
    assert.equal(parseChatImageTags('[nai-json]{"positive":"sky"}[/novelai-json]').length, 0);
    assert.equal(parseChatImageTags('[nai-json]bad\n【nai-json】{"positive":"sky"}【/nai-json】')[0]?.tags, 'sky');
});
