'use strict';

// Persistence for local session tracking (session_data.json).
//
// Follows the denick-history idiom: read through a JsonFileCache so a corrupt
// or missing file degrades to an empty store, write through the off-thread
// JSON writer on a debounce so a busy game never blocks the packet loop.
//
// Storage shape:
//   { version: 1, sessions: [ …oldest → newest… ] }
//
// Only the ACTIVE session carries full baseline/latest snapshots (~30KB of
// flat numbers). Finalizing a session collapses those to the computed delta
// and drops the snapshots, so the retained history stays small no matter how
// many sessions accumulate.

const { JsonFileCache } = require('../storage/json_file_cache.js');
const { readPublicationStamp } = require('../storage/filePublication.js');
const { diffSessionSnapshots, snapshotRegressed, gamePresent, SNAPSHOT_GAMES } = require('./sessionSnapshot.js');
const { hasCardStatMovement, pruneEmptyModeStats } = require('./cardStatsPolicy');
const { dedupeGameEvents, MAX_GAME_EVENTS } = require('./gameEvents.js');
const { RESULT_SOURCES } = require('./gameResult.js');
const { observedSessionDelta, archiveObservedGames, reconciliationBaseline } = require('./observedStats');
const { normalizeLocal, localModes, FIELDS, addVariant, settleGame } = require('./localStats');
const observation = raw => raw ? normalizeLocal({ current: raw }).current : null;
function normalizeLiveGame(raw) {
    const observed = observation(raw?.observed);
    return observed ? { mode: observed.mode, sessionKey: observed.key, startedAt: observed.startedAt,
        observed, baseSnapshot: raw.baseSnapshot || null, recordId: raw.recordId || null } : null;
}
function normalizeApiTotals(raw = {}) {
    const values = source => Object.fromEntries([...FIELDS,'assists','experience'].filter(field => Number.isFinite(source?.[field]))
        .map(field => [field, Math.max(0, source[field])]));
    return Object.fromEntries(['BEDWARS','SKYWARS','DUELS'].filter(mode => raw?.[mode]).map(mode => [mode, {
        throughSequence: Math.max(0, Number(raw[mode].throughSequence) || 0),
        values: values(raw[mode].values),
        afterArchive: values(raw[mode].afterArchive),
        candidate: raw[mode].candidate?.snapshot ? { at: Math.max(0,Number(raw[mode].candidate.at)||0),
            snapshot: reconciliationBaseline(raw[mode].candidate.snapshot) } : null,
        settled: raw[mode].settled === true,
        variants: Object.fromEntries(Object.entries(raw[mode].variants || {}).filter(([id]) => /^[a-z0-9_]{1,80}$/.test(id)).slice(0,128)
            .map(([id, entry]) => [id, { values: values(entry?.values), afterArchive: values(entry?.afterArchive) }]))
    }]));
}

const STORE_VERSION = 4;
// Ended sessions collapse to a small summary (snapshots dropped), so keeping
// a long history costs very little — roughly a few hundred bytes each.
const DEFAULT_MAX_SESSIONS = 50;
const DEFAULT_MAX_GAMES_PER_SESSION = 250;
const DEFAULT_SAVE_DELAY_MS = 2000;

function normalizeGameRecord(raw = {}) {
    const at = Number(raw.at) || 0;
    const status = ['verified', 'pending', 'unverified', 'local'].includes(raw.verificationStatus)
        ? raw.verificationStatus
        : 'verified';
    return {
        id: typeof raw.id === 'string' && raw.id ? raw.id : (at ? `g${at.toString(36)}` : null),
        sequence: Math.max(0, Number(raw.sequence) || 0),
        at,
        mode: typeof raw.mode === 'string' ? raw.mode : null,
        durationMs: Math.max(0, Number(raw.durationMs) || 0),
        result: typeof raw.result === 'string' ? raw.result : null,
        resultSource: RESULT_SOURCES.includes(raw.resultSource) ? raw.resultSource : null,
        opponents: Array.isArray(raw.opponents) ? raw.opponents.slice(0, 32).map(String) : [],
        teammates: Array.isArray(raw.teammates) ? raw.teammates.slice(0, 16).map(String) : [],
        roster: (Array.isArray(raw.roster) ? raw.roster : []).slice(0, 32).map(player => ({
            name: typeof player?.name === 'string' ? player.name : null,
            realName: typeof player?.realName === 'string' && /^[A-Za-z0-9_]{2,16}$/.test(player.realName)
                ? player.realName
                : null,
            display: typeof player?.display === 'string' ? player.display.replace(/[\r\n]/g, '').slice(0, 64) : null,
            nicked: Boolean(player?.nicked),
            uuid: typeof player?.uuid === 'string' ? player.uuid : null,
            team: typeof player?.team === 'string' ? player.team.slice(0, 24) : null,
            relation: ['self', 'teammate', 'opponent', 'unknown'].includes(player?.relation)
                ? player.relation
                : 'unknown'
        })).filter(player => player.name),
        metadata: raw.metadata && typeof raw.metadata === 'object' ? {
            serverId: typeof raw.metadata.serverId === 'string' ? raw.metadata.serverId.slice(0, 80) : null,
            map: typeof raw.metadata.map === 'string' ? raw.metadata.map.slice(0, 80) : null,
            variant: typeof raw.metadata.variant === 'string' ? raw.metadata.variant.slice(0, 80) : null,
            team: typeof raw.metadata.team === 'string' ? raw.metadata.team.slice(0, 24) : null,
            party: Array.isArray(raw.metadata.party) ? raw.metadata.party.slice(0, 16).map(String) : [],
            observedFromStart: raw.metadata.observedFromStart !== false,
            disconnected: Boolean(raw.metadata.disconnected)
        } : null,
        events: dedupeGameEvents(Array.isArray(raw.events) ? raw.events.slice(-MAX_GAME_EVENTS) : []),
        delta: raw.delta && typeof raw.delta === 'object' ? raw.delta : null,
        verificationStatus: status,
        localModes: Array.isArray(raw.localModes) ? raw.localModes : null,
        observation: observation(raw.observation),
        verificationAttempts: Math.max(0, Number(raw.verificationAttempts) || 0),
        verificationSettled: raw.verificationSettled === true || (raw.verificationSettled !== false && status === 'verified'),
        verificationCandidate: raw.verificationCandidate?.snapshot ? { at: Math.max(0,Number(raw.verificationCandidate.at)||0),
            snapshot: reconciliationBaseline(raw.verificationCandidate.snapshot) } : null,
        verificationRecoveryUntil: Math.max(0,Number(raw.verificationRecoveryUntil)||0),
        nextVerificationAt: Math.max(0, Number(raw.nextVerificationAt) || 0),
        lastVerificationAt: Math.max(0, Number(raw.lastVerificationAt) || 0),
        verificationBaseline: (status === 'pending' || raw.verificationSettled === false) && raw.verificationBaseline && typeof raw.verificationBaseline === 'object'
            ? reconciliationBaseline(raw.verificationBaseline)
            : null
    };
}

