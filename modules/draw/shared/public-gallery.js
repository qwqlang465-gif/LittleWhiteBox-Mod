import { drawNotify } from './draw-toast.js';
import { getContext } from '../../../../../../extensions.js';
import { createIdentifier } from '../../../shared/common/identifier.js';
import { observeBackgroundTask } from '../../../shared/common/async-errors.js';
import { blobToDataUrl, storePreview } from './gallery-cache.js';
import { autoSaveDeliveredImage, imageFilePrefix } from './image-autosave.js';
import { getImageFolderName } from './image-save.js';
import { DRAW_SLOT_COPY, PUBLIC_DRAW_SOURCE } from './image-record.js';

// The public call owns a gallery group, not a host message attachment. Capture
// ownership before queuing; neither late delivery nor navigation can change it.
export function capturePublicGallery(request, provider) {
    const generatedAt = Date.now();
    const filePrefix = imageFilePrefix(provider);
    const ctx = getContext();
    const owner = {
        chatId: String(ctx.chatId || (ctx.characterId ?? 'unknown')),
        characterName: getImageFolderName(),
    };
    const slotId = `public-${createIdentifier()}`;
    const writes = new Map();
    function saveSample(blob, index, metadata) {
        const existing = writes.get(index);
        if (existing) return existing;
        const imgId = `${slotId}-${index}`;
        const write = (async () => {
            try {
                await storePreview({
                    ...owner, slotId, imgId, source: PUBLIC_DRAW_SOURCE,
                    base64: await blobToDataUrl(blob), tags: metadata.promptData?.tags ?? request.prompt,
                    positive: metadata.promptData?.positive,
                    negativePrompt: metadata.promptData?.negativePrompt ?? request.negativePrompt,
                    characterPrompts: metadata.promptData?.characterPrompts ?? request.characterPrompts,
                    presetId: metadata.presetId ?? request.paramsPresetId,
                    vibeNames: metadata.vibeNames || '',
                    providerMetadata: metadata.providerMetadata,
                });
            } catch (error) {
                return { saved: false, error };
            }
            // Use the existing switch, but never make the card wait for a server upload.
            observeBackgroundTask(autoSaveDeliveredImage({ imgId, slotId, filePrefix, generatedAt }),
                { source: import.meta.url, operation: 'autoSaveDeliveredImage' });
            return { saved: true };
        })().then(outcome => {
            if (!outcome.saved) writes.delete(index);
            return outcome;
        });
        writes.set(index, write);
        return write;
    }

    return async (images, metadata = {}, sampleIndexes) => {
        const gallery = [], failures = [];
        for (const [index, blob] of images.entries()) {
            const outcome = await saveSample(blob, sampleIndexes?.[index] ?? index, metadata);
            gallery.push({ saved: outcome.saved });
            if (!outcome.saved) failures.push(outcome.error);
        }
        if (failures.length) {
            // Local collection and generation are independent outcomes.
            console.error({ source: import.meta.url, operation: 'savePublicGallery' }, new AggregateError(failures));
            drawNotify.error(DRAW_SLOT_COPY.publicGallerySaveFailed);
        }
        return gallery;
    };
}
