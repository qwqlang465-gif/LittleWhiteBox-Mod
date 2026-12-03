import {
    AUTHORITY_RANK,
    CORE_VISUAL_FIELDS,
    CURRENT_STATE_FIELDS,
    createEmptyRegistryStore,
    sanitizeRegistryObject,
} from './character-registry-schema.js';

function norm(value) {
    return String(value || '').trim().toLocaleLowerCase();
}

export function normalizeMessageId(raw) {
    if (typeof raw === 'number') {
        return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!/^\d+$/.test(trimmed)) return null;
        const parsed = Number(trimmed);
        return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
    }
    return null;
}

function normalizeSwipeId(raw) {
    const id = normalizeMessageId(raw);
    return raw === undefined ? 0 : id;
}

function createBaseProfile({ character_id, canonical_name, species = 'unknown', first_seen, identity_status = 'temporary' }) {
    return {
        identity: {
            character_id,
            canonical_name: String(canonical_name || '').trim(),
            aliases: [],
            species: String(species || 'unknown').trim(),
            identity_status,
            first_seen,
            last_seen: first_seen,
        },
        core_visual: {
            hair: '',
            eyes: '',
            face: '',
            body: '',
            distinctive_features: '',
            other_visual_traits: '',
        },
        core_authority: {},
        current_state: {
            current_outfit: '',
            current_hairstyle: '',
            injuries: '',
            age_stage: '',
            transformation: '',
            expression: '',
            pose: '',
            temporary_visual_traits: '',
        },
        outfits: {},
        forms: {},
        provenance_history: [],
    };
}

/**
 * Resolves a character mention against existing profiles using strict identity priority:
 * 1) character_id -> 2) confirmed aliases -> 3) canonical_name (+ species/disambiguator)
 * -> 4) unambiguous pronoun -> 5) temporary new record.
 */
export function resolveCharacterIdentity(profilesMap, query = {}, activeCharacterIds = []) {
    const profiles = [...profilesMap.values()];
    if (query.character_id && profilesMap.has(query.character_id)) {
        return { status: 'matched', character_id: query.character_id, via: 'character_id' };
    }

    const nameKey = norm(query.name || query.canonical_name);
    const speciesKey = norm(query.species);

    if (nameKey) {
        const aliasMatches = profiles.filter((p) =>
            p.identity.aliases.some((a) => norm(a) === nameKey),
        );
        const nameMatches = profiles.filter((p) => norm(p.identity.canonical_name) === nameKey);
        const combined = new Map();
        for (const p of [...aliasMatches, ...nameMatches]) {
            combined.set(p.identity.character_id, p);
        }
        const uniqueMatches = [...combined.values()];

        if (uniqueMatches.length === 1) {
            const candidate = uniqueMatches[0];
            if (query.forceNewIdentity || (speciesKey && norm(candidate.identity.species) !== 'unknown'
                && speciesKey !== norm(candidate.identity.species))) {
                return { status: 'new_temporary', via: 'disambiguated_same_name' };
            }
            const via = aliasMatches.includes(candidate) ? 'alias' : 'canonical_name';
            return { status: 'matched', character_id: candidate.identity.character_id, via };
        }
        if (uniqueMatches.length > 1) {
            if (speciesKey) {
                const narrowed = uniqueMatches.filter((p) => norm(p.identity.species) === speciesKey);
                if (narrowed.length === 1) {
                    return { status: 'matched', character_id: narrowed[0].identity.character_id, via: 'name_and_species' };
                }
            }
            return {
                status: 'ambiguous',
                via: 'name_or_alias',
                candidates: uniqueMatches.map((p) => p.identity.character_id),
            };
        }
    }

    if (query.pronoun && activeCharacterIds.length === 1 && profilesMap.has(activeCharacterIds[0])) {
        return { status: 'matched', character_id: activeCharacterIds[0], via: 'pronoun_single_active' };
    }

    return { status: 'new_temporary', via: 'unmatched' };
}

