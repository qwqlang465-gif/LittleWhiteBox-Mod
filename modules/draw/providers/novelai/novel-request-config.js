export function snapshotNovelRequestConfig(settings, generationConfig, defaultTimeout) {
    const timeout = Number(settings?.timeout);
    return Object.freeze({
        apiBaseUrl: String(settings?.apiBaseUrl || '').trim(),
        apiKey: String(settings?.apiKey || '').trim(),
        sendMode: settings?.sendMode === 'backend' ? 'backend' : 'frontend',
        useImageBackendJobs: settings?.useImageBackendJobs === true,
        insecureTLS: settings?.insecureTLS === true,
        timeout: Number.isFinite(timeout) && timeout > 0 ? timeout : defaultTimeout,
        overrideSize: String(generationConfig?.overrideSize ?? settings?.overrideSize ?? 'default'),
    });
}

export function resolveNovelImageTransport({ sendMode, useImageBackendJobs } = {}) {
    if (isNovelImageBackendJobEnabled({ sendMode, useImageBackendJobs })) return 'backend-job';
    return sendMode === 'backend' ? 'backend' : 'frontend';
}

export function isNovelImageBackendJobEnabled({ sendMode, useImageBackendJobs } = {}) {
    return sendMode === 'backend' && useImageBackendJobs === true;
}

const DEFAULT_IMAGE_ORIGIN = 'https://image.novelai.net';

export function resolveNovelAIImageApi(baseUrl, transport = 'image') {
    const endpoint = transport === 'msgpack-stream' ? 'generate-image-stream' : 'generate-image';
    const raw = String(baseUrl || '').trim();
    if (!raw) return `${DEFAULT_IMAGE_ORIGIN}/ai/${endpoint}`;
    const suffixIndex = raw.search(/[?#]/);
    const path = (suffixIndex < 0 ? raw : raw.slice(0, suffixIndex)).replace(/\/+$/, '');
    const suffix = suffixIndex < 0 ? '' : raw.slice(suffixIndex);
    const resolvedPath = /\/ai\/generate-image(?:-stream)?$/i.test(path)
        ? path.replace(/\/ai\/generate-image(?:-stream)?$/i, `/ai/${endpoint}`)
        : `${path}/ai/${endpoint}`;
    return `${resolvedPath}${suffix}`;
}

export function resolveNovelAIEncodeVibeApi(baseUrl) {
    const raw = String(baseUrl || '').trim();
    if (!raw) return `${DEFAULT_IMAGE_ORIGIN}/ai/encode-vibe`;
    const suffixIndex = raw.search(/[?#]/);
    const path = (suffixIndex < 0 ? raw : raw.slice(0, suffixIndex)).replace(/\/+$/, '');
    const suffix = suffixIndex < 0 ? '' : raw.slice(suffixIndex);
    const resolvedPath = /\/ai\/encode-vibe$/i.test(path)
        ? path
        : /\/ai\/generate-image(?:-stream)?$/i.test(path)
            ? path.replace(/\/ai\/generate-image(?:-stream)?$/i, '/ai/encode-vibe')
            : `${path}/ai/encode-vibe`;
    return `${resolvedPath}${suffix}`;
}

export function resolveNovelAIUpscaleApi(baseUrl) {
    const raw = String(baseUrl || '').trim();
    if (!raw) return `${DEFAULT_IMAGE_ORIGIN}/ai/upscale`;
    const suffixIndex = raw.search(/[?#]/);
    const path = (suffixIndex < 0 ? raw : raw.slice(0, suffixIndex)).replace(/\/+$/, '');
    const suffix = suffixIndex < 0 ? '' : raw.slice(suffixIndex);
    const resolvedPath = /\/ai\/upscale$/i.test(path)
        ? path
        : /\/ai\/generate-image(?:-stream)?$/i.test(path)
            ? path.replace(/\/ai\/generate-image(?:-stream)?$/i, '/ai/upscale')
            : `${path}/ai/upscale`;
    return `${resolvedPath}${suffix}`;
}

export function resolveNovelAIAugmentApi(baseUrl) {
    const raw = String(baseUrl || '').trim();
    if (!raw) return `${DEFAULT_IMAGE_ORIGIN}/ai/augment-image`;
    const suffixIndex = raw.search(/[?#]/);
    const path = (suffixIndex < 0 ? raw : raw.slice(0, suffixIndex)).replace(/\/+$/, '');
    const suffix = suffixIndex < 0 ? '' : raw.slice(suffixIndex);
    const resolvedPath = /\/ai\/augment-image$/i.test(path)
        ? path
        : /\/ai\/generate-image(?:-stream)?$/i.test(path)
            ? path.replace(/\/ai\/generate-image(?:-stream)?$/i, '/ai/augment-image')
            : `${path}/ai/augment-image`;
    return `${resolvedPath}${suffix}`;
}

export function resolveNovelAIBackendImageApi(baseUrl, transport = 'image', baseHref) {
    const resolved = resolveNovelAIImageApi(baseUrl, transport);
    try {
        const url = baseHref ? new URL(resolved, baseHref) : new URL(resolved);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError();
        return url.href;
    } catch {
        throw new TypeError('NovelAI 后端发送需要可解析的完整 HTTP(S) 图片端点');
    }
}

export function resolveNovelAIAccountProbe(baseUrl) {
    const imageApi = resolveNovelAIImageApi(baseUrl);
    if (imageApi !== `${DEFAULT_IMAGE_ORIGIN}/ai/generate-image`) {
        throw new TypeError('自定义图片端点没有通用的只读连接测试，请查阅该服务的说明');
    }
    return 'https://image.novelai.net/user/subscription';
}
