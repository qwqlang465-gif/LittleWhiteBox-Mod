import { isBoundedDrawSize, isNovelFixedDrawSize } from '../../shared/draw-size.js';
import { createIdentifier as createVibeCacheKey } from '../../../../shared/common/identifier.js';
import { assembleCharacterPrompts, joinTags, removeDuplicateTags } from '../../shared/character-prompts.js';
import { getNovelModelCapability, isNovelV5Model, supportsNovelCharacterReference } from './novel-model-capabilities.js';
import { resolveNovelAIBackendImageApi, resolveNovelAIImageApi } from './novel-request-config.js';
import { buildNovelV5RequestBody, findNovelTextBlock, mapNovelVisualPrompt } from './novel-v5-request.js';
import { getVibeModelKey } from './vibe.js';
import referenceContract from './character-reference-contract.cjs';

const MAX_SEED = 0xFFFFFFFF;


// 仅保留结构合法的 Vibe 引用，并把强度钳制到 0～1
function normalizeVibeReferences(value) {
    if (!Array.isArray(value)) return [];
    return value
        .filter(item => item && typeof item.encoding === 'string' && item.encoding)
        .map(item => {
            const strength = Number(item.strength);
            return {
                encoding: item.encoding,
                name: String(item.name || '').trim(),
                strength: Number.isFinite(strength) ? Math.min(1, Math.max(0, strength)) : 0.6,
            };
        });
}

// Local provenance only: names never enter the paid image request payload.
export function getNovelVibeNames(model, references) {
    return getVibeModelKey(model)
        ? normalizeVibeReferences(references).map(item => item.name).filter(Boolean).join('、')
        : '';
}

function requireObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label}必须是对象`);
    }
    return value;
}

function normalizeSeed(value, index = 0) {
    const seed = Number(value);
    if (!Number.isInteger(seed) || seed < 0 || seed > MAX_SEED) {
        throw new TypeError(`NovelAI 第 ${index + 1} 项 seed 必须是 0～${MAX_SEED} 的整数`);
    }
    return seed;
}

function requireFiniteNumber(value, label, { allowZero = true } = {}) {
    const number = Number(value);
    if (!Number.isFinite(number) || (allowZero ? number < 0 : number <= 0)) {
        throw new TypeError(`${label}必须是${allowZero ? '非负' : '正'}数`);
    }
    return number;
}

function mergeNovelParams(defaultParams, params) {
    const merged = { ...requireObject(defaultParams, 'NovelAI defaultParams') };
    Object.entries(requireObject(params, 'NovelAI params')).forEach(([key, value]) => {
        if (value !== null && value !== undefined) merged[key] = value;
    });
    return merged;
}

// 无规划方向的手动输入沿用预设尺寸，不虚构方向。
const AUTO_ORIENTATION_SIZE = Object.freeze({ portrait: '832x1216', landscape: '1216x832' });

function applySizeOverride(params, overrideSize, orientation) {
    let size = String(overrideSize || '').trim();
    if (size.toLowerCase() === 'auto') {
        size = Object.hasOwn(AUTO_ORIENTATION_SIZE, orientation) ? AUTO_ORIENTATION_SIZE[orientation] : '';
    }
    if (!isNovelFixedDrawSize(size)) return { ...params };
    const [width, height] = size.toLowerCase().split('x').map(Number);
    return { ...params, width, height };
}

function legacyGridCenter(center) {
    const axis = value => Number.isFinite(value)
        ? (Math.min(4, Math.max(0, Math.floor(value * 5))) * 2 + 1) / 10
        : 0.5;
    return { x: axis(center?.x), y: axis(center?.y) };
}

export function buildNovelAIRequestBody({
    scene,
    characterPrompts = [],
    negativePrompt,
    params = {},
    defaultParams = {},
    seed,
    vibeReferences = [],
} = {}) {
    characterPrompts = characterPrompts.filter(slot => slot?.enabled !== false);
    const vibes = normalizeVibeReferences(vibeReferences);
    const effective = mergeNovelParams(defaultParams, params);
    const width = effective.width;
    const height = effective.height;
    const modelName = String(effective.model || '').trim();
    const normalizedSeed = normalizeSeed(seed);
    if (isNovelV5Model(modelName)) {
        return buildNovelV5RequestBody({
            scene,
            characterPrompts,
            negativePrompt,
            params: { ...effective, model: modelName },
            seed: normalizedSeed,
        });
    }
    const isV3 = modelName.includes('nai-diffusion-3') || modelName.includes('furry-3');
    const isV45 = modelName.includes('nai-diffusion-4-5');
    if (isV3) {
        const allCharPrompts = characterPrompts.map(prompt => prompt.prompt).filter(Boolean).join(', ');
        const fullPrompt = joinTags(scene, allCharPrompts);
        const allNegative = [negativePrompt, ...characterPrompts.map(prompt => prompt.uc)].filter(Boolean).join(', ');
        return {
            action: 'generate',
            input: String(fullPrompt || ''),
            model: modelName,
            parameters: {
                width,
                height,
                scale: effective.scale,
                seed: normalizedSeed,
                sampler: effective.sampler,
                noise_schedule: effective.scheduler,
                steps: effective.steps,
                n_samples: 1,
                negative_prompt: String(allNegative || ''),
                ucPreset: effective.ucPreset,
                sm: effective.sm,
                sm_dyn: effective.sm === true && effective.sm_dyn === true,
                dynamic_thresholding: effective.decrisper,
            },
        };
    }

    const maxCharacters = getNovelModelCapability(modelName).maxCharactersPerImage;
    if (maxCharacters > 0) {
        if (characterPrompts.length > maxCharacters) {
            throw new RangeError(`NovelAI V4 / V4.5 每张图最多支持 ${maxCharacters} 个角色提示词`);
        }
        characterPrompts = characterPrompts.map(slot => ({ ...slot, center: legacyGridCenter(slot.center) }));
    }
    const useCoords = characterPrompts.some(prompt => (
        prompt.center && (prompt.center.x !== 0.5 || prompt.center.y !== 0.5)
    ));
    const skipCfgAboveSigma = isV45 && effective.variety_boost
        ? Math.pow((width * height) / 1011712, 0.5) * 58
        : null;
    const charCaptions = characterPrompts.map(prompt => ({
        char_caption: prompt.prompt || '',
        centers: [prompt.center || { x: 0.5, y: 0.5 }],
    }));
    const negativeCharCaptions = characterPrompts.map(prompt => ({
        char_caption: prompt.uc || '',
        centers: [prompt.center || { x: 0.5, y: 0.5 }],
    }));
    // Vibe 氛围转移（仅 v4 / v4.5；编码与模型绑定，由上层按当前模型预先备好）。
    // 没有参考图时不输出这两个字段，避免给 API 发空数组。
    const vibePayload = vibes.length > 0
        ? {
            reference_image_multiple_cached: vibes.map(vibe => ({
                cache_secret_key: createVibeCacheKey(),
                data: vibe.encoding,
            })),
            reference_strength_multiple: vibes.map(vibe => vibe.strength),
        }
        : {};
    return {
        action: 'generate',
        input: String(scene || ''),
        model: modelName,
        parameters: {
            params_version: 3,
            width,
            height,
            scale: effective.scale,
            seed: normalizedSeed,
            sampler: effective.sampler,
            noise_schedule: effective.scheduler,
            steps: effective.steps,
            n_samples: 1,
            ucPreset: effective.ucPreset,
            qualityToggle: effective.qualityToggle,
            autoSmea: effective.autoSmea,
            cfg_rescale: effective.cfg_rescale,
            dynamic_thresholding: false,
            controlnet_strength: 1,
            legacy: false,
            legacy_v3_extend: false,
            use_coords: useCoords,
            legacy_uc: false,
            normalize_reference_strength_multiple: true,
            ...vibePayload,
            deliberate_euler_ancestral_bug: false,
            prefer_brownian: true,
            image_format: 'png',
            skip_cfg_above_sigma: skipCfgAboveSigma,
            characterPrompts: characterPrompts.map(prompt => ({
                prompt: prompt.prompt || '',
                uc: prompt.uc || '',
                center: prompt.center || { x: 0.5, y: 0.5 },
                enabled: true,
            })),
            v4_prompt: {
                caption: { base_caption: String(scene || ''), char_captions: charCaptions },
                use_coords: useCoords,
                use_order: true,
            },
            v4_negative_prompt: {
                caption: { base_caption: String(negativePrompt || ''), char_captions: negativeCharCaptions },
                legacy_uc: false,
            },
            negative_prompt: String(negativePrompt || ''),
        },
    };
}

function mergeNovelRegistryCharacter(slot, profiles) {
    const { characterId, ...prompt } = slot;
    delete prompt.profile;
    if (characterId === undefined) return prompt;
    const profile = profiles?.get(characterId);
    if (!profile) console.warn(`找不到当前聊天的人物档案：${characterId}`);
    if (!profile) return prompt;
    const fixed = Object.values(profile.core_visual);
    const state = profile.current_state;
    const inherited = [state.current_outfit, state.current_hairstyle, state.injuries, state.age_stage, state.transformation];
    const species = profile.identity?.species?.trim();
    const visuals = joinTags(...fixed, ...inherited);
    const archived = joinTags(species?.toLowerCase() === 'unknown' ? '' : removeDuplicateTags(species, visuals), visuals);
    return { ...prompt, prompt: mapNovelVisualPrompt(prompt.prompt, visual =>
        joinTags(archived, removeDuplicateTags(visual, archived))) };
}

export function joinNovelScene(prefix, scene, suffix) {
    return mapNovelVisualPrompt(scene, visual => joinTags(prefix, visual, suffix));
}

function hasSpread(value) {
    const source = String(value ?? '');
    const index = findNovelTextBlock(source);
    return /見開きページ|2ページ見開き|見開き|double-page spread|2-page spread|wide spread/i
        .test(index < 0 ? source : source.slice(0, index));
}

export function compileNovelPromptForTask(task, recipe = {}) {
    const characterPrompts = Array.isArray(task?.characterPrompts)
        ? task.characterPrompts.filter(Boolean).map(slot => task.novelBody
            ? mergeNovelRegistryCharacter(slot, recipe.registryProfiles) : slot)
        : assembleCharacterPrompts(task?.chars || [], recipe.knownCharacters || [], { acceptGrid: false, resolvedForms: task?.resolvedForms })
            .map(({ prompt, uc, center }) => ({ prompt, uc, center }));
    if (task?.novelBody && !task.bodyOperation && !task.scene?.trim()
        && !characterPrompts.some(slot => slot.prompt?.trim())) {
        throw new Error('找不到可用的人物档案正面词，正文绘图指令缺少正面提示词');
    }
    return {
        scene: joinNovelScene(recipe.positivePrefix, task?.scene, recipe.positiveSuffix),
        negativePrompt: task?.novelBody ? joinTags(recipe.negativePrefix, task.negativePrompt)
            : String(task?.negativePrompt ?? recipe.negativePrefix ?? ''),
        characterPrompts,
    };
}

export function compileNovelImageRequest(request, generationRecipe, seed) {
    const recipe = requireObject(generationRecipe, 'NovelAI generationRecipe');
    const params = applySizeOverride(mergeNovelParams(
        recipe.defaultParams || {},
        request?.params || recipe.params || {},
    ), recipe.overrideSize, request?.orientation);
    const capability = getNovelModelCapability(params.model);
    const transport = capability.transport === 'msgpack-stream' ? 'msgpack-stream' : 'legacy-image';
    const apiUrl = recipe.resolveForBackend === false
        ? resolveNovelAIImageApi(recipe.apiBaseUrl, capability.transport)
        : resolveNovelAIBackendImageApi(recipe.apiBaseUrl, capability.transport, recipe.baseHref);
    const payload = buildNovelAIRequestBody({
        scene: request?.scene,
        characterPrompts: request?.characterPrompts || [],
        negativePrompt: request?.negativePrompt,
        params,
        seed,
        vibeReferences: request?.vibeReferences ?? recipe.vibeReferences ?? [],
    });
    const { width, height } = payload.parameters;
    if (capability.family === 'v5' && !request?.lockSize && width < height
        && width % 64 === 0 && height % 64 === 0 && isBoundedDrawSize(`${height}x${width}`)
        && (hasSpread(request?.scene) || payload.parameters.characterPrompts.some(slot => hasSpread(slot.prompt)))) {
        payload.parameters.width = height;
        payload.parameters.height = width;
        console.info(`[NovelAI V5] 跨页 ${height}×${width}`);
    }
    return {
        apiUrl,
        legacyBaseUrl: String(recipe.apiBaseUrl || ''),
        payload,
        isV5: capability.transport === 'msgpack-stream',
        transport,
    };
}

function withLibraryIdentity(task) {
    if (!task.resolvedForms) return structuredClone(task.chars || []);
    return (task.chars || []).map((character, index) => {
        const libraryCharacterId = task.resolvedForms[index]?.libraryCharacterId;
        return { ...structuredClone(character), ...(libraryCharacterId ? { libraryCharacterId } : {}) };
    });
}

function referenceOptions(recipe) {
    const model = recipe.params?.model ?? recipe.defaultParams?.model;
    const vibes = getVibeModelKey(model) ? normalizeVibeReferences(recipe.vibeReferences) : [];
    return { vibes, enabled: supportsNovelCharacterReference(model) && (!vibes.length || recipe.preferCharacterReference === true) };
}

export function getPotentialNovelReferenceFiles(cast, recipe) {
    if (!referenceOptions(recipe).enabled) return [];
    const ids = new Set(cast.map(character => character?.libraryCharacterId));
    return [...new Set((recipe.knownCharacters || [])
        .filter(character => ids.has(character.id) && referenceContract.isCharacterReferenceFile(character.novelReferenceFile))
        .map(character => character.novelReferenceFile))];
}

function selectImageReferences(continuityChars, knownById, recipe) {
    const { vibes, enabled } = referenceOptions(recipe);
    if (!enabled) {
        return { vibeReferences: vibes };
    }
    const candidates = new Set();
    for (const character of continuityChars) {
        const id = character.libraryCharacterId;
        if (referenceContract.isCharacterReferenceFile(knownById.get(id)?.novelReferenceFile)) candidates.add(id);
        if (candidates.size > 1) return { vibeReferences: vibes };
    }
    const [id] = candidates;
    return id === undefined ? { vibeReferences: vibes } : {
        vibeReferences: [], characterReferenceFile: knownById.get(id).novelReferenceFile,
    };
}

export function getSelectedNovelReferenceFiles(tasks, recipe) {
    const knownById = new Map((recipe.knownCharacters || []).map(character => [character.id, character]));
    return [...new Set(tasks.map(task => selectImageReferences(withLibraryIdentity(task), knownById, recipe).characterReferenceFile).filter(Boolean))];
}

function applyBodyOverrides(task, recipe) {
    const overrides = task.bodyParams || {};
    for (const key of Object.keys(overrides)) {
        if (!recipe.bodyOverrides?.includes(key)) throw new Error(`正文参数已锁定：${key}`);
    }
    const params = { ...recipe.params, ...overrides };
    const medium = params.model === 'nai-diffusion-5-full-medium';
    const legacyV3 = ['nai-diffusion-3', 'nai-diffusion-furry-3'].includes(params.model);
    if ((medium && (overrides.steps !== undefined || overrides.cfg_rescale !== undefined))
        || (legacyV3 && overrides.cfg_rescale !== undefined)) {
        throw new Error('正文参数与当前模型不兼容');
    }
    if ((overrides.width !== undefined || overrides.height !== undefined)
        && !isNovelFixedDrawSize(`${params.width}x${params.height}`)) throw new Error('正文尺寸不在支持的预设内');
    return params;
}

export function compile(scenePlan, generationRecipe) {
    const recipe = requireObject(generationRecipe, 'NovelAI generationRecipe');
    const tasks = Array.isArray(scenePlan) ? scenePlan : scenePlan?.tasks;
    if (!Array.isArray(tasks) || tasks.length === 0) throw new TypeError('NovelAI scenePlan 必须包含图片任务');
    if (!Array.isArray(recipe.seeds) || recipe.seeds.length < tasks.length) {
        throw new TypeError('NovelAI generationRecipe.seeds 不足以覆盖全部图片任务');
    }
    const timeout = requireFiniteNumber(recipe.timeout, 'NovelAI generationRecipe.timeout', { allowZero: false });
    const minDelay = requireFiniteNumber(recipe.requestDelay?.min, 'NovelAI generationRecipe.requestDelay.min');
    const maxDelay = requireFiniteNumber(recipe.requestDelay?.max, 'NovelAI generationRecipe.requestDelay.max');
    if (maxDelay < minDelay) {
        throw new TypeError('NovelAI generationRecipe.requestDelay.max 不得小于 min');
    }
    if (typeof recipe.autoLearnEnabled !== 'boolean') {
        throw new TypeError('NovelAI generationRecipe.autoLearnEnabled 必须是布尔值');
    }
    if (!['new_only', 'auto_update'].includes(recipe.autoLearnMode)) {
        throw new TypeError('NovelAI generationRecipe.autoLearnMode 无效');
    }
    const knownById = new Map((recipe.knownCharacters || []).map(character => [character.id, character]));
    const prepared = tasks.map((task, index) => {
        const promptData = compileNovelPromptForTask(task, recipe);
        const continuityChars = withLibraryIdentity(task);
        const { vibeReferences, characterReferenceFile } = task.bodyReferences?.length
            ? { vibeReferences: [] }
            : selectImageReferences(continuityChars, knownById,
                task.bodyVibe === 'off' ? { ...recipe, vibeReferences: [] } : recipe);
        const rawParams = applyBodyOverrides(task, recipe);
        // MangaTai 1.3.1 V5 comic safety guard: prevent built-in V5 "no text" quality
        // suffix and "screentone/halftone/multiple views/blank page" UC presets from
        // sabotaging comic panels and speech bubbles unless explicitly opted out.
        const params = task?.comicMode === true && rawParams.comicSafeGuard !== false
            ? {
                ...rawParams,
                v5QualityPresetId: 'none',
                v5UcPresetId: 'none',
                qualityToggle: false,
                ucPreset: 3,
            }
            : rawParams;
        const explicitSize = task.bodyParams?.width !== undefined || task.bodyParams?.height !== undefined;
        const sizing = explicitSize ? { ...recipe, overrideSize: 'default' } : recipe;
        const image = compileNovelImageRequest({
            ...promptData, orientation: task.orientation, params, vibeReferences,
            lockSize: explicitSize || Boolean(task.bodyOperation),
        }, sizing, normalizeSeed(task.bodyParams?.seed ?? recipe.seeds[index], index));
        const artifact = {
            task,
            promptData,
            params,
            tags: task?.scene || '',
            vibeNames: vibeReferences.map(item => item.name).filter(Boolean).join('、'),
            continuityChars,
            providerMetadata: {
                presetId: String(recipe.presetId || ''),
                autoLearnCharacters: recipe.autoLearnEnabled && Array.isArray(task?.chars)
                    ? task.chars
                    : [],
                autoLearnMode: recipe.autoLearnMode,
            },
        };
        return { artifact, item: { request: {
            transport: image.transport, url: image.apiUrl, payload: image.payload,
            ...(characterReferenceFile ? { characterReferenceFile } : {}),
        }, timeout } };
    });
    return {
        provider: 'novelai',
        context: { key: String(recipe.apiKey || ''), insecure: recipe.insecureTLS === true },
        delay: { min: minDelay, max: maxDelay },
        items: prepared.map(entry => entry.item),
        artifacts: prepared.map(entry => entry.artifact),
    };
}