// Collapse a live session's snapshots into the stored summary shape.
function summarizeSession(session) {
    const delta = diffSessionSnapshots(session?.baseline, session?.latest);
    const summary = delta ? {
        stats: delta.stats,
        achievements: delta.achievements,
        spanMs: delta.spanMs,
        networkExp: delta.networkExp,
        karma: delta.karma
    } : session?.summary || null;
    return pruneEmptyModeStats(recoverSessionSummary(session, summary));
}

// Late API verification can arrive after the session snapshots were collapsed.
// Recover only missing game-mode summaries; never add to an existing total.
function recoverSessionSummary(session, summary = session?.summary || null) {
    const modeKeys = { BEDWARS: 'Bedwars', SKYWARS: 'SkyWars', DUELS: 'Duels' };
    const recovered = {};
    for (const game of session?.games || []) {
        const key = modeKeys[game.mode];
        if (!key || hasCardStatMovement(key, summary?.stats?.[key])) continue;
        const stats = game.delta?.stats?.[key];
        if (hasCardStatMovement(key, stats)) {
            const totals = recovered[key] ||= {};
            for (const [field, value] of Object.entries(stats)) {
                if (typeof value === 'number' && Number.isFinite(value)) totals[field] = (totals[field] || 0) + value;
            }
        } else if (['win', 'loss'].includes(game.result)) {
            const field = `${game.result === 'win' ? 'wins' : 'losses'}${key === 'Bedwars' ? '_bedwars' : ''}`;
            const totals = recovered[key] ||= {};
            totals[field] = (totals[field] || 0) + 1;
        }
    }
    return Object.keys(recovered).length ? { ...summary, stats: { ...summary?.stats, ...recovered } } : summary;
}

function sessionHasCardStats(session, summary = summarizeSession(session)) {
    if (session?.trackingSource === 'local') {
        const { localModes, FIELDS } = require('./localTracking');
        return sessionDeltaFor(session).modes.some(mode => FIELDS.some(field => Number.isFinite(mode[field]) && mode[field] > 0));
    }
    if (['Bedwars', 'SkyWars', 'Duels'].some(key => hasCardStatMovement(key, summary?.stats?.[key]))) return true;
    const observed = summary?.local ? summary : observedSessionDelta(session, summary);
    const { FIELDS } = require('./localStats');
    return Boolean(observed?.local && observed.modes?.some(mode => FIELDS
        .some(field => Number.isFinite(mode[field]) && mode[field] > 0)));
}

// For destructive cleanup, missing data is not evidence of zero. Ignore timing
// metadata and inspect only recorded stat deltas, never lifetime snapshots.
function sessionHasOnlyZeroStats(session, summary = summarizeSession(session)) {
    if (session?.trackingSource === 'local') {
        const { localModes, FIELDS } = require('./localTracking');
        const modes = localModes(session.localTracking);
        return modes.length > 0 && modes.every(mode => FIELDS.every(field => mode[field] === 0));
    }
    const games = session?.games || [];
    if (games.some(game => ['pending','unverified'].includes(game.verificationStatus))) return false;
    if (!summary?.stats || typeof summary.stats !== 'object') return false;
    const nonzero = value => typeof value === 'number' ? !Number.isFinite(value) || value !== 0
        : value && typeof value === 'object' ? Object.values(value).some(nonzero) : false;
    if (nonzero(summary.stats) || nonzero(summary.achievements) || nonzero(summary.networkExp) || nonzero(summary.karma)) return false;
    return games.every(game => !['win','loss'].includes(game.result) && game.delta?.stats &&
        !nonzero(game.delta.stats) && !nonzero(game.delta.achievements));
}

