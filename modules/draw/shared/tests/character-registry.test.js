import test from 'node:test';
import assert from 'node:assert/strict';
import {
    allocateCharacterId,
    deleteMessageEvents,
    deriveRegistryState,
    recordRegistryEvent,
    replaceMessageEvents,
    resolveCharacterIdentity,
} from '../character-registry.js';
import { computeChecksum, createEmptyRegistryStore, migrateRegistryStore, exportRegistryBackup, restoreRegistryBackup } from '../character-registry-schema.js';
import { buildRegistryStorageKey, createIndexedRegistryStorage, createRegistryPersistence } from '../character-registry-persistence.js';

function createMemoryStorage() {
    const map = new Map();
    return {
        async getItem(k) { return map.get(k) ?? null; },
        async setItem(k, v) { map.set(k, v); },
    };
}

test('1-4. First registration, alias matching, same-name disambiguation, and cross-panel identity continuity', () => {
    const store = createEmptyRegistryStore('chat-1');
    const id1 = allocateCharacterId(store);
    recordRegistryEvent(store, {
        character_id: id1,
        source_type: 'ai_declaration',
        source_message_id: 1,
        payload: {
            canonical_name: '春野樱',
            aliases: ['小樱', 'Sakura'],
            species: 'human',
            core_visual: { hair: 'pink hair', eyes: 'green eyes' },
        },
    });

    let state = deriveRegistryState(store);
    // Alias match across panels
    const aliasMatch = resolveCharacterIdentity(state.profiles, { name: '小樱' });
    assert.equal(aliasMatch.status, 'matched');
    assert.equal(aliasMatch.character_id, id1);

    // Same name but different species must NOT merge
    const differentSpecies = resolveCharacterIdentity(state.profiles, { name: '春野樱', species: 'android' });
    assert.equal(differentSpecies.status, 'new_temporary');

    // Ambiguous same-name characters must NOT merge blindly
    const id2 = allocateCharacterId(store);
    recordRegistryEvent(store, {
        character_id: id2,
        source_type: 'ai_declaration',
        source_message_id: 2,
        payload: { canonical_name: 'Sakura', species: 'elf', core_visual: { hair: 'silver hair' } },
    });
    state = deriveRegistryState(store);
    const ambiguous = resolveCharacterIdentity(state.profiles, { name: 'Sakura' });
    assert.equal(ambiguous.status, 'ambiguous');
    assert.equal(ambiguous.candidates.length, 2);
});

test('5-7. Outfit change and transformation preserve identity and never overwrite core_visual', () => {
    const store = createEmptyRegistryStore('chat-1');
    const id = allocateCharacterId(store);
    recordRegistryEvent(store, {
        character_id: id,
        source_type: 'confirmed_archive',
        source_message_id: 1,
        payload: {
            canonical_name: '春野樱',
            species: 'human',
            core_visual: { hair: 'pink hair', eyes: 'green eyes', body: 'slim build' },
        },
    });
    recordRegistryEvent(store, {
        character_id: id,
        source_type: 'ai_declaration',
        source_message_id: 2,
        payload: {
            outfit: { outfit_id: 'shippuden', outfit_name: '疾风传服装', visual_description: 'red combat outfit' },
            form: { form_id: 'hundred_healings', form_name: '百豪之术', visual_changes: 'forehead markings' },
            current_state: { injuries: 'slightly injured', pose: 'defensive stance' },
        },
    });

    const { profiles } = deriveRegistryState(store);
    assert.equal(profiles.size, 1);
    const p = profiles.get(id);
    assert.equal(p.core_visual.hair, 'pink hair');
    assert.equal(p.core_visual.eyes, 'green eyes');
    assert.equal(p.current_state.current_outfit, 'red combat outfit');
    assert.equal(p.current_state.transformation, '百豪之术');
    assert.equal(p.outfits.shippuden.visual_description, 'red combat outfit');
    assert.equal(p.forms.hundred_healings.inherited_core_visual.eyes, 'green eyes');
});

