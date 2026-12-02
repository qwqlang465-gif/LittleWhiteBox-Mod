import assert from 'node:assert/strict';
import test from 'node:test';
import { buildNovelAIRequestBody } from '../compiler.js';

test('V4.5 maps the same ordered grid positions to positive and negative captions', () => {
    const characterPrompts = [
        { prompt: 'red hat', uc: 'red boots', center: { x: 0.26, y: 0.83 } },
        { prompt: 'blue hat', uc: 'blue boots', center: { x: 0.63, y: 0 } },
    ];
    const request = { scene: 'garden', negativePrompt: 'rain', params: { model: 'nai-diffusion-4-5-full' }, seed: 1 };
    const { parameters } = buildNovelAIRequestBody({ ...request, characterPrompts });
    const positive = parameters.v4_prompt.caption;
    const negative = parameters.v4_negative_prompt.caption;
    assert.equal(positive.base_caption, 'garden');
    assert.equal(negative.base_caption, 'rain');
    assert.deepEqual(positive.char_captions.map(slot => slot.char_caption), ['red hat', 'blue hat']);
    assert.deepEqual(negative.char_captions.map(slot => slot.char_caption), ['red boots', 'blue boots']);
    assert.deepEqual(positive.char_captions.map(slot => slot.centers), [[{ x: 0.3, y: 0.9 }], [{ x: 0.7, y: 0.1 }]]);
    assert.deepEqual(negative.char_captions.map(slot => slot.centers), positive.char_captions.map(slot => slot.centers));
    assert.throws(() => buildNovelAIRequestBody({ ...request, characterPrompts: Array(7).fill(characterPrompts[0]) }), /6/);
});

test('V3 only enables SMEA DYN with SMEA and builds a scene-only prompt cleanly', () => {
    const request = { scene: 'garden', params: { model: 'nai-diffusion-3', sm: false, sm_dyn: true }, seed: 1 };
    assert.equal(buildNovelAIRequestBody(request).input, 'garden');
    assert.equal(buildNovelAIRequestBody(request).parameters.sm_dyn, false);
    assert.equal(buildNovelAIRequestBody({ ...request, params: { ...request.params, sm: true } }).parameters.sm_dyn, true);
});