function hasPositiveStatGain(value) {
    if (value === null || value === undefined) return false;
    if (typeof value === 'number' || typeof value === 'string') {
        const numeric = Number(value);
        return Number.isFinite(numeric) && numeric > 0;
    }
    if (Array.isArray(value)) return value.some(hasPositiveStatGain);
    if (typeof value === 'object') return Object.values(value).some(hasPositiveStatGain);
    return false;
}

function sessionHasPositiveStatGain(session, summary = session?.summary || null) {
    if (hasPositiveStatGain(summary?.stats) || hasPositiveStatGain(summary?.achievements)) return true;
    return (Array.isArray(session?.games) ? session.games : []).some(game => (
        hasPositiveStatGain(game?.delta?.stats) || hasPositiveStatGain(game?.delta?.achievements)
    ));
}

// Empty starts and wholly unverified zero-stat attempts add no useful history.
// Pending games stay temporarily so their API retries can still recover a
// result or stat delta after the session itself has ended.
function shouldDiscardCompletedSession(session, summary = session?.summary || null) {
    if (!session.endedAt && session.liveGame) return false;
    if (session?.trackingSource === 'local') {
        if (sessionHasCardStats(session, summary)) return false;
        if (sessionHasOnlyZeroStats(session, summary)) return true;
        // Retain partial observations for diagnosis; they are hidden from cards.
        return !require('./localTracking').localModes(session.localTracking).length;
    }
    const games = Array.isArray(session?.games) ? session.games : [];
    if (sessionHasCardStats(session, recoverSessionSummary(session, summary))) return false;
    if (games.some(game => game?.verificationStatus === 'pending')) return false;
    if (!summary?.stats && games.some(game => game?.verificationStatus === 'unverified')) return false;
    if (!games.length) return true;
    return !sessionHasCardStats(session, recoverSessionSummary(session, summary));
}

// One delta shape for both live and closed sessions, so history rendering
// does not have to care which it is looking at.
function sessionDeltaFor(session) {
    if (!session) return null;
    if (session.trackingSource === 'local') return observedSessionDelta(session, {
        local: true, modes: require('./localTracking').localModes(session.localTracking),
        from: session.startedAt, to: session.endedAt || session.lastSeen,
        spanMs: Math.max(0, (session.endedAt || session.lastSeen) - session.startedAt),
        stats: {}, achievements: {}, root: { delta: { stats: {}, achievements: {} } }
    });
    if (session.summary) {
        const summary = recoverSessionSummary(session);
        const stats = summary.stats || {};
        const achievements = summary.achievements || {};
        return observedSessionDelta(session, {
            from: session.startedAt,
            to: session.endedAt || session.lastSeen,
            spanMs: Number(session.summary.spanMs) || 0,
            networkExp: Number(session.summary.networkExp) || 0,
            karma: Number(session.summary.karma) || 0,
            achievements,
            stats,
            root: { delta: { stats, achievements } }
        });
    }
    return observedSessionDelta(session, diffSessionSnapshots(session.baseline, session.latest));
}

function normalizeSession(raw = {}, maxGames = DEFAULT_MAX_GAMES_PER_SESSION) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' && raw.id ? raw.id : null;
    if (!id) return null;
    return {
        id,
        uuid: typeof raw.uuid === 'string' ? raw.uuid : null,
        name: typeof raw.name === 'string' ? raw.name : null,
        startedAt: Number(raw.startedAt) || 0,
        lastSeen: Number(raw.lastSeen) || Number(raw.startedAt) || 0,
        endedAt: Number(raw.endedAt) || 0,
        trackingSource: raw.trackingSource === 'local' ? 'local' : 'api',
        localTracking: raw.trackingSource === 'local' || raw.localTracking ? require('./localTracking').normalizeLocal(raw.localTracking) : null,
        liveGame: normalizeLiveGame(raw.liveGame),
        gameSequence: (Array.isArray(raw.games) ? raw.games : []).reduce((last, game, index) => Math.max(last, Number(game.sequence) || index + 1), Number(raw.gameSequence) || 0),
        apiTotals: normalizeApiTotals(raw.apiTotals),
        apiBoundaries: Object.fromEntries(['BEDWARS','SKYWARS','DUELS'].filter(mode=>raw.apiBoundaries?.[mode])
            .map(mode=>[mode,reconciliationBaseline(raw.apiBoundaries[mode])])),
        apiBaselines: Object.fromEntries(['BEDWARS','SKYWARS','DUELS'].filter(mode=>raw.apiBaselines?.[mode])
            .map(mode=>[mode,reconciliationBaseline(raw.apiBaselines[mode])])),
        reconciliationBaseline: raw.reconciliationBaseline || null,
        baseline: raw.baseline && typeof raw.baseline === 'object' ? raw.baseline : null,
        latest: raw.latest && typeof raw.latest === 'object' ? raw.latest : null,
        summary: raw.summary && typeof raw.summary === 'object' ? raw.summary : null,
        games: (Array.isArray(raw.games) ? raw.games : [])
            .map((game, index) => normalizeGameRecord({ ...game, sequence: game.sequence || index + 1 }))
            .filter(game => game.at > 0)
            .slice(-maxGames)
    };
}

