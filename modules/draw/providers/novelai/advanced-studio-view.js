function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取图片文件失败'));
        reader.readAsDataURL(file);
    });
}

function loadImageDimensions(dataUrl) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve({ img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height });
        img.onerror = () => reject(new Error('无法解码所选图片'));
        img.src = dataUrl;
    });
}

/**
 * Memory-bounded stroke history manager for Inpainting masks.
 * Stores vector stroke points instead of full-frame RGBA ImageData snapshots
 * so 4K+ images stay within a strict memory budget.
 */
export function createInpaintStrokeHistory({ maxMemoryBytes = 2 * 1024 * 1024 } = {}) {
    let strokes = [];
    let redoStack = [];

    const estimateStrokeBytes = (stroke) => 64 + (stroke?.points?.length || 0) * 16;
    const totalBytes = (list) => list.reduce((sum, s) => sum + estimateStrokeBytes(s), 0);

    return {
        push(stroke) {
            if (!stroke || !Array.isArray(stroke.points) || stroke.points.length === 0) return;
            strokes.push({
                tool: stroke.tool === 'eraser' ? 'eraser' : 'brush',
                size: Number(stroke.size) || 24,
                points: stroke.points.map((p) => ({ x: p.x, y: p.y })),
            });
            redoStack = [];
            while (strokes.length > 1 && totalBytes(strokes) > maxMemoryBytes) {
                strokes.shift();
            }
        },
        undo() {
            if (!strokes.length) return false;
            redoStack.push(strokes.pop());
            return true;
        },
        redo() {
            if (!redoStack.length) return false;
            strokes.push(redoStack.pop());
            return true;
        },
        clear() {
            strokes = [];
            redoStack = [];
        },
        getStrokes() {
            return strokes;
        },
        canUndo() {
            return strokes.length > 0;
        },
        canRedo() {
            return redoStack.length > 0;
        },
        memoryBytes() {
            return totalBytes(strokes) + totalBytes(redoStack);
        },
    };
}

/**
 * Extracts binary black/white mask pixels from RGBA canvas data and counts active mask pixels.
 */
export function buildBinaryMaskFromRgba(rgbaData) {
    const out = new Uint8ClampedArray(rgbaData.length);
    let paintedPixels = 0;
    for (let i = 0; i < rgbaData.length; i += 4) {
        if (rgbaData[i + 3] > 20) {
            out[i] = 255;
            out[i + 1] = 255;
            out[i + 2] = 255;
            out[i + 3] = 255;
            paintedPixels++;
        } else {
            out[i] = 0;
            out[i + 1] = 0;
            out[i + 2] = 0;
            out[i + 3] = 255;
        }
    }
    return { pixels: out, paintedPixels, hasMask: paintedPixels > 0 };
}

