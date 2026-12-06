'use strict';

// Denick history store extracted from proxy.js. Owns the on-disk denicked.json
// file: publication-aware cached reads and coalesced, acknowledged off-thread
// writes. The history is a list of
// UUID-backed players (legacy rows retain their IGN until migration), with
// the nicks they've used, the detection
// methods, and a capped event log.
//
// The factory takes the file path and writer as DI so tests can supply
// in-memory equivalents. Pure helpers (timestamp parsing, event de-duping,
// normalization) sit at module scope because they have no external deps and
// the test suite asserts on their text shape inside this file.

const { JsonFileCache } = require('../storage/json_file_cache.js');
const { createDenickHistoryIndex } = require('./denick_history_index.js');
const { realAccountUuid, isAccountName } = require('./identity');

function denickEventTimestamp(event = {}) {
    const parsed = Date.parse(event.at || '');
    return Number.isFinite(parsed) ? parsed : 0;
}

function dedupeDenickEventsByNick(events = []) {
    const byNick = new Map();
    events.filter(Boolean).forEach((event) => {
        const key = String(event.nick || '').trim().toLowerCase();
        if (!key) return;
        const current = byNick.get(key);
        if (!current || denickEventTimestamp(event) >= denickEventTimestamp(current)) {
            byNick.set(key, event);
        }
    });
    return Array.from(byNick.values());
}

function finalizeDenickPlayerEvents(player = {}) {
    player.events = dedupeDenickEventsByNick(Array.isArray(player.events) ? player.events : [])
        .sort((a, b) => denickEventTimestamp(a) - denickEventTimestamp(b))
        .slice(-100);
    if (player.events.length > 0) {
        player.firstSeen = player.events[0].at || player.firstSeen;
        player.lastSeen = player.events[player.events.length - 1].at || player.lastSeen;
    }
    return player;
}

function normalizeDenickHistory(raw) {
    const rows = Array.isArray(raw)
        ? raw
        : (raw && typeof raw === 'object' && Array.isArray(raw.players) ? raw.players : []);
    const byRealName = new Map();

    rows.forEach(item => {
        const realIGN = item.realIGN || item.realName;
        if (!realIGN) return;
        const realUuid = realAccountUuid(item.realUuid);
        const key = realUuid || String(realIGN).toLowerCase();
        const current = byRealName.get(key) || {
            realIGN,
            nicks: [],
            methods: [],
            firstSeen: item.firstSeen || item.at || new Date().toISOString(),
            lastSeen: item.lastSeen || item.at || new Date().toISOString(),
            events: [],
            manualNicks: Object.create(null)
        };
        if (realUuid) {
            current.realUuid = realUuid;
            current.identityState = 'verified';
            current.realIGN = realIGN;
        } else if (item.identityState) {
            current.identityState = item.identityState === 'missing' ? 'missing' : 'pending';
        }
        if (Number.isFinite(item.identityRetryAt)) current.identityRetryAt = item.identityRetryAt;

        for (const [nick, at] of Object.entries(item.manualNicks || {})) {
            const key = String(nick).trim().toLowerCase();
            if (key && denickEventTimestamp({ at }) >= denickEventTimestamp({ at: current.manualNicks[key] })) current.manualNicks[key] = at;
        }
        const nickKeys = new Set(current.nicks.map(nick => String(nick).toLowerCase()));
        for (const method of Array.isArray(item.methods) ? item.methods : (item.method ? [item.method] : [])) {
            if (method && !current.methods.includes(method)) current.methods.push(method);
        }
        const nicks = Array.isArray(item.nicks) ? item.nicks : (item.nick ? [item.nick] : []);
        nicks.filter(Boolean).forEach(nick => {
            const nickKey = String(nick).toLowerCase();
            if (!nickKeys.has(nickKey)) {
                nickKeys.add(nickKey);
                current.nicks.push(String(nick));
            }
        });

        const events = Array.isArray(item.events) ? item.events : (item.nick ? [item] : []);
        events.filter(Boolean).forEach(event => {
            const normalizedEvent = {
                at: event.at || item.lastSeen || item.firstSeen || new Date().toISOString(),
                nick: String(event.nick || item.nick || '').trim(),
                realIGN,
                method: event.method || item.method || 'unknown',
                stats: event.stats || null,
                gameMode: event.gameMode || null,
                account: event.account || null
            };
            if (!normalizedEvent.nick) return;
            const eventNickKey = normalizedEvent.nick.toLowerCase();
            if (!nickKeys.has(eventNickKey)) {
                nickKeys.add(eventNickKey);
                current.nicks.push(normalizedEvent.nick);
            }
            if (normalizedEvent.method === 'manual') {
                const key = normalizedEvent.nick.toLowerCase();
                if (denickEventTimestamp(normalizedEvent) >= denickEventTimestamp({ at: current.manualNicks[key] })) current.manualNicks[key] = normalizedEvent.at;
            }
            current.events.push(normalizedEvent);
            if (!current.methods.includes(normalizedEvent.method)) current.methods.push(normalizedEvent.method);
            if (String(normalizedEvent.at) < String(current.firstSeen)) current.firstSeen = normalizedEvent.at;
            if (String(normalizedEvent.at) > String(current.lastSeen)) current.lastSeen = normalizedEvent.at;
        });

        finalizeDenickPlayerEvents(current);
        byRealName.set(key, current);
    });

    return Array.from(byRealName.values());
}