function applyEventToState(profilesMap, conflicts, event) {
    const { character_id, source_type, provenance, payload = {} } = event;
    const rank = AUTHORITY_RANK[source_type] ?? AUTHORITY_RANK.ai_declaration;
    let profile = profilesMap.get(character_id);

    if (!profile) {
        profile = createBaseProfile({
            character_id,
            canonical_name: payload.canonical_name || character_id,
            species: payload.species || 'unknown',
            first_seen: provenance.source_message_id ?? 0,
            identity_status: rank >= AUTHORITY_RANK.user_confirmed_state ? 'confirmed' : 'temporary',
        });
        profilesMap.set(character_id, profile);
    }

    if (provenance.source_message_id !== undefined) {
        profile.identity.last_seen = provenance.source_message_id;
    }
    if (rank >= AUTHORITY_RANK.user_confirmed_state) {
        profile.identity.identity_status = 'confirmed';
    }
    if (payload.canonical_name && rank >= AUTHORITY_RANK.user_correction) {
        profile.identity.canonical_name = String(payload.canonical_name).trim();
    }
    if (payload.species && (profile.identity.species === 'unknown' || rank >= AUTHORITY_RANK.user_correction)) {
        profile.identity.species = String(payload.species).trim();
    }
    const aliases = Array.isArray(payload.aliases) ? [...payload.aliases] : [];
    if (source_type === 'ai_declaration' && payload.canonical_name) aliases.unshift(payload.canonical_name);
    for (const alias of aliases) {
        if (source_type === 'ai_declaration' && profile.identity.aliases.length >= 12) break;
        const clean = String(alias || '').trim();
        if (clean && norm(clean) !== norm(profile.identity.canonical_name)
            && !profile.identity.aliases.some(existing => norm(existing) === norm(clean))) {
            profile.identity.aliases.push(clean);
        }
    }
    // Core visual fields obey strict authority & conflict protection
    const corePatch = payload.core_visual || {};
    for (const field of CORE_VISUAL_FIELDS) {
        const nextVal = corePatch[field];
        if (typeof nextVal !== 'string' || !nextVal.trim()) continue;
        const trimmed = nextVal.trim();
        const currentVal = profile.core_visual[field];
        const currentRank = profile.core_authority[field] ?? 0;

        if (!currentVal) {
            profile.core_visual[field] = trimmed;
            profile.core_authority[field] = rank;
            continue;
        }
        if (rank >= AUTHORITY_RANK.user_correction) {
            for (const c of conflicts) {
                if (c.character_id === character_id && c.field === field && !c.resolved) {
                    c.resolved = true;
                    c.resolved_at = provenance.updated_at;
                    c.resolved_by = provenance.revision_id;
                }
            }
        }
        if (norm(currentVal) === norm(trimmed)) {
            profile.core_authority[field] = Math.max(currentRank, rank);
            continue;
        }
        if (rank >= AUTHORITY_RANK.user_correction || payload.permanent_change === true) {
            profile.core_visual[field] = trimmed;
            profile.core_authority[field] = rank;
            continue;
        }
        if (currentRank >= AUTHORITY_RANK.confirmed_archive || rank <= currentRank) {
            conflicts.push({
                character_id,
                field,
                existing_value: currentVal,
                incoming_value: trimmed,
                provenance,
                resolved: false,
            });
        } else {
            profile.core_visual[field] = trimmed;
            profile.core_authority[field] = rank;
        }
    }

    // Dynamic state updates freely without altering core_visual
    const statePatch = payload.current_state || {};
    for (const field of CURRENT_STATE_FIELDS) {
        const nextVal = statePatch[field];
        if (typeof nextVal !== 'string') continue;
        if (nextVal.trim() || rank >= AUTHORITY_RANK.user_correction || payload.clear_state_fields?.includes(field)) {
            profile.current_state[field] = nextVal.trim();
        }
    }

    if (payload.outfit && typeof payload.outfit === 'object') {
        const outfitId = String(payload.outfit.outfit_id || payload.outfit.outfit_name || 'default_outfit').trim();
        profile.outfits[outfitId] = {
            outfit_id: outfitId,
            outfit_name: String(payload.outfit.outfit_name || outfitId),
            visual_description: String(payload.outfit.visual_description || ''),
            source: source_type,
            confirmation_status: rank >= AUTHORITY_RANK.user_confirmed_state ? 'confirmed' : 'provisional',
        };
        if (payload.outfit.visual_description) {
            profile.current_state.current_outfit = String(payload.outfit.visual_description).trim();
        }
    }

    if (payload.form && typeof payload.form === 'object') {
        const formId = String(payload.form.form_id || payload.form.form_name || 'default_form').trim();
        profile.forms[formId] = {
            form_id: formId,
            form_name: String(payload.form.form_name || formId),
            visual_changes: String(payload.form.visual_changes || ''),
            inherited_core_visual: { ...profile.core_visual },
        };
        profile.current_state.transformation = String(payload.form.form_name || formId);
    }

    profile.provenance_history.push(provenance);
}

/**
 * Replays events deterministically along the active `(message_id, swipe_id)` timeline
 * sorted by `(source_message_id, in_message_order, event_seq)` so editing historical
 * messages never corrupts chronological order.
 */