test('8-9. User correction overrides AI declaration, while conflicting AI declaration does not overwrite confirmed facts', () => {
    const store = createEmptyRegistryStore('chat-1');
    const id = allocateCharacterId(store);

    // AI initially says blue eyes
    recordRegistryEvent(store, {
        character_id: id,
        source_type: 'ai_declaration',
        source_message_id: 1,
        payload: { canonical_name: '小樱', core_visual: { eyes: 'blue eyes', hair: 'pink hair' } },
    });
    // User explicitly corrects eyes to green
    recordRegistryEvent(store, {
        character_id: id,
        source_type: 'user_correction',
        source_message_id: 1,
        confirmation_status: 'confirmed',
        payload: { core_visual: { eyes: 'green eyes' } },
    });
    // Later AI tries to declare red eyes without permanent_change
    recordRegistryEvent(store, {
        character_id: id,
        source_type: 'ai_declaration',
        source_message_id: 2,
        payload: { core_visual: { eyes: 'red eyes' } },
    });

    const { profiles, conflicts } = deriveRegistryState(store);
    assert.equal(profiles.get(id).core_visual.eyes, 'green eyes');
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].existing_value, 'green eyes');
    assert.equal(conflicts[0].incoming_value, 'red eyes');
});

test('10-12. Message edit rollback, swipe branch isolation, and message delete recovery', () => {
    const store = createEmptyRegistryStore('chat-1');
    const id = allocateCharacterId(store);
    recordRegistryEvent(store, {
        character_id: id,
        source_type: 'confirmed_archive',
        source_message_id: 1,
        source_swipe_id: 0,
        payload: { canonical_name: '小樱', core_visual: { hair: 'pink hair' }, current_state: { current_outfit: 'school uniform' } },
    });
    // Message 2 Swipe 0: battle outfit
    recordRegistryEvent(store, {
        character_id: id,
        source_type: 'ai_declaration',
        source_message_id: 2,
        source_swipe_id: 0,
        payload: { current_state: { current_outfit: 'battle armor' } },
    });
    // Message 2 Swipe 1: casual dress (must NOT pollute swipe 0!)
    recordRegistryEvent(store, {
        character_id: id,
        source_type: 'ai_declaration',
        source_message_id: 2,
        source_swipe_id: 1,
        payload: { current_state: { current_outfit: 'casual dress' } },
    });

    assert.equal(deriveRegistryState(store, { activeSwipes: { 2: 0 } }).profiles.get(id).current_state.current_outfit, 'battle armor');
    assert.equal(deriveRegistryState(store, { activeSwipes: { 2: 1 } }).profiles.get(id).current_state.current_outfit, 'casual dress');

    // Edit message 2 swipe 0 -> replaces old outfit
    replaceMessageEvents(store, 2, 0, [{
        character_id: id,
        source_type: 'ai_declaration',
        payload: { current_state: { current_outfit: 'kimono' } },
    }]);
    assert.equal(deriveRegistryState(store, { activeSwipes: { 2: 0 } }).profiles.get(id).current_state.current_outfit, 'kimono');

    // Delete message 2 -> restores message 1 state
    deleteMessageEvents(store, 2);
    assert.equal(deriveRegistryState(store).profiles.get(id).current_state.current_outfit, 'school uniform');
});

test('13-15. Chat isolation, backup/restore corruption detection, secret stripping, and concurrent atomic updates', async () => {
    const persistence = createRegistryPersistence({ storage: createMemoryStorage(), chatNamespace: 'ns1' });

    // Concurrent updates on Chat A must not drop either character
    await Promise.all([
        persistence.update('charA.png', 'chat-A', (store) => {
            const id = allocateCharacterId(store);
            recordRegistryEvent(store, {
                character_id: id,
                source_message_id: 1,
                payload: { canonical_name: 'Alice', apiKey: 'SECRET_LEAK', core_visual: { hair: 'blonde hair' } },
            });
            return store;
        }),
        persistence.update('charA.png', 'chat-A', (store) => {
            const id = allocateCharacterId(store);
            recordRegistryEvent(store, {
                character_id: id,
                source_message_id: 2,
                payload: { canonical_name: 'Bob', core_visual: { hair: 'black hair' } },
            });
            return store;
        }),
    ]);

    const chatA = await persistence.load('charA.png', 'chat-A');
    const chatB = await persistence.load('charA.png', 'chat-B');
    assert.equal(chatA.events.length, 2);
    assert.equal(chatB.events.length, 0);
    assert.equal(Object.hasOwn(chatA.events[0].payload, 'apiKey'), false);

    // Backup & restore + corruption detection
    const backup = await persistence.exportChatBackup('charA.png', 'chat-A');
    await persistence.restoreChatBackup('charA.png', 'chat-B', backup);
    const restoredB = await persistence.load('charA.png', 'chat-B');
    assert.equal(restoredB.events.length, 2);

    const tampered = backup.replace('blonde hair', 'evil hair');
    await assert.rejects(() => persistence.restoreChatBackup('charA.png', 'chat-B', tampered), /校验和不匹配/);
});

