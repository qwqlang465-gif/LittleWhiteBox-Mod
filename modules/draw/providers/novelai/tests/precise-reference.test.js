import test from 'node:test';
import assert from 'node:assert/strict';
import contract from '../character-reference-contract.cjs';

const {
    PRECISE_REFERENCE_TYPES,
    withCharacterReference,
    withPreciseReferences,
    splitMultipartCharacterReference,
} = contract;

test('PRECISE_REFERENCE_TYPES includes character, style, character&style, and outfit', () => {
    assert.deepEqual(PRECISE_REFERENCE_TYPES, ['character', 'style', 'character&style', 'outfit']);
});

test('withPreciseReferences builds parallel arrays for multi-reference V5 payloads and splits multipart parts', () => {
    const base = { model: 'nai-diffusion-5-full', parameters: {} };
    const updated = withPreciseReferences(base, [
        { data: 'AAA=', cacheKey: 'k1', type: 'character', strength: 0.85, fidelity: 0.25, informationExtracted: 0.9 },
        { data: 'BBB=', cacheKey: 'k2', type: 'outfit', strength: 0.7, fidelity: 0.4, informationExtracted: 1 },
    ]);

    assert.equal(updated.parameters.director_reference_descriptions.length, 2);
    assert.equal(updated.parameters.director_reference_descriptions[0].caption.base_caption, 'character');
    assert.equal(updated.parameters.director_reference_descriptions[1].caption.base_caption, 'outfit');
    assert.deepEqual(updated.parameters.director_reference_strength_values, [0.85, 0.7]);
    assert.deepEqual(updated.parameters.director_reference_secondary_strength_values, [0.25, 0.4]);
    assert.deepEqual(updated.parameters.director_reference_information_extracted, [0.9, 1]);

    const { payload, parts } = splitMultipartCharacterReference(updated);
    assert.equal(parts.length, 2);
    assert.equal(parts[0].name, 'director_ref_0');
    assert.equal(parts[1].name, 'director_ref_1');
    assert.equal(payload.parameters.director_reference_images_cached[1].data, 'director_ref_1');
});

test('withPreciseReferences enforces V5 requirement for outfit and V4.5/V5 requirement overall', () => {
    assert.throws(
        () => withPreciseReferences({ model: 'nai-diffusion-4-5-full', parameters: {} }, [{ data: 'AAA=', type: 'outfit' }]),
        /Outfit.*V5/,
    );
    assert.throws(
        () => withPreciseReferences({ model: 'nai-diffusion-3', parameters: {} }, [{ data: 'AAA=', type: 'character' }]),
        /不支持 Precise Reference/,
    );
});

test('withCharacterReference remains backward compatible and rejects Vibe conflict', () => {
    const single = withCharacterReference({ model: 'nai-diffusion-4-5-full', parameters: {} }, 'AAA=', 'k1');
    assert.equal(single.parameters.director_reference_descriptions[0].caption.base_caption, 'character');
    assert.throws(
        () => withCharacterReference({ model: 'nai-diffusion-4-5-full', parameters: { reference_image_multiple_cached: [{}] } }, 'AAA=', 'k1'),
        /mutually exclusive/,
    );
});

test('an omitted model is compatible with a legacy character reference but cannot authorize Outfit', () => {
    const payload = { parameters: {} };
    const result = withCharacterReference(payload, 'AAA=', 'k1');
    assert.equal(result.parameters.director_reference_descriptions[0].caption.base_caption, 'character');
    assert.throws(() => withPreciseReferences(payload, [{ data: 'AAA=', type: 'outfit' }]), /Outfit.*V5/);
});