export function deriveRegistryState(store = createEmptyRegistryStore(), { activeSwipes = {}, upToMessageId = Infinity } = {}) {
    const profiles = new Map();
    const conflicts = [];
    const maxMsgId = upToMessageId === Infinity ? Infinity : normalizeMessageId(upToMessageId);
    const normalizedSwipes = new Map();
    for (const [k, v] of Object.entries(activeSwipes || {})) {
        const nk = normalizeMessageId(k);
        if (nk !== null) normalizedSwipes.set(nk, normalizeSwipeId(v));
    }

    const eligible = (store.events || [])
        .map((event, idx) => ({
            event,
            msgId: normalizeMessageId(event?.provenance?.source_message_id),
            swipeId: normalizeSwipeId(event?.provenance?.source_swipe_id),
            inOrder: Number.isInteger(event?.provenance?.in_message_order) ? event.provenance.in_message_order : idx,
            seq: Number.isInteger(event?.provenance?.event_seq) ? event.provenance.event_seq : idx,
        }))
        .filter(({ msgId, swipeId }) => {
            if (msgId === null) return false;
            if (maxMsgId !== Infinity && msgId > maxMsgId) return false;
            const activeSwipe = normalizedSwipes.get(msgId) ?? 0;
            return swipeId === activeSwipe;
        })
        .sort((a, b) => (a.msgId - b.msgId) || (a.inOrder - b.inOrder) || (a.seq - b.seq));

    const seen = new Set();
    for (const { event } of eligible) {
        const revision = event.provenance.revision_id;
        if (revision) {
            const key = JSON.stringify([event.character_id, revision]);
            if (seen.has(key)) continue;
            seen.add(key);
        }
        applyEventToState(profiles, conflicts, event);
    }

    return { profiles, conflicts };
}

export function allocateCharacterId(store) {
    const seq = store.nextSeq || 1;
    store.nextSeq = seq + 1;
    return `char_${String(seq).padStart(3, '0')}`;
}

export function recordRegistryEvent(store, {
    character_id,
    source_type = 'ai_declaration',
    source_message_id = 0,
    source_swipe_id = 0,
    in_message_order,
    confirmation_status = 'provisional',
    payload = {},
}) {
    const msgId = normalizeMessageId(source_message_id);
    if (msgId === null) {
        throw new RangeError(`非法的 source_message_id：${source_message_id}`);
    }
    const swipeId = normalizeSwipeId(source_swipe_id);
    if (swipeId === null) throw new RangeError('非法的 source_swipe_id');
    if (typeof character_id !== 'string' || !character_id.trim()) throw new TypeError('人物档案缺少有效 character_id');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new TypeError('人物档案 payload 无效');
    const seq = store.nextEventSeq || (store.events.length + 1);
    store.nextEventSeq = seq + 1;
    const nextOrder = store.events.reduce((next, event, index) => {
        const p = event.provenance;
        if (normalizeMessageId(p?.source_message_id) !== msgId || normalizeSwipeId(p?.source_swipe_id) !== swipeId) return next;
        return Math.max(next, (Number.isInteger(p.in_message_order) ? p.in_message_order : index) + 1);
    }, 0);

    const now = new Date().toISOString();
    const event = sanitizeRegistryObject({
        character_id,
        source_type,
        provenance: {
            source_message_id: msgId,
            source_swipe_id: swipeId,
            in_message_order: Number.isInteger(in_message_order) ? in_message_order : nextOrder,
            event_seq: seq,
            source_type,
            created_at: now,
            updated_at: now,
            confirmation_status,
            revision_id: `rev_${seq}_${Date.now().toString(36)}`,
        },
        payload,
    });
    store.events.push(event);
    return event;
}

export function replaceMessageEvents(store, messageId, swipeId = 0, newEvents = []) {
    const msgId = normalizeMessageId(messageId);
    if (msgId === null) {
        throw new RangeError(`非法的 messageId：${messageId}`);
    }
    const normSwipe = normalizeSwipeId(swipeId);
    if (normSwipe === null) throw new RangeError('非法的 swipeId');
    const draft = { ...store, events: store.events.filter((evt) => !(
        normalizeMessageId(evt.provenance?.source_message_id) === msgId
        && normalizeSwipeId(evt.provenance?.source_swipe_id) === normSwipe
    )) };
    newEvents.forEach((item, orderIdx) => {
        recordRegistryEvent(draft, {
            ...item,
            source_message_id: msgId,
            source_swipe_id: normSwipe,
            in_message_order: orderIdx,
        });
    });
    store.events = draft.events;
    store.nextEventSeq = draft.nextEventSeq;
    return store;
}

export function deleteMessageEvents(store, messageId, swipeId = null) {
    const msgId = normalizeMessageId(messageId);
    if (msgId === null) return store;
    const normSwipe = swipeId === null ? null : normalizeSwipeId(swipeId);
    if (swipeId !== null && normSwipe === null) return store;
    store.events = store.events.filter((evt) => {
        if (normalizeMessageId(evt.provenance?.source_message_id) !== msgId) return true;
        if (normSwipe !== null && normalizeSwipeId(evt.provenance?.source_swipe_id) !== normSwipe) return true;
        return false;
    });
    return store;
}