export function createAdvancedStudioView(doc, postToParent, { readFile = readFileAsDataUrl, loadImage = loadImageDimensions } = {}) {
    const $ = (id) => doc.getElementById(id);
    if (!$('view-advanced')) return null;

    const strokeHistory = createInpaintStrokeHistory();
    const studioState = {
        preciseRefs: [],
        i2iDataUrl: '',
        euDataUrl: '',
        dtDataUrl: '',
        dtWidth: 0,
        dtHeight: 0,
        inpaintDataUrl: '',
        inpaintWidth: 0,
        inpaintHeight: 0,
        inpaintTool: 'brush',
        inpaintBrushSize: 24,
        inpaintHasMask: false,
    };

    const statusEl = $('nd_adv_status');
    const resultWrap = $('nd_adv_result_wrap');
    const resultImg = $('nd_adv_result_img');
    const savedInfo = $('nd_adv_saved_info');
    const inspectorSummary = $('nd_adv_inspector_summary');
    const inspectorJson = $('nd_adv_inspector_json');

    function setStatus(text, isError = false) {
        if (!statusEl) return;
        statusEl.textContent = text;
        statusEl.style.color = isError ? 'var(--danger, #f87171)' : 'var(--text-muted, #93c5fd)';
    }

    function commonPromptArgs() {
        return {
            scene: $('nd_adv_prompt')?.value?.trim() || '',
            negativePrompt: $('nd_adv_neg')?.value?.trim() || undefined,
        };
    }

    // 1. Precise Reference / Outfit
    function renderRefList() {
        const list = $('nd_adv_ref_list');
        if (!list) return;
        list.replaceChildren();
        studioState.preciseRefs.forEach((item, index) => {
            const row = doc.createElement('div');
            row.className = 'nd-adv-ref-item';

            const thumb = doc.createElement('img');
            thumb.src = item.dataUrl;
            thumb.alt = `参考图 ${index + 1}`;

            const fields = doc.createElement('div');
            fields.className = 'nd-adv-ref-fields';

            const typeSelect = doc.createElement('select');
            typeSelect.className = 'input';
            for (const [val, label] of [
                ['character', 'Character (人物)'],
                ['style', 'Style (画风)'],
                ['character&style', 'Character & Style'],
                ['outfit', 'Outfit (服装 · 仅V5)'],
            ]) {
                const opt = doc.createElement('option');
                opt.value = val;
                opt.textContent = label;
                if (item.type === val) opt.selected = true;
                typeSelect.appendChild(opt);
            }
            typeSelect.addEventListener('change', () => { item.type = typeSelect.value; });

            const strengthLabel = doc.createElement('label');
            strengthLabel.textContent = `Strength (${item.strength.toFixed(2)})`;
            const strengthInput = doc.createElement('input');
            strengthInput.type = 'range';
            strengthInput.min = '0';
            strengthInput.max = '1';
            strengthInput.step = '0.01';
            strengthInput.value = String(item.strength);
            strengthInput.addEventListener('input', () => {
                item.strength = Number(strengthInput.value);
                strengthLabel.textContent = `Strength (${item.strength.toFixed(2)})`;
            });

            const fidelityLabel = doc.createElement('label');
            fidelityLabel.textContent = `Fidelity (${item.fidelity.toFixed(2)})`;
            const fidelityInput = doc.createElement('input');
            fidelityInput.type = 'range';
            fidelityInput.min = '0';
            fidelityInput.max = '1';
            fidelityInput.step = '0.01';
            fidelityInput.value = String(item.fidelity);
            fidelityInput.addEventListener('input', () => {
                item.fidelity = Number(fidelityInput.value);
                fidelityLabel.textContent = `Fidelity (${item.fidelity.toFixed(2)})`;
            });

            const actions = doc.createElement('div');
            actions.className = 'btn-group';
            const upBtn = doc.createElement('button');
            upBtn.type = 'button';
            upBtn.className = 'btn';
            upBtn.textContent = '上移';
            upBtn.disabled = index === 0;
            upBtn.addEventListener('click', () => {
                const [moved] = studioState.preciseRefs.splice(index, 1);
                studioState.preciseRefs.splice(index - 1, 0, moved);
                renderRefList();
            });

            const downBtn = doc.createElement('button');
            downBtn.type = 'button';
            downBtn.className = 'btn';
            downBtn.textContent = '下移';
            downBtn.disabled = index === studioState.preciseRefs.length - 1;
            downBtn.addEventListener('click', () => {
                const [moved] = studioState.preciseRefs.splice(index, 1);
                studioState.preciseRefs.splice(index + 1, 0, moved);
                renderRefList();
            });

            const delBtn = doc.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'btn';
            delBtn.textContent = '删除';
            delBtn.addEventListener('click', () => {
                studioState.preciseRefs.splice(index, 1);
                renderRefList();
            });

            actions.append(upBtn, downBtn, delBtn);
            fields.append(typeSelect, strengthLabel, strengthInput, fidelityLabel, fidelityInput, actions);
            row.append(thumb, fields);
            list.appendChild(row);
        });
    }

    $('nd_adv_ref_files')?.addEventListener('change', async (e) => {
        const input = e.currentTarget || e.target;
        try {
            const files = [...(input?.files || [])];
            for (const file of files) {
                const dataUrl = await readFile(file);
                await loadImage(dataUrl);
                studioState.preciseRefs.push({ dataUrl, type: 'character', strength: 1, fidelity: 0, informationExtracted: 1 });
            }
            renderRefList();
        } catch (error) {
            setStatus(error.message || '参考图读取或解码失败', true);
        } finally {
            if (input) input.value = '';
        }
    });

    function buildPreciseRefRequest() {
        if (!studioState.preciseRefs.length) throw new Error('请先上传至少一张 Precise Reference 参考图');
        return {
            operation: 'precise-reference',
            ...commonPromptArgs(),
            preciseReferences: studioState.preciseRefs.map((ref) => ({
                data: ref.dataUrl.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, ''),
                type: ref.type,
                strength: ref.strength,
                fidelity: ref.fidelity,
                informationExtracted: ref.informationExtracted,
            })),
        };
    }

    // 2. Image2Image
    $('nd_adv_i2i_file')?.addEventListener('change', async (e) => {
        const input = e.currentTarget || e.target;
        try {
            const file = input?.files?.[0];
            if (!file) return;
            const dataUrl = await readFile(file);
            await loadImage(dataUrl);
            studioState.i2iDataUrl = dataUrl;
            $('nd_adv_i2i_preview').src = dataUrl;
            $('nd_adv_i2i_preview_wrap').hidden = false;
        } catch (error) {
            if (input) input.value = '';
            setStatus(error.message || 'Image2Image 原图读取失败', true);
        }
    });
    $('nd_adv_i2i_clear')?.addEventListener('click', () => {
        studioState.i2iDataUrl = '';
        $('nd_adv_i2i_file').value = '';
        $('nd_adv_i2i_preview').src = '';
        $('nd_adv_i2i_preview_wrap').hidden = true;
    });
    $('nd_adv_i2i_strength')?.addEventListener('input', (e) => {
        $('nd_adv_i2i_strength_val').textContent = Number(e.target.value).toFixed(2);
    });
    $('nd_adv_i2i_noise')?.addEventListener('input', (e) => {
        $('nd_adv_i2i_noise_val').textContent = Number(e.target.value).toFixed(2);
    });

    function buildImg2ImgArgs() {
        if (!studioState.i2iDataUrl) throw new Error('请先上传 Image2Image 原图');
        return {
            operation: 'img2img',
            ...commonPromptArgs(),
            image: studioState.i2iDataUrl,
            strength: Number($('nd_adv_i2i_strength').value),
            noise: Number($('nd_adv_i2i_noise').value),
            colorCorrect: Boolean($('nd_adv_i2i_color_correct').checked),
        };
    }

    // 3. Inpainting interactive canvas
    const baseCanvas = $('nd_inpaint_base_canvas');
    const maskCanvas = $('nd_inpaint_mask_canvas');
    const maskPreviewImg = $('nd_adv_inp_mask_preview');

    function syncInpaintButtons() {
        const undoBtn = $('nd_adv_inp_undo');
        const redoBtn = $('nd_adv_inp_redo');
        if (undoBtn) undoBtn.disabled = !strokeHistory.canUndo();
        if (redoBtn) redoBtn.disabled = !strokeHistory.canRedo();
    }

    function drawStrokeOnCtx(mctx, stroke) {
        mctx.save();
        mctx.globalCompositeOperation = stroke.tool === 'eraser' ? 'destination-out' : 'source-over';
        mctx.fillStyle = 'rgba(239, 68, 68, 0.72)';
        for (const pt of stroke.points) {
            mctx.beginPath();
            mctx.arc(pt.x, pt.y, stroke.size / 2, 0, Math.PI * 2);
            mctx.fill();
        }
        mctx.restore();
    }

    function replayMaskFromHistory() {
        if (!maskCanvas) return;
        const mctx = maskCanvas.getContext('2d');
        mctx.clearRect(0, 0, maskCanvas.width, maskCanvas.height);
        for (const stroke of strokeHistory.getStrokes()) {
            drawStrokeOnCtx(mctx, stroke);
        }
        syncInpaintButtons();
        exportBinaryMaskDataUrl();
    }

    function exportBinaryMaskDataUrl() {
        if (!maskCanvas || !studioState.inpaintWidth || !studioState.inpaintHeight) {
            studioState.inpaintHasMask = false;
            return { dataUrl: '', hasMask: false, paintedPixels: 0 };
        }
        const mctx = maskCanvas.getContext('2d');
        const srcData = mctx.getImageData(0, 0, studioState.inpaintWidth, studioState.inpaintHeight);
        const { pixels, paintedPixels, hasMask } = buildBinaryMaskFromRgba(srcData.data);
        studioState.inpaintHasMask = hasMask;

        const out = doc.createElement('canvas');
        out.width = studioState.inpaintWidth;
        out.height = studioState.inpaintHeight;
        const octx = out.getContext('2d');
        const dstData = octx.createImageData(out.width, out.height);
        dstData.data.set(pixels);
        octx.putImageData(dstData, 0, 0);

        const url = out.toDataURL('image/png');
        if (maskPreviewImg) maskPreviewImg.src = url;
        return { dataUrl: url, hasMask, paintedPixels };
    }

    $('nd_adv_inp_file')?.addEventListener('change', async (e) => {
        const input = e.currentTarget || e.target;
        try {
            const file = input?.files?.[0];
            if (!file) return;
            const dataUrl = await readFile(file);
            const { img, width, height } = await loadImage(dataUrl);
            studioState.inpaintDataUrl = dataUrl;
            studioState.inpaintWidth = width;
            studioState.inpaintHeight = height;
            studioState.inpaintHasMask = false;
            strokeHistory.clear();

            baseCanvas.width = width;
            baseCanvas.height = height;
            maskCanvas.width = width;
            maskCanvas.height = height;

            const bctx = baseCanvas.getContext('2d');
            bctx.clearRect(0, 0, width, height);
            bctx.drawImage(img, 0, 0, width, height);

            const mctx = maskCanvas.getContext('2d');
            mctx.clearRect(0, 0, width, height);

            $('nd_adv_inp_dims').textContent = `${width}×${height}`;
            $('nd_adv_inp_workspace').hidden = false;
            syncInpaintButtons();
            exportBinaryMaskDataUrl();
        } catch (error) {
            if (input) input.value = '';
            setStatus(error.message || 'Inpainting 原图读取或解码失败', true);
        }
    });

    if (maskCanvas) {
        let activeStroke = null;
        const getCoords = (ev) => {
            const rect = maskCanvas.getBoundingClientRect();
            return {
                x: ((ev.clientX - rect.left) * maskCanvas.width) / Math.max(1, rect.width),
                y: ((ev.clientY - rect.top) * maskCanvas.height) / Math.max(1, rect.height),
            };
        };
        maskCanvas.addEventListener('pointerdown', (ev) => {
            if (!studioState.inpaintDataUrl) return;
            const pt = getCoords(ev);
            activeStroke = { tool: studioState.inpaintTool, size: studioState.inpaintBrushSize, points: [pt] };
            maskCanvas.setPointerCapture?.(ev.pointerId);
            drawStrokeOnCtx(maskCanvas.getContext('2d'), { ...activeStroke, points: [pt] });
        });
        maskCanvas.addEventListener('pointermove', (ev) => {
            if (!activeStroke) return;
            const pt = getCoords(ev);
            activeStroke.points.push(pt);
            drawStrokeOnCtx(maskCanvas.getContext('2d'), { ...activeStroke, points: [pt] });
        });
        const endStroke = () => {
            if (!activeStroke) return;
            strokeHistory.push(activeStroke);
            activeStroke = null;
            syncInpaintButtons();
            exportBinaryMaskDataUrl();
        };
        maskCanvas.addEventListener('pointerup', endStroke);
        maskCanvas.addEventListener('pointercancel', endStroke);
    }

    $('nd_adv_inp_brush')?.addEventListener('click', () => {
        studioState.inpaintTool = 'brush';
        $('nd_adv_inp_brush').classList.add('btn-primary');
        $('nd_adv_inp_eraser').classList.remove('btn-primary');
    });
    $('nd_adv_inp_eraser')?.addEventListener('click', () => {
        studioState.inpaintTool = 'eraser';
        $('nd_adv_inp_eraser').classList.add('btn-primary');
        $('nd_adv_inp_brush').classList.remove('btn-primary');
    });
    $('nd_adv_inp_size')?.addEventListener('input', (e) => {
        studioState.inpaintBrushSize = Number(e.target.value);
        $('nd_adv_inp_size_val').textContent = String(studioState.inpaintBrushSize);
    });
    $('nd_adv_inp_undo')?.addEventListener('click', () => {
        if (!strokeHistory.undo()) return;
        replayMaskFromHistory();
    });
    $('nd_adv_inp_redo')?.addEventListener('click', () => {
        if (!strokeHistory.redo()) return;
        replayMaskFromHistory();
    });
    $('nd_adv_inp_clear_mask')?.addEventListener('click', () => {
        if (!maskCanvas || !studioState.inpaintDataUrl) return;
        strokeHistory.clear();
        replayMaskFromHistory();
    });
    $('nd_adv_inp_remove_img')?.addEventListener('click', () => {
        studioState.inpaintDataUrl = '';
        studioState.inpaintWidth = 0;
        studioState.inpaintHeight = 0;
        studioState.inpaintHasMask = false;
        strokeHistory.clear();
        if (baseCanvas) baseCanvas.getContext('2d')?.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
        if (maskCanvas) maskCanvas.getContext('2d')?.clearRect(0, 0, maskCanvas.width, maskCanvas.height);
        if (maskPreviewImg) maskPreviewImg.src = '';
        $('nd_adv_inp_file').value = '';
        $('nd_adv_inp_dims').textContent = '0×0';
        $('nd_adv_inp_workspace').hidden = true;
        syncInpaintButtons();
    });
    $('nd_adv_inp_strength')?.addEventListener('input', (e) => {
        $('nd_adv_inp_strength_val').textContent = Number(e.target.value).toFixed(2);
    });
    $('nd_adv_inp_noise')?.addEventListener('input', (e) => {
        $('nd_adv_inp_noise_val').textContent = Number(e.target.value).toFixed(2);
    });

    function buildInpaintArgs() {
        if (!studioState.inpaintDataUrl) throw new Error('请先上传待局部重绘的原图');
        const maskResult = exportBinaryMaskDataUrl();
        if (!studioState.inpaintHasMask || !maskResult.hasMask || !maskResult.dataUrl) {
            throw new Error('请先在画布上涂抹有效的 Mask 区域（禁止提交空白 Mask）');
        }
        return {
            operation: 'infill',
            ...commonPromptArgs(),
            image: studioState.inpaintDataUrl,
            mask: maskResult.dataUrl,
            maskWidth: studioState.inpaintWidth,
            maskHeight: studioState.inpaintHeight,
            width: studioState.inpaintWidth,
            height: studioState.inpaintHeight,
            strength: Number($('nd_adv_inp_strength').value),
            noise: Number($('nd_adv_inp_noise').value),
        };
    }

    // 4. Enhance & Upscale
    $('nd_adv_eu_file')?.addEventListener('change', async (e) => {
        const input = e.currentTarget || e.target;
        try {
            const file = input?.files?.[0];
            if (!file) return;
            const dataUrl = await readFile(file);
            await loadImage(dataUrl);
            studioState.euDataUrl = dataUrl;
            $('nd_adv_eu_preview').src = dataUrl;
            $('nd_adv_eu_preview_wrap').hidden = false;
        } catch (error) {
            if (input) input.value = '';
            setStatus(error.message || 'Enhance / Upscale 图片读取失败', true);
        }
    });
    $('nd_adv_eu_clear')?.addEventListener('click', () => {
        studioState.euDataUrl = '';
        $('nd_adv_eu_file').value = '';
        $('nd_adv_eu_preview').src = '';
        $('nd_adv_eu_preview_wrap').hidden = true;
    });
    $('nd_adv_eu_strength')?.addEventListener('input', (e) => {
        $('nd_adv_eu_strength_val').textContent = Number(e.target.value).toFixed(2);
    });
    $('nd_adv_eu_noise')?.addEventListener('input', (e) => {
        $('nd_adv_eu_noise_val').textContent = Number(e.target.value).toFixed(2);
    });

    function buildEnhanceArgs() {
        if (!studioState.euDataUrl) throw new Error('请先上传待增强图片');
        return {
            operation: 'enhance',
            ...commonPromptArgs(),
            image: studioState.euDataUrl,
            declaredBlurSigma: Number($('nd_adv_eu_sigma').value),
            strength: Number($('nd_adv_eu_strength').value),
            noise: Number($('nd_adv_eu_noise').value),
        };
    }

    function buildUpscaleArgs() {
        if (!studioState.euDataUrl) throw new Error('请先上传待放大图片');
        return {
            operation: 'upscale',
            image: studioState.euDataUrl,
            declaredBlurSigma: Number($('nd_adv_eu_sigma').value),
        };
    }

    // 5. Director Tools
    $('nd_adv_dt_file')?.addEventListener('change', async (e) => {
        const input = e.currentTarget || e.target;
        try {
            const file = input?.files?.[0];
            if (!file) return;
            const dataUrl = await readFile(file);
            const { width, height } = await loadImage(dataUrl);
            studioState.dtDataUrl = dataUrl;
            studioState.dtWidth = width;
            studioState.dtHeight = height;
            $('nd_adv_dt_preview').src = dataUrl;
            $('nd_adv_dt_preview_wrap').hidden = false;
        } catch (error) {
            if (input) input.value = '';
            setStatus(error.message || 'Director Tool 图片读取失败', true);
        }
    });
    $('nd_adv_dt_clear')?.addEventListener('click', () => {
        studioState.dtDataUrl = '';
        studioState.dtWidth = 0;
        studioState.dtHeight = 0;
        $('nd_adv_dt_file').value = '';
        $('nd_adv_dt_preview').src = '';
        $('nd_adv_dt_preview_wrap').hidden = true;
    });

    function buildDirectorToolArgs() {
        if (!studioState.dtDataUrl) throw new Error('请先上传 Director Tool 原图');
        return {
            operation: 'augment-image',
            reqType: $('nd_adv_dt_type').value,
            image: studioState.dtDataUrl,
            width: studioState.dtWidth,
            height: studioState.dtHeight,
            prompt: $('nd_adv_dt_prompt').value.trim(),
            defry: Number($('nd_adv_dt_defry').value) || 0,
        };
    }

    function dispatch(type, buildFn, label) {
        try {
            const payload = buildFn();
            setStatus(`正在${type === 'INSPECT_ADVANCED_OPERATION' ? '构建预览' : '执行'}: ${label}...`);
            postToParent({ type, payload });
        } catch (error) {
            setStatus(error.message || String(error), true);
        }
    }

    $('nd_adv_ref_inspect')?.addEventListener('click', () => dispatch('INSPECT_ADVANCED_OPERATION', buildPreciseRefRequest, 'Precise Reference'));
    $('nd_adv_ref_run')?.addEventListener('click', () => dispatch('RUN_ADVANCED_OPERATION', buildPreciseRefRequest, 'Precise Reference'));
    $('nd_adv_i2i_inspect')?.addEventListener('click', () => dispatch('INSPECT_ADVANCED_OPERATION', buildImg2ImgArgs, 'Image2Image'));
    $('nd_adv_i2i_run')?.addEventListener('click', () => dispatch('RUN_ADVANCED_OPERATION', buildImg2ImgArgs, 'Image2Image'));
    $('nd_adv_inp_inspect')?.addEventListener('click', () => dispatch('INSPECT_ADVANCED_OPERATION', buildInpaintArgs, 'Inpainting'));
    $('nd_adv_inp_run')?.addEventListener('click', () => dispatch('RUN_ADVANCED_OPERATION', buildInpaintArgs, 'Inpainting'));
    $('nd_adv_enhance_inspect')?.addEventListener('click', () => dispatch('INSPECT_ADVANCED_OPERATION', buildEnhanceArgs, 'Enhance'));
    $('nd_adv_enhance_run')?.addEventListener('click', () => dispatch('RUN_ADVANCED_OPERATION', buildEnhanceArgs, 'Enhance'));
    $('nd_adv_upscale_inspect')?.addEventListener('click', () => dispatch('INSPECT_ADVANCED_OPERATION', buildUpscaleArgs, 'Upscale'));
    $('nd_adv_upscale_run')?.addEventListener('click', () => dispatch('RUN_ADVANCED_OPERATION', buildUpscaleArgs, 'Upscale'));
    $('nd_adv_dt_inspect')?.addEventListener('click', () => dispatch('INSPECT_ADVANCED_OPERATION', buildDirectorToolArgs, 'Director Tool'));
    $('nd_adv_dt_run')?.addEventListener('click', () => dispatch('RUN_ADVANCED_OPERATION', buildDirectorToolArgs, 'Director Tool'));

    function renderInspector(inspector) {
        if (!inspector) return;
        const summary = [
            `模型: ${inspector.model || '(端点无模型参数)'}`,
            `端点: ${inspector.endpoint} (${inspector.transport})`,
            `操作: ${inspector.action || '-'}`,
            `人物槽位: ${inspector.characterSlots?.length || 0}`,
            `Precise Ref: ${inspector.preciseReference?.count || 0}`,
        ].join(' | ');
        if (inspectorSummary) inspectorSummary.textContent = summary;
        if (inspectorJson) {
            inspectorJson.textContent = inspector.redactedRequestJson || '';
            inspectorJson.hidden = false;
        }
    }

    syncInpaintButtons();

    return {
        studioState,
        strokeHistory,
        handle(data) {
            if (data.type === 'ADVANCED_INSPECT_RESULT') {
                renderInspector(data.inspector);
                setStatus('已生成脱敏请求预览（未扣费）');
            } else if (data.type === 'ADVANCED_OP_RESULT') {
                renderInspector(data.inspector);
                if (resultImg && data.image) {
                    resultImg.src = data.image.startsWith('data:') ? data.image : `data:image/png;base64,${data.image}`;
                    resultWrap.hidden = false;
                }
                if (savedInfo) {
                    savedInfo.textContent = data.savedUrl
                        ? `已保存: ${data.savedUrl}`
                        : data.saveError
                            ? `保存失败（已保留预览图）: ${data.saveError}`
                            : '仅预览';
                }
                setStatus(data.saveError ? `出图成功，保存失败：${data.saveError}` : '高级绘图执行成功', Boolean(data.saveError));
            } else if (data.type === 'ADVANCED_OP_ERROR') {
                setStatus(`操作失败: ${data.error || '未知错误'}`, true);
            }
        },
    };
}