function normalizeStore(raw, maxSessions, maxGames) {
    const rows = Array.isArray(raw?.sessions) ? raw.sessions : (Array.isArray(raw) ? raw : []);
    let sessions = rows
        .map(row => normalizeSession(row, maxGames))
        .filter(session => Boolean(session) && (!session.endedAt || !shouldDiscardCompletedSession(session, session.summary)))
        .sort((a, b) => a.startedAt - b.startedAt);
    if (Number.isFinite(maxSessions) && maxSessions > 0) {
        // Retention belongs to each account, so playing on one never prunes another.
        const counts = new Map();
        sessions = sessions.slice().reverse().filter(session => {
            const key = String(session.uuid || session.name || '').replace(/-/g, '').toLowerCase();
            const count = (counts.get(key) || 0) + 1;
            counts.set(key, count);
            return count <= maxSessions;
        }).reverse();
    }
    return { version: STORE_VERSION, sessions };
}

function createSessionStore({
    sessionFile,
    writeJsonOffThread,
    writeSessionSnapshot,
    projectSessionHistory,
    readSessionBatch,
    now = Date.now,
    maxSessions = DEFAULT_MAX_SESSIONS,
    maxGamesPerSession = DEFAULT_MAX_GAMES_PER_SESSION,
    getMaxSessions = null,
    saveDelayMs = DEFAULT_SAVE_DELAY_MS,
    logger = console
} = {}) {
    if (!sessionFile) throw new Error('createSessionStore requires sessionFile');
    if (typeof writeJsonOffThread !== 'function') {
        throw new Error('createSessionStore requires writeJsonOffThread');
    }

    const cache = new JsonFileCache(sessionFile, {
        fallback: () => ({ version: STORE_VERSION, sessions: [] }),
        checkIntervalMs: 1000,
        publicationAware: true,
        transform: raw => normalizeStore(raw, maxSessionCount(), maxGamesPerSession)
    });

    let saveTimer = null;
    let dirty = false;
    let pendingWrite = null;
    let persistenceFailure = null;
    let lastPublication = null;
    let persistedRevision = 0;
    let sequence = 0;
    let gameSequence = 0;
    const transientSessions = new Map();
    // Bumped by every commit and every reload of the file, so a reader can
    // tell whether anything it built from the store is still current.
    let revision = 0;
    let loadedStore = null;
    // The writer starts from the same disk publication. Thereafter it receives
    // only changed rows and their order, including changes made before a save.
    let mirrorSource = null;
    let sessionKeys = new WeakMap();
    let nextSessionKey = 0;
    const changedSessions = new Set();
    let refreshing = null;
    let loadingStopped = false;
    let loadedSessionLimit = null;

    function sessionKey(session) {
        let key = sessionKeys.get(session);
        if (key === undefined) {
            key = nextSessionKey++;
            sessionKeys.set(session, key);
        }
        return key;
    }

    function workerSnapshot(store) {
        const keys = store.sessions.map(sessionKey);
        const retained = new Set(keys);
        const changes = [];
        for (const session of changedSessions) {
            const key = sessionKey(session);
            if (retained.has(key)) changes.push([key, session]);
        }
        return { source: mirrorSource, keys, changes };
    }

    function maxSessionCount() {
        const dynamic = typeof getMaxSessions === 'function' ? Number(getMaxSessions()) : NaN;
        const value = Number.isFinite(dynamic) ? dynamic : Number(maxSessions);
        if (value === 0) return Number.POSITIVE_INFINITY;
        return Math.max(1, Math.min(1000, Math.round(value) || DEFAULT_MAX_SESSIONS));
    }

    function refreshFromDisk() {
        if (!readSessionBatch || loadingStopped || dirty || pendingWrite) return;
        if (refreshing) return refreshing;
        if (cache.hasValue && Date.now() < cache.nextCheckAt) return;
        cache.nextCheckAt = Date.now() + cache.checkIntervalMs;
        let stamp;
        try {
            stamp = readPublicationStamp(sessionFile);
        } catch (error) {
            if (!cache.hasValue) cache.set(cache.fallback());
            logger.error?.('[Session] Could not check history:', error.message);
            return;
        }
        if (cache.hasValue && (stamp === cache.stamp || stamp === cache.failedStamp)) return;
        if (stamp === 'missing') {
            cache.set(cache.fallback(), { stamp });
            return;
        }

        const source = { stamp, maxSessions: maxSessionCount(), maxGames: maxGamesPerSession };
        const acceptedRevision = revision;
        const canAdopt = () => !loadingStopped && !dirty && !pendingWrite && acceptedRevision === revision;
        refreshing = (async () => {
            const sessions = [];
            let cursor = { index: 0, offset: 0 };
            while (cursor && canAdopt()) {
                const { batch, next } = await readSessionBatch(sessionFile, source, cursor);
                for (const { session, games } of batch) {
                    if (session) sessions.push({ ...session, games });
                    else sessions.at(-1).games.push(...games);
                }
                cursor = next;
            }
            if (!cursor && canAdopt() && readPublicationStamp(sessionFile) === stamp) {
                loadedSessionLimit = source.maxSessions;
                cache.set({ version: STORE_VERSION, sessions }, { stamp });
            } else if (!cache.hasValue && !loadingStopped) {
                cache.set(cache.fallback());
                cache.nextCheckAt = 0;
            }
        })().catch(error => {
            if (loadingStopped) return;
            if (!cache.hasValue) cache.set(cache.fallback());
            cache.failedStamp = stamp;
            logger.error?.('[Session] Could not load history:', error.message);
        }).finally(() => { refreshing = null; });
        return refreshing;
    }

    function load() {
        // Dirty memory owns accepted mutations. A published older snapshot is
        // not an external edit allowed to replace them. Resume disk reloads
        // once the accepted generation and its acknowledgement have settled.
        if (readSessionBatch) refreshFromDisk();
        const useCachedValue = readSessionBatch || ((dirty || pendingWrite) && cache.hasValue);
        const store = useCachedValue ? cache.value : cache.get();
        if (store !== loadedStore) {
            loadedStore = store;
            revision += 1;
            lastPublication = null;
            if (writeSessionSnapshot) {
                sessionKeys = new WeakMap();
                nextSessionKey = 0;
                changedSessions.clear();
                store.sessions.forEach(sessionKey);
                mirrorSource = {
                    generation: revision,
                    stamp: cache.stamp,
                    maxSessions: loadedSessionLimit ?? maxSessionCount(),
                    maxGames: maxGamesPerSession
                };
                for (const session of transientSessions.values()) changedSessions.add(session);
            }
        }
        if (!transientSessions.size) return store;
        // An atomic write changes the cache stamp. Reloading the smaller disk
        // history must not lose live baselines deliberately held only in memory.
        const ids = new Set(store.sessions.map(session => session.id));
        for (const session of transientSessions.values()) {
            if (!ids.has(session.id)) store.sessions.push(session);
        }
        return store;
    }

    async function flush({ strict = false, onlyPending = false } = {}) {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        try {
            // Serialize this owner's publications, including callbacks. This
            // also lets a shutdown flush join an older write before queueing
            // the latest accepted generation, BEFORE jsonWriter seals admission.
            while (pendingWrite) await pendingWrite;
            if (persistenceFailure) throw persistenceFailure;
            if (onlyPending && !dirty) return;
            const store = load();
            if (dirty && !cache.isCurrentPublication()) {
                throw new Error('Session history changed externally while local changes were pending. Save refused; local changes remain only in memory.');
            }
            const acceptedRevision = revision;
            const sentChanges = writeSessionSnapshot ? Array.from(changedSessions) : [];
            let complete;
            const operation = new Promise(resolve => { complete = resolve; });
            pendingWrite = operation;
            dirty = false;
            let acknowledged = false;
            const acknowledge = (error, publication, transientKeys) => {
                if (acknowledged) return;
                acknowledged = true;
                try {
                    if (error) throw new Error('Session history persistence failed.');
                    cache.markWritten(publication);
                    if (transientKeys) {
                        const omitted = new Set(transientKeys);
                        transientSessions.clear();
                        for (const session of store.sessions) {
                            if (!session.endedAt && omitted.has(sessionKey(session))) {
                                transientSessions.set(session.id, session);
                            }
                        }
                    }
                    lastPublication = publication;
                    persistedRevision = acceptedRevision;
                } catch (error) {
                    persistenceFailure ||= error;
                    dirty = true;
                }
                if (pendingWrite === operation) pendingWrite = null;
                complete();
            };
            try {
                if (writeSessionSnapshot) {
                    writeSessionSnapshot(sessionFile, workerSnapshot(store), cache.stamp, acknowledge);
                } else {
                    const { sessions, transient } = prepareSessionPublication(store.sessions);
                    transientSessions.clear();
                    for (const session of transient) transientSessions.set(session.id, session);
                    writeJsonOffThread(sessionFile, { ...store, sessions }, 'SessionStore', acknowledge, { publication: true });
                }
                for (const session of sentChanges) changedSessions.delete(session);
            } catch (error) { acknowledge(error); }
            await operation;
            if (pendingWrite === operation) pendingWrite = null;
            if (persistenceFailure) throw persistenceFailure;
        } catch (error) {
            persistenceFailure ||= error;
            logger.error?.('[Session] Failed to queue save:', error?.message || error);
            if (strict) throw error;
        }
    }

    function verifyPersistence() {
        if (persistenceFailure) throw persistenceFailure;
        if (dirty || pendingWrite || (lastPublication && persistedRevision !== revision)) {
            throw new Error('Session history has unpersisted accepted changes.');
        }
        if (lastPublication && !cache.isCurrentPublication(lastPublication.stamp)) {
            throw new Error('Session history changed after its final publication. Shutdown cannot acknowledge persistence.');
        }
    }

    function scheduleSave() {
        if (saveDelayMs <= 0) return flush();
        if (saveTimer) return;
        saveTimer = setTimeout(() => {
            saveTimer = null;
            flush();
        }, saveDelayMs);
        if (typeof saveTimer.unref === 'function') saveTimer.unref();
    }

    function commit(store, changed) {
        if (writeSessionSnapshot && changed) changedSessions.add(changed);
        dirty = true;
        const limit = maxSessionCount();
        if (Number.isFinite(limit)) {
            const counts = new Map();
            store.sessions = store.sessions.slice().reverse().filter(session => {
                const key = String(session.uuid || session.name || '').replace(/-/g, '').toLowerCase();
                const count = (counts.get(key) || 0) + 1;
                counts.set(key, count);
                return count <= limit;
            }).reverse();
        }
        const retainedIds = new Set(store.sessions.map(session => session.id));
        for (const id of transientSessions.keys()) if (!retainedIds.has(id)) transientSessions.delete(id);
        cache.set(store);
        loadedStore = store;
        revision += 1;
        scheduleSave();
        return store;
    }

    function nextSessionId(timestamp) {
        sequence += 1;
        return `s${timestamp.toString(36)}${sequence.toString(36)}`;
    }

    function nextGameId(timestamp) {
        gameSequence += 1;
        return `g${timestamp.toString(36)}${gameSequence.toString(36)}`;
    }

    function findSession(sessionId) {
        return load().sessions.find(session => session.id === sessionId) || null;
    }

    // Most recent session for this account that is still open and was touched
    // within `resumeWindowMs`. Anything older is left closed so a new play
    // session starts from a fresh baseline.
    function findResumableSession(uuid, resumeWindowMs) {
        if (!uuid) return null;
        const cutoff = now() - Math.max(0, Number(resumeWindowMs) || 0);
        const candidates = load().sessions.filter(session => (
            session.uuid === uuid
            && !session.endedAt
            && session.lastSeen >= cutoff
            && (session.baseline || session.trackingSource === 'local')
        ));
        return candidates.length ? candidates[candidates.length - 1] : null;
    }

    function startSession(snapshot, { name = null } = {}) {
        const store = load();
        const at = Number(snapshot?.at) || now();
        const session = {
            id: nextSessionId(at),
            uuid: snapshot?.uuid || null,
            name: name || snapshot?.name || null,
            startedAt: at,
            lastSeen: at,
            endedAt: 0,
            trackingSource: snapshot?.trackingSource === 'local' ? 'local' : 'api',
            localTracking: snapshot?.trackingSource === 'local' ? require('./localTracking').normalizeLocal() : null,
            baseline: snapshot || null,
            latest: snapshot || null,
            summary: null,
            liveGame: null,
            gameSequence: 0,
            apiTotals: {},
            apiBoundaries: {},
            apiBaselines: {},
            reconciliationBaseline: reconciliationBaseline(snapshot),
            games: []
        };
        store.sessions.push(session);
        commit(store, session);
        return session;
    }

    function updateLatest(sessionId, snapshot) {
        const store = load();
        const session = store.sessions.find(item => item.id === sessionId);
        if (!session) return null;
        session.latest = snapshot || session.latest;
        session.lastSeen = Number(snapshot?.at) || now();
        if (snapshot?.name) session.name = snapshot.name;
        commit(store, session);
        return session;
    }

    // The account-owned row exists before its first network response. Attach
    // that response without resetting games or observations saved meanwhile.
    function initializeBaseline(sessionId, snapshot) {
        const data = load(), session = data.sessions.find(item => item.id === sessionId);
        if (!session || session.endedAt || snapshot?.uuid !== session.uuid
            || SNAPSHOT_GAMES.some(game => gamePresent(session.baseline,game))) return null;
        session.baseline = snapshot;
        session.latest = snapshot;
        session.reconciliationBaseline = reconciliationBaseline(snapshot);
        session.lastSeen = Math.max(session.lastSeen, Number(snapshot.at) || now());
        commit(data, session); return session;
    }

    function updateLocalTracking(sessionId, tracking, at = now()) {
        const store = load(), session = store.sessions.find(item => item.id === sessionId);
        if (!session || session.endedAt || session.trackingSource !== 'local') return null;
        session.localTracking = require('./localTracking').normalizeLocal(tracking);
        session.lastSeen = Math.max(session.lastSeen, Number(at) || now());
        commit(store, session);
        return session;
    }

    function updateLiveGame(sessionId, game) {
        const data = load(), session = data.sessions.find(item => item.id === sessionId);
        if (!session || session.endedAt) return null;
        session.liveGame = normalizeLiveGame(game);
        session.lastSeen = Math.max(session.lastSeen, now());
        commit(data, session); return session;
    }

    function updateApiTotals(sessionId, totals) {
        const data = load(), session = data.sessions.find(item => item.id === sessionId);
        if (!session) return null;
        session.apiTotals = normalizeApiTotals({ ...session.apiTotals, ...totals });
        commit(data, session); return session;
    }

    function updateApiBoundary(sessionId, mode, snapshot) {
        const data = load(), session = data.sessions.find(item=>item.id===sessionId);
        if (!session || !['BEDWARS','SKYWARS','DUELS'].includes(mode) || snapshot?.uuid!==session.uuid) return null;
        session.apiBoundaries ||= {};
        session.apiBoundaries[mode] = reconciliationBaseline(snapshot);
        const key={BEDWARS:'Bedwars',SKYWARS:'SkyWars',DUELS:'Duels'}[mode];
        if (!gamePresent(session.reconciliationBaseline||session.baseline,key) && gamePresent(snapshot,key)) {
            session.apiBaselines ||= {};
            session.apiBaselines[mode] ||= reconciliationBaseline(snapshot);
        }
        commit(data, session); return session;
    }

    function updateGameObservation(sessionId, gameId, observed, events = []) {
        const session = findSession(sessionId), previous = session?.games.find(game => game.id === gameId);
        if (!previous) return null;
        const game = observation(observed);
        const one = { totals: { [game.mode]: game.counts }, variants: {} }; addVariant(one, game);
        const modes = localModes(one);
        if (session.trackingSource === 'local') {
            const local = normalizeLocal(session.localTracking), before = previous.localModes?.find(mode => mode.mode === game.mode);
            const targets = [local.totals[game.mode], local.variants[game.mode]?.[game.variant.id]?.counts].filter(Boolean);
            for (const target of targets) for (const field of FIELDS) {
                target[field].value = Math.max(0, target[field].value + game.counts[field].value - (Number(before?.[field]) || 0));
                target[field].observed ||= game.counts[field].observed;
                target[field].available &&= game.counts[field].available;
            }
            // A tail can arrive just after a session closes; preserve its totals
            // through the same persisted local aggregate rather than reopening it.
            session.localTracking = local;
        }
        return updateGame(sessionId, gameId, { observation: game, localModes: modes,
            events: events.length ? [...previous.events, ...events] : previous.events });
    }

    // Re-baseline in place: used when a snapshot regresses (account switch,
    // stale baseline). Keeps the session row but restarts its arithmetic.
    function rebaseline(sessionId, snapshot) {
        const store = load();
        const session = store.sessions.find(item => item.id === sessionId);
        if (!session) return null;
        const observed = session.localTracking || session.liveGame || session.games.some(game => game.localModes?.length || game.observation);
        // A stale/partial response is not permission to erase accepted history.
        // The connected-account fence remains owned by the tracker.
        if (observed && snapshotRegressed(session.baseline, snapshot)) return session;
        session.baseline = snapshot || null;
        session.latest = snapshot || null;
        session.apiTotals = {};
        session.apiBoundaries = {};
        session.apiBaselines = {};
        session.reconciliationBaseline = null;
        if (!observed) {
            session.startedAt = Number(snapshot?.at) || now();
            session.games = [];
        }
        session.lastSeen = Math.max(session.lastSeen, Number(snapshot?.at) || now());
        commit(store, session);
        return session;
    }

    function appendGame(sessionId, record) {
        const store = load();
        const session = store.sessions.find(item => item.id === sessionId);
        if (!session) return null;
        const at = Number(record?.at) || now();
        const game = normalizeGameRecord({ ...record, id: record?.id || nextGameId(at), at, sequence: (session.gameSequence || 0) + 1 });
        session.gameSequence = game.sequence;
        session.games.push(game);
        if (session.games.length > maxGamesPerSession) archiveObservedGames(session, session.games.slice(0, -maxGamesPerSession));
        session.games = session.games.slice(-maxGamesPerSession);
        session.lastSeen = Math.max(session.lastSeen, game.at);
        commit(store, session);
        return game;
    }

    function updateGame(sessionId, gameId, patch = {}) {
        const store = load();
        const session = store.sessions.find(item => item.id === sessionId);
        if (!session) return null;
        const index = session.games.findIndex(game => game.id === gameId);
        if (index < 0) return null;
        const updated = normalizeGameRecord({ ...session.games[index], ...patch, id: gameId });
        session.games[index] = updated;
        if (updated.at) session.lastSeen = Math.max(session.lastSeen, updated.at);
        if (session.endedAt && shouldDiscardCompletedSession(session, session.summary)) {
            store.sessions = store.sessions.filter(item => item.id !== sessionId);
        }
        commit(store, session);
        return updated;
    }

    function getPendingGames({ includeRecovery = false } = {}) {
        const pending = [];
        load().sessions.forEach((session) => {
            session.games.forEach((game) => {
                if (game.verificationStatus === 'pending' || (includeRecovery && game.verificationSettled===false
                    && game.verificationBaseline && game.verificationRecoveryUntil>now())) pending.push({ session, game });
            });
        });
        return pending.sort((a, b) => a.game.nextVerificationAt - b.game.nextVerificationAt || a.game.at - b.game.at);
    }

    function settleLiveGame(session) {
        const live = session.liveGame;
        if (!live?.observed) return;
        const game = observation(live.observed);
        game.leftAt ||= session.lastSeen;
        game.endedAt ||= game.leftAt;
        settleGame(game);
        game.unresolved = []; game.recent = [];
        const one = { totals: { [game.mode]: game.counts }, variants: {} }; addVariant(one, game);
        const previous = session.games.find(record => record.id === live.recordId);
        session.liveGame = null;
        const patch = { mode: game.mode, at: game.endedAt, durationMs: Math.max(0, game.endedAt - game.startedAt),
            result: game.result, metadata: { ...previous?.metadata, variant: game.variant.unknown ? null : game.variant.label,
                observedFromStart: game.observedFromStart, disconnected: true },
            observation: game, localModes: localModes(one), verificationStatus: previous?.verificationStatus || 'unverified' };
        if (previous) updateGame(session.id, previous.id, patch);
        else appendGame(session.id, patch);
    }

    // Close a session and collapse its snapshots to the computed delta. This
    // is what makes long history cheap: the two ~30KB snapshots go away and
    // only the (sparse) delta survives.
    function endSession(sessionId, { endedAt = null } = {}) {
        const store = load();
        const session = store.sessions.find(item => item.id === sessionId);
        if (!session) return null;
        settleLiveGame(session);
        const summary = summarizeSession(session);
        if (shouldDiscardCompletedSession(session, summary)) {
            store.sessions = store.sessions.filter(item => item.id !== sessionId);
            commit(store);
            return null;
        }
        session.summary = summary;
        session.endedAt = Number(endedAt) || now();
        session.liveGame = null;
        session.baseline = null;
        session.latest = null;
        commit(store, session);
        return session;
    }

    // Close every other open session for this account. Called when a fresh
    // session starts, so abandoned sessions (past the resume window) don't sit
    // open forever holding their snapshots and polluting the history list.
    function closeStaleSessions(uuid, exceptId = null) {
        if (!uuid) return 0;
        const store = load();
        const stale = store.sessions.filter(session => (
            session.uuid === uuid && !session.endedAt && session.id !== exceptId
        ));
        if (!stale.length) return 0;
        const stamp = now();
        const discarded = new Set();
        stale.forEach((session) => {
            settleLiveGame(session);
            const summary = summarizeSession(session);
            if (shouldDiscardCompletedSession(session, summary)) {
                discarded.add(session.id);
                return;
            }
            session.summary = summary;
            // Credit the close to when it was last seen, not to now — the
            // session really ended whenever the player stopped playing.
            session.endedAt = session.lastSeen || stamp;
            session.baseline = null;
            session.latest = null;
            if (writeSessionSnapshot) changedSessions.add(session);
        });
        if (discarded.size) store.sessions = store.sessions.filter(session => !discarded.has(session.id));
        commit(store);
        return stale.length;
    }

    function closeExpiredSessions(maxInactiveMs, uuid = null) {
        const windowMs = Math.max(0, Number(maxInactiveMs) || 0);
        if (!windowMs) return 0;
        const cutoff = now() - windowMs;
        const store = load();
        const expired = store.sessions.filter(session => (
            !session.endedAt
            && session.lastSeen > 0
            && session.lastSeen <= cutoff
            && (!uuid || session.uuid === uuid)
        ));
        if (!expired.length) return 0;
        const discarded = new Set();
        expired.forEach((session) => {
            settleLiveGame(session);
            const summary = summarizeSession(session);
            if (shouldDiscardCompletedSession(session, summary)) {
                discarded.add(session.id);
                return;
            }
            session.summary = summary;
            session.endedAt = session.lastSeen;
            session.baseline = null;
            session.latest = null;
            if (writeSessionSnapshot) changedSessions.add(session);
        });
        if (discarded.size) store.sessions = store.sessions.filter(session => !discarded.has(session.id));
        commit(store);
        return expired.length;
    }

    // Newest first. Every entry carries a usable delta whether it is the live
    // session (computed from snapshots) or a closed one (stored summary).
    function getHistory(uuid = null) {
        return sessionHistoryEntries(getSessions(uuid));
    }

    function getWorkerHistory(options) {
        const store = load();
        return projectSessionHistory(sessionFile, workerSnapshot(store), revision, options);
    }

    function getSessions(uuid = null) {
        const sessions = load().sessions;
        return uuid ? sessions.filter(session => session.uuid === uuid) : sessions.slice();
    }

    function getLastGame(uuid = null) {
        const sessions = getSessions(uuid);
        for (let index = sessions.length - 1; index >= 0; index -= 1) {
            const games = sessions[index].games;
            if (games.length) return games[games.length - 1];
        }
        return null;
    }

    function removeSession(sessionId, { allowActive = false, account = null } = {}) {
        const id = String(sessionId || '').trim();
        if (!id) return { removed: false, reason: 'invalid' };
        const store = load();
        const index = store.sessions.findIndex(session => session.id === id);
        if (index < 0) return { removed: false, reason: 'not_found' };
        if (account && !require('../accounts/launcherAccounts').sessionBelongsToAccount(store.sessions[index], account)) return { removed: false, reason: 'not_found' };
        if (!allowActive && !store.sessions[index].endedAt) {
            return { removed: false, reason: 'active', session: store.sessions[index] };
        }
        const [session] = store.sessions.splice(index, 1);
        commit(store);
        return { removed: true, session, remaining: store.sessions.length };
    }

    function clear(uuid = null) {
        const store = load();
        store.sessions = uuid ? store.sessions.filter(session => session.uuid !== uuid) : [];
        commit(store);
        return store.sessions.length;
    }

    function getRevision() {
        load();
        return revision;
    }

    return {
        load,
        revision: getRevision,
        flush,
        verifyPersistence,
        findSession,
        findResumableSession,
        startSession,
        updateLatest,
        initializeBaseline,
        updateLocalTracking,
        updateLiveGame,
        updateGameObservation,
        updateApiTotals,
        updateApiBoundary,
        settleLiveGame: sessionId => { const session = findSession(sessionId); if (session) settleLiveGame(session); },
        rebaseline,
        appendGame,
        updateGame,
        getPendingGames,
        endSession,
        closeStaleSessions,
        closeExpiredSessions,
        getHistory,
        getWorkerHistory,
        refreshFromDisk,
        stopLoading: () => { loadingStopped = true; },
        getSessions,
        getLastGame,
        removeSession,
        clear,
        cache
    };
}