test('R1-R4. Editing floor 2 does not overwrite floor 3, repeated edits stay deterministic, multi-events keep order, swipes stay isolated', () => {
    const store = createEmptyRegistryStore('chat-edit');
    const id = allocateCharacterId(store);

    recordRegistryEvent(store, {
        character_id: id, source_type: 'confirmed_archive', source_message_id: 1, source_swipe_id: 0,
        payload: { canonical_name: '小樱', current_state: { current_outfit: 'school uniform' } },
    });
    recordRegistryEvent(store, {
        character_id: id, source_type: 'ai_declaration', source_message_id: 2, source_swipe_id: 0,
        payload: { current_state: { current_outfit: 'kimono' } },
    });
    recordRegistryEvent(store, {
        character_id: id, source_type: 'ai_declaration', source_message_id: 2, source_swipe_id: 1,
        payload: { current_state: { current_outfit: 'swipe1 dress' } },
    });
    recordRegistryEvent(store, {
        character_id: id, source_type: 'ai_declaration', source_message_id: 3, source_swipe_id: 0,
        payload: { current_state: { current_outfit: 'battle armor' } },
    });

    // R1: Edit floor 2 swipe 0 -> floor 3 battle armor MUST remain active!
    replaceMessageEvents(store, 2, 0, [
        { character_id: id, source_type: 'ai_declaration', payload: { current_state: { current_outfit: 'maid dress' } } },
        { character_id: id, source_type: 'ai_declaration', payload: { current_state: { expression: 'smiling' } } },
    ]);
    // R2: Repeated edit on floor 2
    replaceMessageEvents(store, 2, 0, [
        { character_id: id, source_type: 'ai_declaration', payload: { current_state: { current_outfit: 'casual jacket' } } },
        { character_id: id, source_type: 'ai_declaration', payload: { current_state: { expression: 'focused', pose: 'running' } } },
    ]);

    const atFloor3 = deriveRegistryState(store, { activeSwipes: { 2: 0 } }).profiles.get(id);
    assert.equal(atFloor3.current_state.current_outfit, 'battle armor');
    assert.equal(atFloor3.current_state.expression, 'focused');
    assert.equal(atFloor3.current_state.pose, 'running');

    // R3: Inspecting upToMessageId: 2 reflects edited floor 2 in exact multi-event order
    const atFloor2 = deriveRegistryState(store, { activeSwipes: { 2: 0 }, upToMessageId: 2 }).profiles.get(id);
    assert.equal(atFloor2.current_state.current_outfit, 'casual jacket');

    // R4: Swipe 1 on floor 2 remains completely isolated
    const atFloor2Swipe1 = deriveRegistryState(store, { activeSwipes: { 2: 1 }, upToMessageId: 2 }).profiles.get(id);
    assert.equal(atFloor2Swipe1.current_state.current_outfit, 'swipe1 dress');
});

test('R5-R7. Corrupted checksum or invalid JSON causes update() to reject without overwriting disk data', async () => {
    const storage = createMemoryStorage();
    const persistence = createRegistryPersistence({ storage, chatNamespace: 'ns' });
    await persistence.save('owner.png', 'chat-1', createEmptyRegistryStore('owner.png:chat-1'));
    const key = buildRegistryStorageKey('ns', 'owner.png', 'chat-1');
    const originalRaw = await storage.getItem(key);

    // R5: Tamper checksum
    const parsed = JSON.parse(originalRaw);
    parsed.checksum = '00000000';
    const badChecksumRaw = JSON.stringify(parsed);
    await storage.setItem(key, badChecksumRaw);
    await assert.rejects(() => persistence.update('owner.png', 'chat-1', (s) => s), /校验和不匹配/);
    assert.equal(await storage.getItem(key), badChecksumRaw);

    // R6 & R7: Invalid JSON
    await storage.setItem(key, '{bad json');
    await assert.rejects(() => persistence.update('owner.png', 'chat-1', (s) => s), /JSON 解析失败/);
    assert.equal(await storage.getItem(key), '{bad json');
});

