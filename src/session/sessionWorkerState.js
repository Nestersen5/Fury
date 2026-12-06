'use strict';

const fs = require('node:fs');
const { readPublicationStamp } = require('../storage/filePublication');
const { normalizeStore, sessionHistoryEntries, prepareSessionPublication, STORE_VERSION } = require('./sessionStore');
const { createLauncherSessionHistoryCache } = require('./launcherSessionHistory');

function readStore(filePath, { stamp, maxSessions, maxGames }) {
    if (stamp === null) return normalizeStore(null, maxSessions, maxGames);
    if (readPublicationStamp(filePath) !== stamp) throw new Error('Session history changed before it could be read.');
    const raw = stamp === 'missing' ? null : JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (readPublicationStamp(filePath) !== stamp) throw new Error('Session history changed while it was being read.');
    return normalizeStore(raw, maxSessions, maxGames);
}

function createSessionWorkerState(filePath) {
    let generation = null;
    let rows = new Map();
    let loaded = null;
    const history = createLauncherSessionHistoryCache();

    function matches(source) {
        return loaded?.source.stamp === source.stamp && loaded.source.maxSessions === source.maxSessions
            && loaded.source.maxGames === source.maxGames;
    }

    function readBatch(source, { index, offset }) {
        if (!matches(source)) loaded = { source, store: readStore(filePath, source) };
        const { sessions } = loaded.store;
        const batch = [];
        // A single long session can hold hundreds of games. Yield at the
        // caller between replies and cap the games carried by each reply.
        let remaining = 16;
        while (remaining > 1 && index < sessions.length) {
            const { games, ...session } = sessions[index];
            const part = games.slice(offset, offset + remaining - 1);
            batch.push({ session: offset === 0 ? session : null, games: part });
            remaining -= part.length + 1;
            offset += part.length;
            if (offset === games.length) {
                index += 1;
                offset = 0;
            }
        }
        return { batch, next: index < sessions.length ? { index, offset } : null };
    }

    function apply({ source, keys, changes }) {
        if (generation !== source.generation) {
            const { sessions } = matches(source) ? loaded.store : readStore(filePath, source);
            rows = new Map(sessions.map((session, key) => [key, session]));
            loaded = null;
            generation = source.generation;
        }
        for (const [key, session] of changes) rows.set(key, session);
        const ordered = keys.map(key => {
            const session = rows.get(key);
            if (!session) throw new Error('Session worker snapshot is incomplete.');
            return [key, session];
        });
        rows = new Map(ordered);
        return ordered;
    }

    function publication(snapshot) {
        const ordered = apply(snapshot);
        const { sessions, transient } = prepareSessionPublication(ordered.map(([, session]) => session));
        const omitted = new Set(transient);
        const transientKeys = ordered.filter(([, session]) => omitted.has(session)).map(([key]) => key);
        return { value: { version: STORE_VERSION, sessions }, transientKeys };
    }

    function project(snapshot, revision, options) {
        const ordered = apply(snapshot);
        const result = history.get({
            revision: () => revision,
            getHistory: () => sessionHistoryEntries(ordered.map(([, session]) => session))
        }, options);
        if (!result.history) return result;
        const json = JSON.stringify(result.history);
        const bytes = new TextEncoder().encode(json);
        return { revision: result.revision, historyBytes: bytes.buffer };
    }

    return { publication, project, readBatch };
}

module.exports = { createSessionWorkerState };
