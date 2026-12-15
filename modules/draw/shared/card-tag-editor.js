import { getCardPreview, storePreview, updatePreviewRecord, setSlotSelection } from './gallery-cache.js';
import { materializeDrawSavedPreview, syncDrawSavedFromPreview } from './draw-common.js';
import { captureImageCardTarget, readImageCardTarget } from './image-card-target.js';
import { createImageIdentifiers } from './prepared-image-placement.js';
import { DRAW_SLOT_COPY, DRAW_SLOT_ERRORS, PreviewStatus } from './image-record.js';
import { continuityAfterTagEdit } from './character-continuity.js';

const tagEditedAt = record => (Array.isArray(record?.continuityChars) ? record.continuityChars : [])
    .map((char, index) => (char?.tagEdited === true ? index : -1)).filter(index => index >= 0);

/** 保存 TAG 之后给用户看的提示：这次保存让某个角色被跳过（之前没被跳过）时，补一句记忆的说明。 */
export function tagSavedNotice(before, after) {
    const already = new Set(tagEditedAt(before));
    return tagEditedAt(after).some(index => !already.has(index))
        ? DRAW_SLOT_COPY.tagSavedCharactersEdited : DRAW_SLOT_COPY.tagSaved;
}

export function getCharacterTagEditGroups(characterPrompts = []) {
    return (characterPrompts || []).flatMap((character, index) => {
        const name = character.name || `角色 ${index + 1}`;
        return [
            { label: name, value: character.prompt || '', type: 'char', index },
            { label: `${name} 负向`, value: character.uc || '', type: 'uc', index },
        ];
    });
}

export async function readCardTagEditor(container) {
    const target = captureImageCardTarget(container);
    const panel = container.querySelector('.xb-nd-edit');
    const record = await readImageCardTarget(target);
    target.assertCurrent();
    if (panel !== container.querySelector('.xb-nd-edit')) throw new Error(DRAW_SLOT_COPY.editTargetChanged);
    panel.dataset.imgId = target.imgId;
    return record;
}

// The same editor persists successful images and attempts that have no image yet.
export async function persistCardTagEdits(container, compile) {
    const target = captureImageCardTarget(container);
    const { slotId, messageId, ctx, message, imgId } = target;
    const panel = container.querySelector('.xb-nd-edit');
    const input = panel?.querySelector('textarea[data-type="scene"]') || panel?.querySelector('textarea');
    const tags = input?.value.trim();
    if (!tags) throw new Error(DRAW_SLOT_COPY.emptyTags);
    const assertEditorTarget = (createdImgId) => {
        target.assertCurrent(createdImgId);
        if (panel !== container.querySelector('.xb-nd-edit')
            || panel.dataset.imgId !== undefined && panel.dataset.imgId !== imgId) {
            throw new Error(DRAW_SLOT_COPY.editTargetChanged);
        }
    };
    assertEditorTarget();
    let record = await getCardPreview(target);
    assertEditorTarget();
    if (!record && imgId) record = await materializeDrawSavedPreview(message, slotId, {
        messageId, chatId: String(ctx.chatId), expectedImgId: imgId,
    });
    assertEditorTarget();
    const recordBefore = record;
    // 角色负向（uc）编辑框：面板里有才覆盖，没有就保持记录原值。
    // 放在角色 prompt 之后读，索引与 data-index 一一对应。
    const characterPrompts = Array.isArray(record?.characterPrompts)
        ? record.characterPrompts.map((character, index) => {
            const promptField = panel.querySelector(`textarea[data-type="char"][data-index="${index}"]`);
            const ucField = panel.querySelector(`textarea[data-type="uc"][data-index="${index}"]`);
            const centerField = panel.querySelector(`input[data-type="center"][data-index="${index}"]`);
            let centerPatch = {};
            if (centerField) {
                const rawCenter = centerField.value.trim();
                if (rawCenter) {
                    const pair = rawCenter.split(/[,，\s]+/).map(Number);
                    if (pair.length === 2 && pair.every(n => Number.isFinite(n) && n >= 0 && n <= 1)) {
                        centerPatch = { center: { x: pair[0], y: pair[1] } };
                    }
                }
            }
            if (!promptField && !ucField && !centerField) return character;
            return {
                ...character,
                ...(promptField ? { prompt: promptField.value.trim() } : {}),
                ...(ucField ? { uc: ucField.value.trim() } : {}),
                ...centerPatch,
            };
        }) : [];
    const negativeField = panel.querySelector('textarea[data-type="negative"]');
    const editedNegative = negativeField ? negativeField.value.trim() : undefined;
    // 追加位（post_prompt）编辑框可选：面板里有就一起保存并交给 compile，没有就不动记录
    const postPromptField = panel.querySelector('textarea[data-type="post_prompt"]');
    const postPrompt = postPromptField ? postPromptField.value.trim() : undefined;
    const novelBody = record?.providerMetadata?.novelBody ?? record?.placement?.task?.novelAI;
    const compiled = compile(tags, characterPrompts, record, postPrompt);
    const changes = {
        tags,
        characterPrompts,
        ...(postPromptField ? { postPrompt } : {}),
        ...compiled,
        ...(editedNegative !== undefined ? { negativePrompt: editedNegative } : {}),
        continuityChars: continuityAfterTagEdit(record, characterPrompts),
        ...(novelBody && { providerMetadata: {
            ...record?.providerMetadata,
            novelBody: {
                ...novelBody,
                scene: tags,
                ...(editedNegative !== undefined ? { negativePrompt: editedNegative } : {}),
                ...(Array.isArray(novelBody.characterPrompts) && { characterPrompts: novelBody.characterPrompts.map((slot, index) => ({
                    ...slot,
                    ...(characterPrompts[index]?.prompt !== record?.characterPrompts?.[index]?.prompt && { prompt: characterPrompts[index]?.prompt }),
                    ...(characterPrompts[index]?.uc !== record?.characterPrompts?.[index]?.uc && { uc: characterPrompts[index]?.uc }),
                    ...(characterPrompts[index]?.center && { center: characterPrompts[index].center }),
                })) }),
            },
        } }),
    };
    let createdImgId;
    if (!record) {
        const newId = createImageIdentifiers().imgId;
        record = { imgId: newId, slotId, messageId, chatId: String(ctx.chatId), characterName: message.name || '', ...changes,
            savedUrl: null, status: PreviewStatus.FAILED,
            errorType: DRAW_SLOT_ERRORS.interrupted.label, errorMessage: DRAW_SLOT_ERRORS.interrupted.desc };
        await storePreview(record);
        createdImgId = newId;
        assertEditorTarget(createdImgId);
        await setSlotSelection(slotId, newId);
    } else {
        record = await updatePreviewRecord(record.imgId, changes);
    }
    assertEditorTarget(createdImgId);
    if (record.savedUrl) {
        await syncDrawSavedFromPreview(messageId, record);
    }
    // Do not project edits before persistence has actually succeeded.
    assertEditorTarget(createdImgId);
    container.dataset.imgId = record.imgId;
    container.dataset.tags = record.tags;
    container.dataset.positive = record.positive || '';
    panel.dataset.imgId = record.imgId;
    return { record, notice: tagSavedNotice(recordBefore, record) };
}
