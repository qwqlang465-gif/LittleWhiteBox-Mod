import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDrawRunImages } from '../../../node-entry.js';
import { parseChatImageTags } from '../../../shared/chat-message-image-markup.js';
import { prepareImageInput } from '../../../shared/prepared-image-input.js';
import { getNovelModelCapability, NOVEL_MODEL_IDS } from '../novel-model-capabilities.js';
import { V5_QUALITY_PRESETS } from '../novel-v5-request.js';

const defaults = Object.freeze({
    model: NOVEL_MODEL_IDS.V5_FULL, width: 832, height: 1216, sampler: 'k_euler_ancestral',
    v5QualityPresetId: 'none', v5UcPresetId: 'none', qualityToggle: false, ucPreset: 2,
});

function page(body, params = defaults, options = {}) {
    const [tag] = parseChatImageTags('[nai-json]' + JSON.stringify(body) + '[/nai-json]');
    assert.equal(tag.error, undefined);
    const tasks = [{ ...tag.novelAI, novelBody: true, placement: tag }];
    const recipe = {
        timeout: 5000, requestDelay: { min: 0, max: 0 }, autoLearnEnabled: false, autoLearnMode: 'new_only',
        seeds: [72], params, bodyOverrides: ['width', 'height', 'seed'], resolveForBackend: false, ...options,
    };
    const direct = prepareImageInput('novelai', tasks, recipe).compiledBatch.items[0].request.payload;
    const server = compileDrawRunImages('novelai', tasks, { ...recipe, resolveForBackend: true });
    assert.deepEqual(server.items[0].request.payload, direct);
    return direct.parameters;
}

test('NAI body: independent dialogue, profile deduplication, ordered positive and negative captions', () => {
    const speech = '\nText: 你好，猫、狗！\n\n猫,猫,  blue eyes,  \n';
    const characters = Array.from({ length: 10 }, (_, i) => ({
        positive: 'slot ' + i + speech, negative: 'avoid ' + i,
    }));
    characters[1].characterId = 'blue';
    const profile = { core_visual: { eyes: 'blue eyes' }, current_state: {} };
    const p = page({ positive: 'comic\nText: narration\n\nnext', characters }, defaults, {
        registryProfiles: new Map([['blue', profile]]),
    });
    assert.equal(p.v4_prompt.caption.base_caption, 'comic\nText: narration\n\nnext');
    assert.equal(p.v4_prompt.use_order, true);
    assert.equal(p.v4_prompt.use_coords, false);
    assert.equal(p.v4_negative_prompt.legacy_uc, false);
    assert.deepEqual(p.v4_prompt.caption.char_captions.map(c => c.char_caption),
        characters.map((c, i) => (i === 1 ? 'blue eyes, ' : '') + c.positive));
    assert.deepEqual(p.v4_negative_prompt.caption.char_captions.map(c => c.char_caption), characters.map(c => c.negative));
});

test('V5 admits 22 slots in planning and requests, both empty-scene forms work, V4 stays at six', () => {
    const characters = Array.from({ length: 22 }, () => ({ positive: 'figure' }));
    assert.equal(page({ characters }).v4_prompt.caption.char_captions.length, 22);
    assert.equal(getNovelModelCapability(defaults.model).maxCharactersPerImage, 22);
    for (const body of [{ positive: 'sky' }, { positive: 'sky', characters: [] }]) {
        assert.deepEqual(page(body).v4_prompt.caption.char_captions, []);
    }
    assert.throws(() => page({ characters: characters.slice(0, 7) }, { ...defaults, model: 'nai-diffusion-4-5-full' }), /6/);
});

test('V5 spread uses only visual prompts, independently per slot and per page', () => {
    for (const term of ['見開きページ', '2ページ見開き', '見開き', 'DOUBLE-PAGE SPREAD', '2-page spread', 'wide spread']) {
        const p = page({ positive: term + '\nText: hello', params: { seed: 0 } });
        assert.deepEqual([p.width, p.height, p.seed], [1216, 832, 0]);
    }
    const char = page({ positive: 'comic\nText: hello', characters: [{ positive: 'wide spread\nText: yes' }] });
    assert.deepEqual([char.width, char.height], [1216, 832]);
    const normal = page({ positive: 'comic\r\n Text: 跨页 wide spread', negative: '見開き',
        characters: [{ positive: 'girl\nText: 2-page spread\n\n見開き' }] });
    assert.deepEqual([normal.width, normal.height], [832, 1216]);
});

test('explicit body dimensions, image operations, invalid sizes, landscape and square never swap', () => {
    const positive = '見開きページ';
    for (const params of [{ width: 832 }, { height: 1216 }, { width: 768, height: 1280 }]) {
        const p = page({ positive, params }, defaults, { overrideSize: '1216x832' });
        assert.deepEqual([p.width, p.height], [params.width ?? 832, params.height ?? 1216]);
    }
    for (const operation of ['img2img', 'infill', 'enhance', 'upscale', 'augment-image']) {
        const p = page({ positive, operation, imageId: 'image', ...(operation === 'infill' && { maskId: 'mask' }),
            ...(operation === 'augment-image' && { reqType: 'sketch' }) });
        assert.deepEqual([p.width, p.height], [832, 1216]);
    }
    for (const [width, height] of [[833, 1216], [832, 2112], [1216, 832], [1024, 1024]]) {
        const p = page({ positive }, { ...defaults, width, height });
        assert.deepEqual([p.width, p.height], [width, height]);
    }
});

test('fixed tags and automatic quality stay before Text, including blank lines and trailing spaces', () => {
    const text = '\n\nText: 一，二、三\n\n  四  \n';
    const p = page({ positive: 'comic' + text, negative: 'noise', characters: [{ positive: 'cat' + text }] },
        { ...defaults, v5QualityPresetId: 'light' },
        { positivePrefix: 'artist:one', positiveSuffix: 'artist:two', negativePrefix: 'fog' });
    assert.equal(p.v4_prompt.caption.base_caption, 'artist:one, comic, artist:two, ' + V5_QUALITY_PRESETS.light + text);
    assert.equal(p.v4_prompt.caption.char_captions[0].char_caption, 'cat' + text);
    assert.equal(p.negative_prompt, 'fog, noise');
    assert.equal(p.qualityPresetId, 'light');
    assert.equal(p.ucPresetId, 'none');
});

test('only V5 replaces DDIM; ancestral and legacy controls keep the protocol values', () => {
    for (const sampler of ['ddim', 'ddim_v3']) {
        assert.equal(page({ positive: 'comic' }, { ...defaults, sampler }).sampler, 'k_euler');
        const v4 = page({ positive: 'comic' }, { ...defaults, model: 'nai-diffusion-4-5-full', sampler });
        assert.deepEqual([v4.sampler, v4.qualityToggle, v4.ucPreset], [sampler, false, 2]);
    }
    const p = page({ positive: 'comic' });
    assert.equal(p.sampler, 'k_euler_ancestral');
    assert.deepEqual([p.deliberate_euler_ancestral_bug, p.prefer_brownian, p.legacy, p.legacy_v3_extend], [false, true, false, false]);
});
