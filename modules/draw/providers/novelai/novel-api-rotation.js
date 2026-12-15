// Round-robin idle API preset rotation ported from MangaTai 1.3.1.

export function getValidNovelApiPresets(apiPresets = []) {
    return (Array.isArray(apiPresets) ? apiPresets : []).filter(preset => (
        preset && typeof preset === 'object' && typeof preset.apiKey === 'string' && preset.apiKey.trim() !== ''
    ));
}

export function createApiPresetRotator() {
    let rotationIndex = 0;
    const inFlight = new Map();
    const waiters = [];

    function isFree(id) {
        return (inFlight.get(id) || 0) === 0;
    }

    function drainWaiters() {
        for (let i = 0; i < waiters.length; i++) {
            if (waiters[i].tryAcquire()) {
                waiters.splice(i, 1);
                break;
            }
        }
    }

    function release(id) {
        if (!id) return;
        const count = inFlight.get(id) || 1;
        inFlight.set(id, Math.max(0, count - 1));
        drainWaiters();
    }

    function acquire({ apiPresets = [], fallbackConfig = null, priority = false, signal } = {}) {
        const pool = getValidNovelApiPresets(apiPresets);
        if (!pool.length) {
            if (!fallbackConfig?.apiKey?.trim()) {
                return Promise.reject(new Error('已开启多 API 预设轮询，但未找到有效的 NovelAI API Key'));
            }
            return Promise.resolve({
                id: 'fallback',
                name: fallbackConfig.name || '当前配置',
                apiKey: fallbackConfig.apiKey.trim(),
                apiBaseUrl: String(fallbackConfig.apiBaseUrl || '').trim(),
                rotated: false,
                release() {},
            });
        }
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(Object.assign(new Error('任务已取消'), { name: 'AbortError' }));
                return;
            }
            const tryAcquire = () => {
                if (signal?.aborted) return false;
                for (let offset = 0; offset < pool.length; offset++) {
                    const idx = (rotationIndex + offset) % pool.length;
                    const preset = pool[idx];
                    const id = String(preset.id || `preset-${idx}`);
                    if (!isFree(id)) continue;
                    rotationIndex = (idx + 1) % pool.length;
                    inFlight.set(id, 1);
                    resolve({
                        id,
                        name: String(preset.name || id),
                        apiKey: preset.apiKey.trim(),
                        apiBaseUrl: String(preset.apiBaseUrl || '').trim(),
                        rotated: pool.length > 1,
                        release: () => release(id),
                    });
                    return true;
                }
                return false;
            };
            if (tryAcquire()) return;
            const waiter = {
                priority: Boolean(priority),
                tryAcquire,
                cancel() {
                    const index = waiters.indexOf(waiter);
                    if (index >= 0) waiters.splice(index, 1);
                },
            };
            if (signal) {
                signal.addEventListener('abort', () => {
                    waiter.cancel();
                    reject(Object.assign(new Error('任务已取消'), { name: 'AbortError' }));
                }, { once: true });
            }
            if (priority) {
                const insertAt = waiters.findIndex(item => !item.priority);
                if (insertAt >= 0) waiters.splice(insertAt, 0, waiter);
                else waiters.push(waiter);
            } else {
                waiters.push(waiter);
            }
        });
    }

    return {
        acquire,
        inFlightCount(id) {
            return inFlight.get(id) || 0;
        },
        reset() {
            rotationIndex = 0;
            inFlight.clear();
            waiters.length = 0;
        },
    };
}
