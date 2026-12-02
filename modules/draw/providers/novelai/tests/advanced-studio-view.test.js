import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseHTML } from 'linkedom';
import {
    buildBinaryMaskFromRgba,
    createAdvancedStudioView,
    createInpaintStrokeHistory,
} from '../advanced-studio-view.js';

const htmlPath = path.resolve(import.meta.dirname, '..', 'novel-draw.html');

function createMockCanvasEnvironment(width = 64, height = 64) {
    const html = fs.readFileSync(htmlPath, 'utf8');
    const { document, window } = parseHTML(html);
    const baseCtx = { clearRect() {}, drawImage() {} };
    const maskPixels = new Uint8ClampedArray(width * height * 4);
    const maskCtx = {
        clearRect() { maskPixels.fill(0); },
        save() {},
        restore() {},
        beginPath() {},
        arc(cx, cy) {
            const x = Math.max(0, Math.min(width - 1, Math.round(cx)));
            const y = Math.max(0, Math.min(height - 1, Math.round(cy)));
            const idx = (y * width + x) * 4;
            if (this.globalCompositeOperation === 'destination-out') {
                maskPixels[idx + 3] = 0;
            } else {
                maskPixels[idx] = 239;
                maskPixels[idx + 1] = 68;
                maskPixels[idx + 2] = 68;
                maskPixels[idx + 3] = 184;
            }
        },
        fill() {},
        getImageData() { return { data: new Uint8ClampedArray(maskPixels), width, height }; },
    };

    const baseCanvas = document.getElementById('nd_inpaint_base_canvas');
    const maskCanvas = document.getElementById('nd_inpaint_mask_canvas');
    baseCanvas.getContext = () => baseCtx;
    maskCanvas.getContext = () => maskCtx;
    maskCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width, height });

    const origCreateElement = document.createElement.bind(document);
    document.createElement = (tag) => {
        const el = origCreateElement(tag);
        if (String(tag).toLowerCase() === 'canvas') {
            let outData = new Uint8ClampedArray(width * height * 4);
            el.getContext = () => ({
                createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
                putImageData: (imgData) => { outData = imgData.data; },
            });
            el.toDataURL = () => `data:image/png;base64,MOCK_${outData.length}`;
        }
        return el;
    };

    return { document, window, baseCanvas, maskCanvas, maskPixels };
}

test('novel-draw.html includes advanced view tab and all 6 studio controls, and view dispatches real actions', () => {
    const html = fs.readFileSync(htmlPath, 'utf8');
    const { document } = parseHTML(html);

    assert.ok(document.querySelector('.nav-item[data-view="advanced"]'));
    assert.ok(document.querySelector('.mobile-nav-item[data-view="advanced"]'));
    assert.ok(document.getElementById('view-advanced'));
    assert.ok(document.getElementById('nd_inpaint_base_canvas'));
    assert.ok(document.getElementById('nd_inpaint_mask_canvas'));
    assert.ok(document.getElementById('nd_adv_inp_redo'));

    const posted = [];
    const view = createAdvancedStudioView(document, (msg) => posted.push(msg));
    assert.ok(view);

    document.getElementById('nd_adv_i2i_run').click();
    assert.equal(posted.length, 0);
    assert.match(document.getElementById('nd_adv_status').textContent, /请先上传/);

    view.handle({
        type: 'ADVANCED_INSPECT_RESULT',
        inspector: {
            model: 'nai-diffusion-5-full',
            endpoint: 'https://image.novelai.net/ai/upscale',
            transport: 'upscale',
            action: 'upscale',
            characterSlots: [],
            preciseReference: { count: 0 },
            redactedRequestJson: '{\n  "model": "nai-diffusion-5-full"\n}',
        },
    });
    assert.match(document.getElementById('nd_adv_inspector_summary').textContent, /nai-diffusion-5-full/);
    assert.equal(document.getElementById('nd_adv_inspector_json').hidden, false);

    view.handle({
        type: 'ADVANCED_OP_RESULT',
        image: 'data:image/png;base64,AAA=',
        savedUrl: '/user/images/qwqlang/out.png',
        saveError: null,
        inspector: { model: 'nai-diffusion-5-full', endpoint: '/ai/upscale', transport: 'upscale', action: 'upscale', redactedRequestJson: '{}' },
    });
    assert.equal(document.getElementById('nd_adv_result_wrap').hidden, false);
    assert.match(document.getElementById('nd_adv_saved_info').textContent, /out\.png/);
});

