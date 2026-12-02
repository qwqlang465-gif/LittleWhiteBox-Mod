import {
    computeChecksum,
    createEmptyRegistryStore,
    exportRegistryBackup,
    migrateRegistryStore,
    restoreRegistryBackup,
} from './character-registry-schema.js';

export function buildRegistryStorageKey(chatNamespace = 'default', ownerKey = 'default', chatId = 'default') {
    return `lwb_char_registry:${String(chatNamespace)}:${String(ownerKey)}:${String(chatId)}`;
}

function parseAndVerifyEnvelope(raw, ownerKey, chatId) {
    if (!raw) return createEmptyRegistryStore(`${ownerKey}:${chatId}`);
    let wrapper;
    try {
        wrapper = JSON.parse(raw);
    } catch {
        throw new Error('人物视觉档案存储数据损坏（JSON 解析失败）');
    }
    const candidate = wrapper?.store ?? wrapper;
    if (wrapper?.store !== undefined) {
        if (typeof wrapper.checksum !== 'string' || !wrapper.checksum.trim()) {
            throw new Error('人物视觉档案存储缺少有效校验和');
        }
        const actual = computeChecksum(JSON.stringify(candidate));
        if (actual !== wrapper.checksum) {
            throw new Error('人物视觉档案存储校验和不匹配，数据可能已损坏');
        }
    }
    return migrateRegistryStore(candidate);
}

const CONFLICT = '人物视觉档案并发冲突：检测到其他标签页已更新此聊天，请重新读取后重试';

export function createIndexedRegistryStorage(indexedDB = globalThis.indexedDB) {
    let connection;
    function open() {
        connection ??= new Promise((resolve, reject) => {
            const request = indexedDB.open('LittleWhiteBox-character-registry', 1);
            request.onupgradeneeded = () => { request.result.createObjectStore('registry'); };
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                db.onversionchange = () => { db.close(); connection = undefined; };
                resolve(db);
            };
        }).catch(error => { connection = undefined; throw error; });
        return connection;
    }
    async function access(key, mode, onRead) {
        const db = await open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('registry', mode);
            const store = tx.objectStore('registry');
            const read = store.get(key);
            let result;
            tx.oncomplete = () => resolve(result);
            tx.onabort = () => reject(tx.error ?? new Error('人物视觉档案事务已中止'));
            read.onsuccess = () => { result = onRead(read.result ?? null, store); };
        });
    }
    return {
        getItem: key => access(key, 'readonly', raw => raw),
        compareAndSet: (key, expected, value) => access(key, 'readwrite', (raw, store) => {
            if (raw !== (expected ?? null)) return false;
            store.put(value, key);
            return true;
        }),
    };
}

async function writeRegistry(storage, key, expected, value) {
    if (typeof storage.compareAndSet === 'function') {
        if (!await storage.compareAndSet(key, expected, value)) throw new Error(CONFLICT);
    } else {
        await storage.setItem(key, value);
    }
}

function withCrossTabLock(storage, key, fn, writing) {
    if (typeof globalThis.navigator?.locks?.request === 'function') {
        return globalThis.navigator.locks.request(key, fn);
    }
    if (typeof storage.withExclusiveTransaction === 'function') {
        return storage.withExclusiveTransaction(key, fn);
    }
    if (writing && typeof storage.compareAndSet !== 'function' && typeof globalThis.window !== 'undefined') {
        throw new Error('人物视觉档案写入需要 Web Locks 或事务存储');
    }
    return fn();
}

/**
 * Atomic, per-chat serialized persistence manager for Character Visual Registry.
 * Enforces checksum verification on load/update, versioned CAS conflict detection
 * across tabs/instances, and navigator.locks when available.
 */
const queuesByStorage = new WeakMap();

export function createRegistryPersistence({ storage = createIndexedRegistryStorage(), chatNamespace = 'default' } = {}) {
    const queues = queuesByStorage.get(storage) ?? new Map();
    queuesByStorage.set(storage, queues);

    function enqueue(key, task, writing = true) {
        const prev = queues.get(key) || Promise.resolve();
        const next = prev
            .catch((err) => { console.warn('[CharacterRegistry] 前序读写异常:', err); })
            .then(() => withCrossTabLock(storage, key, task, writing));
        queues.set(key, next);
        const cleanup = () => { if (queues.get(key) === next) queues.delete(key); };
        void next.then(cleanup, cleanup);
        return next;
    }

    async function load(ownerKey, chatId) {
        const key = buildRegistryStorageKey(chatNamespace, ownerKey, chatId);
        return enqueue(key, async () => {
            const raw = await storage.getItem(key);
            return parseAndVerifyEnvelope(raw, ownerKey, chatId);
        }, false);
    }

    async function save(ownerKey, chatId, store) {
        const key = buildRegistryStorageKey(chatNamespace, ownerKey, chatId);
        return enqueue(key, async () => {
            const existingRaw = await storage.getItem(key);
            const current = parseAndVerifyEnvelope(existingRaw, ownerKey, chatId);
            const expectedRev = Number.isSafeInteger(store?.revision) ? store.revision : 0;
            if (current.revision !== expectedRev) throw new Error(CONFLICT);
            const normalized = migrateRegistryStore(store);
            normalized.revision = (normalized.revision || 0) + 1;
            const serializedStore = JSON.stringify(normalized);
            const envelope = JSON.stringify({
                version: normalized.version,
                checksum: computeChecksum(serializedStore),
                store: normalized,
            });
            await writeRegistry(storage, key, existingRaw, envelope);
            return normalized;
        });
    }

    async function update(ownerKey, chatId, mutator) {
        const key = buildRegistryStorageKey(chatNamespace, ownerKey, chatId);
        return enqueue(key, async () => {
            const raw = await storage.getItem(key);
            const current = parseAndVerifyEnvelope(raw, ownerKey, chatId);
            const updated = await mutator(structuredClone(current));
            const normalized = migrateRegistryStore(updated);
            normalized.revision = current.revision + 1;
            const serializedStore = JSON.stringify(normalized);
            await writeRegistry(storage, key, raw, JSON.stringify({
                version: normalized.version,
                checksum: computeChecksum(serializedStore),
                store: normalized,
            }));
            return normalized;
        });
    }

    async function exportChatBackup(ownerKey, chatId) {
        const store = await load(ownerKey, chatId);
        return exportRegistryBackup(store);
    }

    async function restoreChatBackup(ownerKey, chatId, rawBackup) {
        const restored = restoreRegistryBackup(rawBackup);
        const key = buildRegistryStorageKey(chatNamespace, ownerKey, chatId);
        return enqueue(key, async () => {
            const existingRaw = await storage.getItem(key);
            const currentRev = existingRaw ? parseAndVerifyEnvelope(existingRaw, ownerKey, chatId).revision : 0;
            restored.revision = currentRev + 1;
            const serializedStore = JSON.stringify(restored);
            await writeRegistry(storage, key, existingRaw, JSON.stringify({
                version: restored.version,
                checksum: computeChecksum(serializedStore),
                store: restored,
            }));
            return restored;
        });
    }

    return {
        load,
        save,
        update,
        exportChatBackup,
        restoreChatBackup,
    };
}