test('R8-R9. Backup restore rejects missing or empty checksum', () => {
    const backup = JSON.parse(exportRegistryBackup(createEmptyRegistryStore('chat-1')));
    const noChecksum = { ...backup };
    delete noChecksum.checksum;
    assert.throws(() => restoreRegistryBackup(JSON.stringify(noChecksum)), /校验/);

    const emptyChecksum = { ...backup, checksum: '' };
    assert.throws(() => restoreRegistryBackup(JSON.stringify(emptyChecksum)), /校验/);
});

test('R10-R11. String vs numeric message_id filter identically and invalid message_id cannot bypass filtering', () => {
    const store = createEmptyRegistryStore('chat-id');
    const id = allocateCharacterId(store);

    recordRegistryEvent(store, {
        character_id: id, source_message_id: '2', source_swipe_id: 0,
        payload: { canonical_name: 'Alice', current_state: { current_outfit: 'swipe0' } },
    });
    recordRegistryEvent(store, {
        character_id: id, source_message_id: 2, source_swipe_id: 1,
        payload: { current_state: { current_outfit: 'swipe1' } },
    });

    const s0 = deriveRegistryState(store, { activeSwipes: { 2: 0 }, upToMessageId: '2' }).profiles.get(id);
    const s1 = deriveRegistryState(store, { activeSwipes: { '2': 1 }, upToMessageId: 2 }).profiles.get(id);
    assert.equal(s0.current_state.current_outfit, 'swipe0');
    assert.equal(s1.current_state.current_outfit, 'swipe1');

    // Invalid message_id in store cannot bypass upToMessageId: 1
    store.events.push({
        character_id: id,
        source_type: 'ai_declaration',
        provenance: { source_message_id: 'invalid-id', source_swipe_id: 0 },
        payload: { current_state: { current_outfit: 'leaked' } },
    });
    const upTo1 = deriveRegistryState(store, { upToMessageId: 1 }).profiles;
    assert.equal(upTo1.size, 0);
});

test('R12. Two independent instances (simulating two tabs) detect CAS conflict instead of silently overwriting', async () => {
    const sharedStorage = createMemoryStorage();
    const tabA = createRegistryPersistence({ storage: sharedStorage, chatNamespace: 'ns' });
    const tabB = createRegistryPersistence({ storage: sharedStorage, chatNamespace: 'ns' });

    const initial = await tabA.load('owner.png', 'chat-cas');
    await tabA.save('owner.png', 'chat-cas', initial);

    const storeInB = await tabB.load('owner.png', 'chat-cas');
    // Tab A advances revision
    await tabA.update('owner.png', 'chat-cas', (s) => {
        const id = allocateCharacterId(s);
        recordRegistryEvent(s, { character_id: id, source_message_id: 1, payload: { canonical_name: 'TabA' } });
        return s;
    });

    // Tab B tries to save stale storeInB -> must reject with concurrency conflict
    const idB = allocateCharacterId(storeInB);
    recordRegistryEvent(storeInB, { character_id: idB, source_message_id: 1, payload: { canonical_name: 'TabB' } });
    await assert.rejects(() => tabB.save('owner.png', 'chat-cas', storeInB), /并发冲突/);
});

test('R13-R14. User correction marks matching conflict resolved and extended secret keys are stripped without harming visual fields', () => {
    const store = createEmptyRegistryStore('chat-conflict');
    const id = allocateCharacterId(store);

    recordRegistryEvent(store, {
        character_id: id, source_type: 'confirmed_archive', source_message_id: 1,
        payload: { canonical_name: '小樱', core_visual: { eyes: 'blue eyes', hair: 'pink hair' } },
    });
    recordRegistryEvent(store, {
        character_id: id, source_type: 'ai_declaration', source_message_id: 2,
        payload: {
            core_visual: { eyes: 'red eyes', body: 'slim' },
            'Set-Cookie': 'bad',
            'X-API-Key': 'secret-123',
        },
    });
    recordRegistryEvent(store, {
        character_id: id, source_type: 'user_correction', source_message_id: 3, confirmation_status: 'confirmed',
        payload: { core_visual: { eyes: 'green eyes' } },
    });

    const { profiles, conflicts } = deriveRegistryState(store);
    assert.equal(profiles.get(id).core_visual.eyes, 'green eyes');
    assert.equal(profiles.get(id).core_visual.hair, 'pink hair');
    assert.equal(profiles.get(id).core_visual.body, 'slim');
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].resolved, true);
    assert.ok(conflicts[0].resolved_at);
    assert.equal(Object.hasOwn(store.events[1].payload, 'Set-Cookie'), false);
    assert.equal(Object.hasOwn(store.events[1].payload, 'X-API-Key'), false);
});