function sessionHistoryEntries(sessions) {
    return sessions.slice()
        .sort((a, b) => b.startedAt - a.startedAt)
        .map(session => ({ session, delta: sessionDeltaFor(session), active: !session.endedAt }))
        .filter(entry => Boolean(entry.delta));
}

function prepareSessionPublication(rows) {
    const sessions = rows.filter(session => !shouldDiscardCompletedSession(session, summarizeSession(session)));
    const persistedIds = new Set(sessions.map(session => session.id));
    // Keep empty live starts in memory. Pending API verification is durable.
    const transient = rows.filter(session => !session.endedAt && !persistedIds.has(session.id));
    return { sessions, transient };
}

module.exports = {
    sessionHasOnlyZeroStats,
    createSessionStore,
    normalizeStore,
    normalizeSession,
    normalizeGameRecord,
    summarizeSession,
    recoverSessionSummary,
    sessionHasCardStats,
    sessionDeltaFor,
    sessionHistoryEntries,
    prepareSessionPublication,
    hasPositiveStatGain,
    sessionHasPositiveStatGain,
    shouldDiscardCompletedSession,
    STORE_VERSION,
    DEFAULT_MAX_SESSIONS,
    DEFAULT_MAX_GAMES_PER_SESSION,
    DEFAULT_SAVE_DELAY_MS
};
