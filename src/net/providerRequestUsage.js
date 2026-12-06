'use strict';

const WINDOW_MS = 5 * 60 * 1000;
const COMPLETED_WINDOWS = 6;
const ARCHIVE_DELAY_MS = 15000;
const COSMETIC_USAGE_HEADER = 'x-fury-aurora-request-times';
const PROVIDER_HOSTS = new Map([
    ['api.hypixel.net', 'hypixel'],
    ['api.urchin.gg', 'urchin'],
    ['api.bordic.xyz', 'aurora'],
    ['bordic.xyz', 'aurora'],
    ['api.khadow.lol', 'khadow'],
    ['mcstats.mutebefehl.de', 'mcstats']
]);

function createProviderRequestUsage(now = Date.now, appendWindows = null) {
    const startedAt = now();
    const windows = new Map();
    let archiveIndex = 0, closed = false, timer, archiveWrite;
    const windowIndex = at => Math.max(0, Math.floor((at - startedAt) / WINDOW_MS));
    const countsFor = index => ({
        hypixel: 0, urchin: 0, aurora: 0, khadow: 0, mcstats: 0, ...windows.get(index)
    });

    function archiveThrough(at, includePartial) {
        const rows = [];
        for (let start = startedAt + archiveIndex * WINDOW_MS; start < at; start += WINDOW_MS) {
            if (!includePartial && start + WINDOW_MS > at) break;
            const end = Math.min(start + WINDOW_MS, at);
            rows.push({ start, end, complete: end - start === WINDOW_MS, counts: countsFor(archiveIndex++) });
        }
        if (rows.length) archiveWrite = appendWindows(rows);
        return archiveWrite;
    }

    function scheduleArchive() {
        // The local cosmetic service can report an Aurora request with its
        // response up to one proxy request timeout after the window ends.
        const next = startedAt + (archiveIndex + 1) * WINDOW_MS + ARCHIVE_DELAY_MS;
        timer = setTimeout(() => {
            archiveThrough(now() - ARCHIVE_DELAY_MS, false);
            scheduleArchive();
        }, Math.max(1000, next - now()));
        timer.unref();
    }
    if (appendWindows) scheduleArchive();

    return {
        record(provider, at = now()) {
            const currentTime = now();
            if (closed || !Number.isFinite(at) || at < startedAt || at > currentTime) return;
            const current = windowIndex(currentTime);
            const index = windowIndex(at);
            const retainFrom = appendWindows ? Math.min(archiveIndex, current - COMPLETED_WINDOWS) : current - COMPLETED_WINDOWS;
            for (const key of windows.keys()) if (key < retainFrom) windows.delete(key);
            if (index < retainFrom || (appendWindows && index < archiveIndex)) return;
            const counts = windows.get(index) || {};
            counts[provider] = (counts[provider] || 0) + 1;
            windows.set(index, counts);
        },
        close() {
            if (closed) return archiveWrite;
            closed = true;
            clearTimeout(timer);
            return appendWindows ? archiveThrough(now(), true) : undefined;
        },
        snapshot() {
            const at = now();
            const current = windowIndex(at);
            return {
                elapsedMs: Math.max(0, at - startedAt - current * WINDOW_MS),
                current: countsFor(current),
                previous: Array.from({ length: Math.min(current, COMPLETED_WINDOWS) }, (_, i) => countsFor(current - i - 1))
            };
        }
    };
}

function installProviderRequestUsage(axios, getSession, cosmeticSearchOrigin) {
    if (!axios.interceptors) return;
    const cosmeticSessions = new WeakMap();
    const handleCosmeticResponse = response => {
        const session = cosmeticSessions.get(response?.config);
        const times = response?.headers?.[COSMETIC_USAGE_HEADER];
        if (session && typeof times === 'string') {
            for (const at of times.split(',')) session.record('aurora', Number(at));
        }
        return response;
    };
    axios.interceptors.request.use(config => {
        const session = getSession();
        if (!session || config.signal?.aborted || config.cancelToken?.reason) return config;
        let url;
        try { url = new URL(config.url, config.baseURL); }
        catch { return config; }
        const provider = url.protocol === 'https:' && PROVIDER_HOSTS.get(url.hostname);
        if (provider) session.record(provider);
        if (url.origin === cosmeticSearchOrigin && url.pathname === '/api/cosmetics/search') cosmeticSessions.set(config, session);
        return config;
    });
    axios.interceptors.response.use(handleCosmeticResponse, error => {
        handleCosmeticResponse(error.response);
        throw error;
    });
}

module.exports = { createProviderRequestUsage, installProviderRequestUsage, COSMETIC_USAGE_HEADER };