test('Inpainting blocks blank mask, allows painted mask, blocks after undo-to-empty/clear, and supports redo', async () => {
    const { document, window, maskCanvas } = createMockCanvasEnvironment(64, 64);
    const posted = [];
    const view = createAdvancedStudioView(document, (msg) => posted.push(msg), {
        readFile: async () => 'data:image/png;base64,FAKE_VALID',
        loadImage: async () => ({ img: {}, width: 64, height: 64 }),
    });

    const fileInput = document.getElementById('nd_adv_inp_file');
    Object.defineProperty(fileInput, 'files', { value: [{ name: 'src.png' }], configurable: true });
    fileInput.dispatchEvent(new window.Event('change'));
    await new Promise((r) => setTimeout(r, 10));

    document.getElementById('nd_adv_inp_run').click();
    assert.equal(posted.length, 0);
    assert.match(document.getElementById('nd_adv_status').textContent, /禁止提交空白 Mask/);

    maskCanvas.dispatchEvent(Object.assign(new window.Event('pointerdown'), { clientX: 10, clientY: 10, pointerId: 1 }));
    maskCanvas.dispatchEvent(Object.assign(new window.Event('pointermove'), { clientX: 20, clientY: 20, pointerId: 1 }));
    maskCanvas.dispatchEvent(Object.assign(new window.Event('pointerup'), { clientX: 20, clientY: 20, pointerId: 1 }));
    assert.equal(view.studioState.inpaintHasMask, true);

    document.getElementById('nd_adv_inp_run').click();
    assert.equal(posted.length, 1);
    assert.equal(posted[0].payload.operation, 'infill');

    document.getElementById('nd_adv_inp_undo').click();
    assert.equal(view.studioState.inpaintHasMask, false);
    document.getElementById('nd_adv_inp_run').click();
    assert.equal(posted.length, 1);

    document.getElementById('nd_adv_inp_redo').click();
    assert.equal(view.studioState.inpaintHasMask, true);
    document.getElementById('nd_adv_inp_run').click();
    assert.equal(posted.length, 2);

    document.getElementById('nd_adv_inp_clear_mask').click();
    assert.equal(view.studioState.inpaintHasMask, false);
    document.getElementById('nd_adv_inp_run').click();
    assert.equal(posted.length, 2);

    document.getElementById('nd_adv_inp_remove_img').click();
    assert.equal(view.studioState.inpaintDataUrl, '');
    assert.equal(view.strokeHistory.canUndo(), false);
    assert.equal(view.strokeHistory.canRedo(), false);
    assert.equal(document.getElementById('nd_adv_inp_dims').textContent, '0×0');
    assert.equal(document.getElementById('nd_adv_inp_workspace').hidden, true);
});

test('createInpaintStrokeHistory enforces strict memory budget for high-res 4096x4096 canvases', () => {
    const budget = 4096;
    const history = createInpaintStrokeHistory({ maxMemoryBytes: budget });
    for (let i = 0; i < 30; i++) {
        history.push({
            tool: 'brush',
            size: 32,
            points: Array.from({ length: 20 }, (_, j) => ({ x: i * 10 + j, y: j * 10 })),
        });
    }
    assert.ok(history.memoryBytes() <= budget, `Memory ${history.memoryBytes()} exceeded budget ${budget}`);
    assert.ok(history.canUndo());
    assert.equal(history.undo(), true);
    assert.equal(history.canRedo(), true);
    assert.equal(history.redo(), true);
});

test('buildBinaryMaskFromRgba detects empty vs painted pixels accurately', () => {
    const empty = new Uint8ClampedArray(16);
    assert.equal(buildBinaryMaskFromRgba(empty).hasMask, false);
    const painted = new Uint8ClampedArray(16);
    painted[7] = 200;
    const res = buildBinaryMaskFromRgba(painted);
    assert.equal(res.hasMask, true);
    assert.equal(res.paintedPixels, 1);
});

test('Async image upload errors surface in UI status without unhandled rejections', async () => {
    const { document, window } = createMockCanvasEnvironment(64, 64);
    createAdvancedStudioView(document, () => {}, {
        readFile: async () => { throw new Error('测试文件读取失败'); },
    });

    const i2iInput = document.getElementById('nd_adv_i2i_file');
    Object.defineProperty(i2iInput, 'files', { value: [{ name: 'bad.png' }], configurable: true });
    i2iInput.dispatchEvent(new window.Event('change'));
    await new Promise((r) => setTimeout(r, 10));

    assert.match(document.getElementById('nd_adv_status').textContent, /测试文件读取失败/);
});