function createDenickHistory({ historyFile, writeJsonOffThread, saveDelayMs = 75, requireVerifiedIdentity = false,
    getVerifiedAccountUuid = () => null, onError = () => {} }) {
    if (!historyFile) throw new Error('createDenickHistory: historyFile is required');
    if (typeof writeJsonOffThread !== 'function') throw new Error('createDenickHistory: writeJsonOffThread is required');
    let dirty = false, inFlight = null, saveTimer = null;
    const listeners = new Set();
    const identityVersions = new WeakMap();
    const makeStore = players => ({
        players,
        byReal: new Map(players.map(player => [String(player.realIGN).toLowerCase(), player])),
        byUuid: new Map(players.filter(player => player.realUuid).map(player => [player.realUuid, player])),
        ...createDenickHistoryIndex(players)
    });
    const denickHistoryFileCache = new JsonFileCache(historyFile, {
        fallback: () => makeStore([]), checkIntervalMs: 250, publicationAware: true,
        transform: raw => makeStore(normalizeDenickHistory(raw)), onError
    });

    function loadDenickHistoryStore() {
        // A completed older snapshot must not replace mutations awaiting a save.
        return dirty || inFlight ? denickHistoryFileCache.value : denickHistoryFileCache.get();
    }
    function findKnownDenickByNick(nick) {
        const key = String(nick || '').trim().toLowerCase();
        if (!key) return null;
        const known = loadDenickHistoryStore().byNick.get(key);
        if (!known || known.identityState === 'missing' || (requireVerifiedIdentity && !known.realUuid)) return null;
        return { ...known, realIGN: known.realName, nick, at: Date.now() };
    }
    function findPendingDenickByNick(nick) {
        const known = loadDenickHistoryStore().byNick.get(String(nick || '').trim().toLowerCase());
        return known && !known.realUuid && known.identityState !== 'missing' ? known : null;
    }
    function scheduleSave() {
        if (saveTimer || inFlight) return;
        saveTimer = setTimeout(() => {
            saveTimer = null;
            void persist().catch(onError);
        }, saveDelayMs);
        saveTimer.unref?.();
    }
    function changed(store, nick, previous, reason) {
        dirty = true;
        denickHistoryFileCache.set(store);
        scheduleSave();
        const candidate = store.byNick.get(String(nick).toLowerCase());
        const next = candidate?.identityState === 'missing' ? null : candidate || null;
        // Automatic sightings of an unchanged identity don't repaint live views.
        if (reason !== 'automatic' || previous?.realName !== next?.realName || previous?.source !== next?.source) {
            for (const listener of listeners) {
                try { listener({ nick, previous, next, reason }); } catch (error) { onError(error); }
            }
        }
    }
    function appendDenickHistory(entry = {}) {
        if (!entry.nick || !entry.realIGN) return;
        const store = loadDenickHistoryStore();
        if (denickHistoryFileCache.failedStamp) throw new Error('Saved nick history could not be read. No mappings were overwritten.');
        const key = String(entry.nick).toLowerCase();
        const previous = store.byNick.get(key);
        const previousOwner = previous && store.byReal.get(previous.realName.toLowerCase());
        const previousManualAt = previous?.source === 'manual'
            ? denickEventTimestamp({ at: previousOwner?.manualNicks?.[key] || previousOwner?.lastSeen }) : 0;
        // Two explicit corrections can arrive in the same clock tick.
        const now = new Date(entry.method === 'manual' ? Math.max(Date.now(), previousManualAt + 1) : Date.now()).toISOString();
        const record = {
            at: now, nick: String(entry.nick), realIGN: String(entry.realIGN),
            method: entry.method || 'unknown', stats: entry.stats || null,
            gameMode: entry.gameMode || null, account: entry.account || null
        };
        const realKey = record.realIGN.toLowerCase();
        const uuid = realAccountUuid(entry.realUuid) || realAccountUuid(getVerifiedAccountUuid(record.realIGN));
        const byName = store.byReal.get(realKey);
        let player = (uuid && store.byUuid.get(uuid)) || (byName && (!uuid || !byName.realUuid || byName.realUuid === uuid) ? byName : null);
        if (!player) {
            player = { realIGN: record.realIGN, nicks: [], methods: [], firstSeen: now, lastSeen: now, events: [], manualNicks: Object.create(null) };
            store.byReal.set(realKey, player);
            store.players.push(player);
        }
        if (uuid && player.realUuid === uuid && player.realIGN !== record.realIGN) {
            updateIdentity(player, { realUuid: uuid, realIGN: record.realIGN });
        }
        const previousKey = player.realUuid || String(player.realIGN).toLowerCase();
        if (uuid) {
            player.realUuid = uuid;
            player.identityState = 'verified';
            store.byUuid.set(uuid, player);
        } else if (!player.realUuid) player.identityState = 'pending';
        delete player.identityRetryAt;
        identityVersions.set(player, (identityVersions.get(player) || 0) + 1);
        player.lastSeen = now;
        if (!player.nicks.some(nick => String(nick).toLowerCase() === key)) player.nicks.push(record.nick);
        if (!player.methods.includes(record.method)) player.methods.push(record.method);
        if (record.method === 'manual') {
            // Keep explicit ownership outside the capped evidence log.
            player.manualNicks ||= Object.create(null);
            player.manualNicks[key] = now;
        }
        player.events.push(record);
        finalizeDenickPlayerEvents(player);
        store.updatePlayer(player, previousKey);
        changed(store, record.nick, previous, record.method === 'manual' ? 'manual' : 'automatic');
        return { ok: true, nick: record.nick, realIGN: player.realIGN };
    }
    function removeDenickMapping(realRaw, nickRaw) {
        const realKey = String(realRaw || '').trim().toLowerCase();
        const nickKey = String(nickRaw || '').trim().toLowerCase();
        if (!realKey || !nickKey) return { removed: false, reason: 'invalid' };
        const store = loadDenickHistoryStore();
        const named = store.byReal.get(realKey);
        const player = named?.nicks.some(nick => String(nick).toLowerCase() === nickKey) ? named
            : store.players.find(player => String(player.realIGN).toLowerCase() === realKey
                && player.nicks.some(nick => String(nick).toLowerCase() === nickKey));
        if (!player || !player.nicks.some(nick => String(nick).toLowerCase() === nickKey)) return { removed: false, reason: 'not_found' };
        return removePlayerNick(store, player, nickRaw);
    }

    function removePlayerNick(store, player, nickRaw) {
        if (denickHistoryFileCache.failedStamp) throw new Error('Saved nick history could not be read.');
        const realKey = String(player.realIGN).toLowerCase();
        const nickKey = String(nickRaw).trim().toLowerCase();
        const previous = store.byNick.get(nickKey);
        identityVersions.set(player, (identityVersions.get(player) || 0) + 1);
        player.nicks = player.nicks.filter(nick => String(nick).toLowerCase() !== nickKey);
        player.events = player.events.filter(event => String(event.nick).toLowerCase() !== nickKey);
        if (player.manualNicks) delete player.manualNicks[nickKey];
        if (!player.nicks.length) {
            store.players.splice(store.players.indexOf(player), 1);
            if (store.byReal.get(realKey) === player) store.byReal.delete(realKey);
            if (player.realUuid) store.byUuid.delete(player.realUuid);
        } else {
            player.methods = [...new Set(player.events.map(event => event.method || 'unknown'))];
            finalizeDenickPlayerEvents(player);
        }
        store.updatePlayer(player);
        changed(store, nickRaw, previous, 'remove');
        return { removed: true, removedPlayer: !player.nicks.length, realIGN: player.realIGN, nick: nickRaw, remainingNicks: player.nicks.length };
    }

    function removeDenickMatches(name) {
        const key = String(name || '').trim().toLowerCase();
        if (!key) return 0;
        const store = loadDenickHistoryStore();
        if (denickHistoryFileCache.failedStamp) throw new Error('Saved nick history could not be read.');
        const nicknameMatches = [];
        const realNameMatches = [];
        for (const player of store.players) {
            const realNameMatchesKey = player.realIGN.toLowerCase() === key;
            for (const nick of player.nicks) {
                if (nick.toLowerCase() === key) nicknameMatches.push({ player, nick });
                if (realNameMatchesKey) realNameMatches.push({ player, nick });
            }
        }
        // Prefer a nickname on collision so one nick cannot wipe another player's list.
        const matches = nicknameMatches.length ? nicknameMatches : realNameMatches;
        for (const { player, nick } of matches) removePlayerNick(store, player, nick);
        return matches.length;
    }

    function identityVersion(player) { return identityVersions.get(player) || 0; }
    function updateIdentity(player, patch, version = identityVersion(player)) {
        const store = loadDenickHistoryStore();
        if (denickHistoryFileCache.failedStamp || !store.players.includes(player) || identityVersion(player) !== version) return false;
        let previousKey = player.realUuid || String(player.realIGN).toLowerCase();
        const uuid = realAccountUuid(patch.realUuid);
        if (uuid && player.realUuid && player.realUuid !== uuid) return false;
        const other = uuid && store.byUuid.get(uuid);
        const before = new Map([...player.nicks, ...(other?.nicks || [])].map(nick => [nick, store.byNick.get(String(nick).toLowerCase())]));
        if (other && other !== player) {
            // Two legacy name rows can resolve to the same account. Merge their
            // evidence without losing explicit corrections or duplicating it.
            store.updatePlayer({ ...player, nicks: [], events: [], manualNicks: {} }, previousKey);
            store.players.splice(store.players.indexOf(player), 1);
            const oldKey = String(player.realIGN).toLowerCase();
            if (store.byReal.get(oldKey) === player) store.byReal.delete(oldKey);
            const keys = new Set(other.nicks.map(nick => String(nick).toLowerCase()));
            for (const nick of player.nicks) if (!keys.has(String(nick).toLowerCase())) {
                other.nicks.push(nick); keys.add(String(nick).toLowerCase());
            }
            other.methods = [...new Set([...other.methods, ...player.methods])];
            other.events.push(...player.events);
            other.manualNicks ||= Object.create(null);
            for (const [nick, at] of Object.entries(player.manualNicks || {})) {
                if (!other.manualNicks[nick] || String(at) > String(other.manualNicks[nick])) other.manualNicks[nick] = at;
            }
            finalizeDenickPlayerEvents(other);
            identityVersions.set(player, version + 1);
            player = other;
            version = identityVersion(player);
            previousKey = player.realUuid;
            patch = { ...patch, realIGN: player.realIGN };
        }
        if (uuid) {
            // A verified UUID never changes because a name acquired a new owner.
            player.realUuid = uuid;
            player.identityState = 'verified';
            store.byUuid.set(uuid, player);
        }
        if (isAccountName(patch.realIGN) && patch.realIGN !== player.realIGN) {
            const oldKey = String(player.realIGN).toLowerCase();
            if (store.byReal.get(oldKey) === player) store.byReal.delete(oldKey);
            player.realIGN = patch.realIGN;
            for (const event of player.events) event.realIGN = player.realIGN;
            store.byReal.set(String(player.realIGN).toLowerCase(), player);
        }
        if (!player.realUuid && patch.identityState) player.identityState = patch.identityState;
        if (Number.isFinite(patch.identityRetryAt)) player.identityRetryAt = patch.identityRetryAt;
        else if (uuid) delete player.identityRetryAt;
        identityVersions.set(player, version + 1);
        store.updatePlayer(player, previousKey);
        if (patch.identityRetryAt !== undefined && !uuid && patch.identityState !== 'missing') {
            dirty = true;
            denickHistoryFileCache.set(store);
            scheduleSave();
        } else {
            for (const nick of player.nicks) changed(store, nick, before.get(nick), 'identity');
        }
        return true;
    }
    function observeAccountProfile(uuid, profile) {
        uuid = realAccountUuid(uuid);
        if (!uuid || realAccountUuid(profile?.uuid) !== uuid || !isAccountName(profile?.displayname)) return;
        const store = loadDenickHistoryStore();
        const named = store.byReal.get(String(profile.displayname).toLowerCase());
        const player = store.byUuid.get(uuid) || (named && !named.realUuid && named.identityState !== 'missing' ? named : null);
        if (player && (!player.realUuid || player.realIGN !== profile.displayname)) {
            updateIdentity(player, { realUuid: uuid, realIGN: profile.displayname });
        }
    }
    function persist() {
        if (inFlight) return inFlight;
        if (!dirty) return Promise.resolve();
        const players = denickHistoryFileCache.value.players.slice()
            .sort((a, b) => String(a.realIGN).localeCompare(String(b.realIGN)));
        dirty = false;
        // postMessage clones once per batch. The acknowledgement identifies the
        // exact publication, even if more mappings arrive while it is writing.
        const writing = new Promise((resolve, reject) => {
            try {
                writeJsonOffThread(historyFile, players, 'DenickHistory', (error, publication) => {
                    if (error) reject(new Error(String(error)));
                    else {
                        if (publication) denickHistoryFileCache.markWritten(publication);
                        else denickHistoryFileCache.invalidate();
                        resolve();
                    }
                }, { publication: true });
            } catch (error) { reject(error); }
        });
        inFlight = writing.catch(error => { dirty = true; throw error; }).finally(() => { inFlight = null; });
        inFlight.then(() => { if (dirty) scheduleSave(); }, () => {});
        return inFlight;
    }
    async function flush({ strict = false } = {}) {
        try {
            do {
                clearTimeout(saveTimer); saveTimer = null;
                await (inFlight || persist());
            } while (dirty);
        } catch (error) {
            if (strict) throw error;
            onError(error);
        }
    }
    function subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }
    return { loadDenickHistoryStore, findKnownDenickByNick, appendDenickHistory, removeDenickMapping, removeDenickMatches, denickHistoryFileCache,
        findPendingDenickByNick, identityVersion, updateIdentity, observeAccountProfile, flush, subscribe };
}

module.exports = { createDenickHistory, denickEventTimestamp, dedupeDenickEventsByNick, finalizeDenickPlayerEvents, normalizeDenickHistory };