test('legacy signed backup and envelope survive migration, and malformed updates preserve storage', async () => {
    const legacy = { version: 1, chatKey: 'old', nextSeq: 1, events: [] };
    const checksum = computeChecksum(JSON.stringify(legacy));
    const envelope = JSON.stringify({ version: 1, checksum, store: legacy });
    assert.equal(restoreRegistryBackup({ format: 'lwb-character-registry-backup', checksum, store: legacy }).revision, 0);
    const storage = createMemoryStorage();
    const key = buildRegistryStorageKey('default', 'o', 'c');
    await storage.setItem(key, envelope);
    const persistence = createRegistryPersistence({ storage });
    await assert.rejects(persistence.update('o', 'c', store => {
        recordRegistryEvent(store, { character_id: 'c', payload: null });
        return store;
    }), /损坏|payload/);
    assert.equal(await storage.getItem(key), envelope);
});

test('two persistence instances cannot both save the same revision', async () => {
    const storage = createMemoryStorage();
    const a = createRegistryPersistence({ storage });
    const b = createRegistryPersistence({ storage });
    const initial = await a.load('o', 'c');
    const results = await Promise.allSettled([a.save('o', 'c', initial), b.save('o', 'c', initial)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
});

test('independent IndexedDB connections cannot overwrite an in-flight update', async () => {
    const { IDBFactory } = await import('fake-indexeddb');
    const indexedDB = new IDBFactory();
    const a = createRegistryPersistence({ storage: createIndexedRegistryStorage(indexedDB) });
    const b = createRegistryPersistence({ storage: createIndexedRegistryStorage(indexedDB) });
    // Disable Node's Web Locks so the test exercises IndexedDB itself.
    const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    try {
        const ready = Promise.withResolvers();
        let readers = 0;
        const update = name => async store => {
            if (++readers === 2) ready.resolve();
            await ready.promise;
            recordRegistryEvent(store, { character_id: name });
            return store;
        };
        const results = await Promise.allSettled([a.update('o', 'c', update('a')), b.update('o', 'c', update('b'))]);
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        assert.match(results.find(result => result.status === 'rejected').reason.message, /并发冲突/);
        assert.equal((await a.load('o', 'c')).events.length, 1);
    } finally {
        Object.defineProperty(globalThis, 'navigator', navigator);
    }
});

test('legacy in-message order survives append and invalid swipe cannot delete the default branch', () => {
    const events = [0, 2, 3, 1].map(source_message_id => ({
        character_id: 'c', source_type: 'ai_declaration', provenance: { source_message_id },
        payload: { current_state: { current_outfit: 'legacy ' + source_message_id } },
    }));
    const store = migrateRegistryStore({ events });
    const event = recordRegistryEvent(store, {
        character_id: 'c', source_message_id: 1, payload: { current_state: { current_outfit: 'new' } },
    });
    store.events.push(event);
    assert.equal(deriveRegistryState(store, { upToMessageId: 1 }).profiles.get('c').current_state.current_outfit, 'new');
    assert.equal(deriveRegistryState(store, { upToMessageId: 1 }).profiles.get('c').provenance_history.length, 3);
    deleteMessageEvents(store, 1, 'invalid');
    assert.equal(store.events.length, 6);
});

test('keeps canonical identity and records subsequent AI names as limited aliases', () => {
    const store = createEmptyRegistryStore('name-variation');
    for (const [index, canonical_name] of ['漩涡鸣人', '鸣人', 'Uzumaki Naruto', '鸣人'].entries()) {
        recordRegistryEvent(store, { character_id: 'naruto', source_type: 'ai_declaration',
            source_message_id: index, payload: { canonical_name } });
    }
    const { identity } = deriveRegistryState(store).profiles.get('naruto');
    assert.equal(identity.canonical_name, '漩涡鸣人');
    assert.deepEqual(identity.aliases, ['鸣人', 'Uzumaki Naruto']);
});
