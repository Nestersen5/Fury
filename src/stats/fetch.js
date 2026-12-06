'use strict';

// Player profile fetch pipeline: cache lookup, official identity -> Hypixel
// resolution, parallel Urchin/ping fan-out, optional status, error
// classification, and in-flight deduping. Extracted from proxy.js;
// proxy.js still owns the cache, key store, dedupe instance, and the
// per-service raw fetchers, and injects them via createStatsFetch.

const axios = require('axios');
const { isHypixelKeyRejection } = require('../../features/hypixel_api_client');
const { BoundedTtlMap } = require('../util/bounded_ttl_map.js');
const { InFlightDeduper } = require('../util/in_flight_deduper.js');
const { createMojangLookup } = require('./mojangLookup');
const { realAccountUuid } = require('../denick/identity');
const { getCachedPlayerProfile, getCachedAccountUuid } = require('./profileCache');
const { fetchMcstatsProfile } = require('./mcstats');
const { parseAuroraPingResponse } = require('./sources');

const LOOKUP_RETRY_DELAYS_MS = [1000, 3000];
const LOOKUP_FAILURE_COOLDOWN_MS = 30000;
const RATE_LIMIT_FALLBACK_MS = 60000;

function isRetryableLookupError(error) {
    if (error?.apiKillSwitchBlocked || error?.hypixelApiUnavailable) return false;
    if (error?.mojangRetryable) return true;
    const status = Number(error?.response?.status) || 0;
    if (status) return status === 429 || status >= 500;
    return ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND', 'ERR_NETWORK'].includes(error?.code)
        || Boolean(error?.isAxiosError && !error?.response && error?.code !== 'ERR_CANCELED');
}

function retryAfterMs(error, now) {
    const headers = error?.response?.headers;
    const value = headers?.get?.('retry-after') ?? headers?.['retry-after'] ?? headers?.['Retry-After'];
    if (value === undefined || value === null) return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000) + 350;
    return Math.max(0, Date.parse(value) - now) || 0;
}

function withoutEnderDust(player) {
    let clean = player;
    const stripPrivateSlumberProgress = (slumber) => {
        if (!slumber || typeof slumber !== 'object') return slumber;
        let next = slumber;
        if (slumber.minion && Object.prototype.hasOwnProperty.call(slumber.minion, 'ender_dust')) {
            next = { ...next, minion: { ...slumber.minion } };
            delete next.minion.ender_dust;
        }
        if (slumber.quest?.lastCompleted && typeof slumber.quest.lastCompleted === 'object') {
            next = { ...next, quest: { ...slumber.quest } };
            delete next.quest.lastCompleted;
        }
        return next;
    };

    if (clean?.slumber) clean = { ...clean, slumber: stripPrivateSlumberProgress(clean.slumber) };

    for (const key of ['Bedwars', 'BedWars']) {
        const slumber = clean?.stats?.[key]?.slumber;
        if (!slumber) continue;
        clean = {
            ...clean,
            stats: {
                ...clean.stats,
                [key]: {
                    ...clean.stats[key],
                    slumber: stripPrivateSlumberProgress(slumber)
                }
            }
        };
    }
    return clean;
}

function createStatsFetch({
    globalCache,
    cacheDuration,
    getHypixelKey,
    hasHypixelApiKeyConfigured,
    hypixelApiGet,
    getUrchinRaw,
    getAuroraPingRaw,
    getHypixelStatusRaw,
    statsProvider = 'hypixel',
    makePingData,
    mergeUrchinOverride,
    notifyUrchinOutageOnce,
    classifyPlayerLookupError,
    playerLookupDeduper,
    onHypixelKeyResult = () => {},
    observeHypixelPlayerData = () => {},
    captureRetryGuard = () => () => true,
    getRetrySignal = () => null,
    now = Date.now,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout
} = {}) {
    const required = {
        globalCache, cacheDuration, getHypixelKey,
        hasHypixelApiKeyConfigured, hypixelApiGet, getUrchinRaw,
        getAuroraPingRaw, getHypixelStatusRaw, makePingData, mergeUrchinOverride,
        notifyUrchinOutageOnce, classifyPlayerLookupError, playerLookupDeduper
    };
    for (const [name, value] of Object.entries(required)) {
        if (value === undefined || value === null) {
            throw new Error(`createStatsFetch requires ${name}`);
        }
    }

    const pendingUrchinOverrides = new Map();
    // Preview listeners live only as long as the shared lookup. Full consumers
    // and the global cache still receive completed tag/ping data exclusively.
    const pendingProfiles = new Map();
    function notifyPrimary(listener, profile) {
        try { listener(profile); } catch (error) { console.error('[Stats] Primary display failed:', error?.message || error); }
    }
    function subscribePrimary(entry, listener) {
        if (typeof listener !== 'function') return () => {};
        if (entry.primary) notifyPrimary(listener, entry.primary);
        else entry.listeners.add(listener);
        return () => entry.listeners.delete(listener);
    }
    function observePendingPlayerProfile(name, listener) {
        if (typeof listener !== 'function') return () => {};
        const entry = [...pendingProfiles.values()].find(item => item.name === name.toLowerCase()
            && item.useSharedCache && item.key === getHypixelKey() && !item.signal.aborted && item.isCurrent());
        return entry ? subscribePrimary(entry, listener) : () => {};
    }
    // Only official name-verified mappings are reusable. Live tab UUIDs can belong to
    // nicknames, so they must not bypass the existing identity checks.
    const uuidCache = new BoundedTtlMap({ ttlMs: cacheDuration, maxEntries: 1000, now });
    const recentFailures = new BoundedTtlMap({ ttlMs: Infinity, maxEntries: 1000, now });
    const statusDeduper = new InFlightDeduper();
    const scopeIds = new WeakMap();
    let nextScopeId = 0;
    function scopeId(signal) {
        if (!signal) return 0;
        if (!scopeIds.has(signal)) scopeIds.set(signal, ++nextScopeId);
        return scopeIds.get(signal);
    }
    let retryController = new AbortController();
    let providerGeneration = 0;
    const mojangLookup = createMojangLookup({ request: (url, options) => axios.get(url, options),
        isRetryable: isRetryableLookupError, retryAfterMs, now, setTimeoutImpl, clearTimeoutImpl,
        onFailure: details => console.warn('[Stats] Minecraft identity lookup failed:', JSON.stringify(details)) });

    function cancelledError() {
        return Object.assign(new Error('Stats lookup recovery was cancelled.'), { code: 'STATS_LOOKUP_CANCELLED' });
    }

    function wait(ms, signal, canRetry) {
        if (signal.aborted || !canRetry()) return Promise.reject(cancelledError());
        return new Promise((resolve, reject) => {
            const abort = () => { clearTimeoutImpl(timer); reject(cancelledError()); };
            const timer = setTimeoutImpl(() => {
                signal.removeEventListener('abort', abort);
                if (signal.aborted || !canRetry()) reject(cancelledError());
                else resolve();
            }, ms);
            timer.unref?.();
            signal.addEventListener('abort', abort, { once: true });
        });
    }

    async function withRecovery(provider, request, signal, canRetry, recoverySignal = signal) {
        let delay = 0;
        for (let attempt = 0; ; attempt++) {
            if (signal.aborted || (attempt > 0 && recoverySignal.aborted)) throw cancelledError();
            const waitMs = delay;
            if (waitMs > 0) await wait(waitMs, recoverySignal, canRetry);
            if (attempt > 0 && !canRetry()) throw cancelledError();
            try { return await request(attempt, attempt > 0 ? recoverySignal : undefined); }
            catch (error) {
                const rateLimited = error?.response?.status === 429;
                const reset = Number(error?.response?.headers?.['ratelimit-reset'] ?? error?.response?.headers?.['RateLimit-Reset']);
                const resetWait = retryAfterMs(error, now())
                    || (rateLimited && provider === 'hypixel' && reset >= 0 ? reset * 1000 + 350 : 0)
                    || (rateLimited ? RATE_LIMIT_FALLBACK_MS : 0);
                if (!isRetryableLookupError(error) || attempt >= LOOKUP_RETRY_DELAYS_MS.length) throw error;
                delay = Math.max(LOOKUP_RETRY_DELAYS_MS[attempt], resetWait);
            }
        }
    }

    async function resolvePlayerUuid(name, signal, canRetry, recoverySignal, runIdentityLookup) {
        const cached = uuidCache.get(name.toLowerCase());
        if (cached) return cached.uuid;
        const identityKey = `identity:${name.toLowerCase()}|${getHypixelKey()}|${scopeId(signal)}|${scopeId(getRetrySignal())}`;
        return playerLookupDeduper.run(identityKey, async () => {
            const lookup = () => mojangLookup.resolve(name, { signal: recoverySignal, canRetry });
            const uuid = await (runIdentityLookup ? runIdentityLookup(lookup) : lookup());
            if (!signal.aborted && !recoverySignal.aborted && canRetry()) {
                uuidCache.set(name.toLowerCase(), { uuid, timestamp: now() });
            }
            return uuid;
        });
    }

    async function resolveAccountUuid(name) {
        const signal = retryController.signal, scopeSignal = getRetrySignal();
        const recoverySignal = AbortSignal.any(scopeSignal ? [signal, scopeSignal] : [signal]);
        const key = getHypixelKey(), isCurrent = captureRetryGuard();
        return resolvePlayerUuid(name, signal, () => isCurrent() && getHypixelKey() === key, recoverySignal);
    }

    async function includePlayerStatus(profile, includeStatus) {
        if (includeStatus && (!profile?.data?.statsProvider || hasHypixelApiKeyConfigured()) && profile?.data?.player?.uuid
            && (!profile.data.status || profile.data.status === '§7Not checked')) {
            const uuid = profile.data.player.uuid;
            profile.data.status = await statusDeduper.run(uuid, () => getHypixelStatusRaw(uuid));
        }
        return profile;
    }

    function cancelPendingRetries() {
        retryController.abort();
        retryController = new AbortController();
        recentFailures.clear();
    }

    let mcstatsCooldownUntil = 0;

    function setStatsProvider(provider) {
        if (statsProvider === provider) return;
        statsProvider = provider;
        providerGeneration += 1;
        globalCache.clear();
        cancelPendingRetries();
    }

    async function getPlayerData(name, options = {}) {
        if (statsProvider === 'khadow') {
            return options.includeErrors ? { error: true, errorType: 'khadow_profile_unavailable',
                message: 'Khadow only provides a basic Bed Wars summary.' } : null;
        }
        const generation = providerGeneration;
        const providerChanged = () => generation !== providerGeneration;
        const switchedResult = () => options.includeErrors
            ? { error: true, errorType: 'stats_provider_changed', message: 'Player stats source changed. Try again.' }
            : null;
        const finishProfile = async (profile, includeStatus) => {
            if (providerChanged()) return switchedResult();
            const result = await includePlayerStatus(profile, includeStatus);
            return providerChanged() ? switchedResult() : result;
        };
        const useAurora = !options.requireHypixel && (options.requireAurora || statsProvider === 'aurora');
        const useMcstats = !options.requireHypixel && !useAurora && statsProvider === 'mcstats';
        const source = useAurora ? 'aurora' : useMcstats ? 'mcstats' : 'hypixel';
        const useSharedCache = source === statsProvider;
        const includeErrors = Boolean(options.includeErrors);
        const forceRefresh = Boolean(options.forceRefresh);
        const includeStatus = Boolean(options.includeStatus);
        const preferCache = options.preferCache !== undefined ? Boolean(options.preferCache) : true;
        const urchinOverride = options.urchinOverride || null;
        const lowerName = name.toLowerCase();
        // UUID lookups cannot poison the username cache if an IGN was reused.
        // Both use the same bounded cache and account-switch invalidation.
        const savedUuid = realAccountUuid(options.realUuid);
        const cached = useSharedCache && getCachedPlayerProfile(globalCache, name, savedUuid);
        if (preferCache && !forceRefresh && cached && (now() - cached.timestamp < cacheDuration)) {
            if (urchinOverride) {
                cached.data.urchin = mergeUrchinOverride(cached.data.urchin, urchinOverride);
            }
            if (!cached.data.ping || cached.data.ping.requestStatus === 'not_checked') {
                if (typeof options.onPrimaryProfile === 'function') notifyPrimary(options.onPrimaryProfile,
                    { data: cached.data, fromCache: true, supplementalPending: true });
                const uuid = cached.data.player?.uuid;
                cached.data.ping = uuid ? await getAuroraPingRaw(uuid) : makePingData({
                    ok: false,
                    requestStatus: 'missing_uuid',
                    error: 'Missing player UUID.'
                });
            }
            notifyUrchinOutageOnce(cached.data?.urchin);
            return finishProfile({ data: cached.data, fromCache: true }, includeStatus);
        }

        if (source === 'hypixel' && !hasHypixelApiKeyConfigured()) {
            return includeErrors
                ? { error: true, errorType: 'hypixel_key_failed', message: 'Hypixel API key is missing.' }
                : null;
        }

        const keyAtStart = getHypixelKey();
        const lookupSignal = retryController.signal;
        const scopeSignal = getRetrySignal();
        const dedupeKey = `${generation}|${source}|${savedUuid || lowerName}|${keyAtStart}|${scopeId(scopeSignal)}`;
        let progress = pendingProfiles.get(dedupeKey);
        if (!progress) {
            progress = { name: lowerName, key: keyAtStart, signal: lookupSignal, useSharedCache,
                isCurrent: captureRetryGuard(), primary: null, listeners: new Set() };
            pendingProfiles.set(dedupeKey, progress);
        }
        const unsubscribe = subscribePrimary(progress, options.onPrimaryProfile);
        if (urchinOverride) pendingUrchinOverrides.set(dedupeKey, urchinOverride);

        const executeLookup = async () => {
            const failure = recentFailures.get(dedupeKey);
            if (failure && failure.until <= now()) recentFailures.delete(dedupeKey);
            else if (failure && preferCache && !forceRefresh) {
                pendingUrchinOverrides.delete(dedupeKey);
                return failure.result;
            }
            const signal = lookupSignal;
            const recoverySignal = AbortSignal.any(scopeSignal ? [signal, scopeSignal] : [signal]);
            const contextIsCurrent = captureRetryGuard();
            const canRetry = () => contextIsCurrent() && getHypixelKey() === keyAtStart;
            let provider = 'mojang';
            let verifiedAccountUuid;
            try {
                const uuid = savedUuid || await resolvePlayerUuid(name, signal, canRetry, recoverySignal, options.runIdentityLookup);
                if (providerChanged()) return switchedResult();
                if (!uuid) {
                    const miss = { error: true, errorType: 'player_not_found', message: 'Player was not found.' };
                    return miss;
                }

                provider = source;
                if (source !== 'hypixel' && !savedUuid) verifiedAccountUuid = realAccountUuid(uuid);
                let auroraData;
                let auroraUpdatedAt;
                if (useAurora) {
                    let response;
                    try {
                        response = await axios.get('https://api.bordic.xyz/v3/player/profile', {
                            params: { uuid }, timeout: 5000, signal: recoverySignal
                        });
                    } catch (error) {
                        if (error?.response?.status !== 404) throw error;
                    }
                    auroraData = response?.data?.success === true ? response.data.data : null;
                    const cachedProfile = auroraData?.player_cache;
                    if (!cachedProfile?.player || !realAccountUuid(uuid) || realAccountUuid(cachedProfile.player.uuid) !== realAccountUuid(uuid)) {
                        return { error: true, errorType: 'aurora_profile_missing', message: 'Aurora has no cached stats for this player.', verifiedAccountUuid };
                    }
                    auroraUpdatedAt = cachedProfile.lastUpdated;
                }
                let mcstatsProfile;
                if (useMcstats) {
                    if (now() < mcstatsCooldownUntil) return { error: true, errorType: 'mcstats_profile_error',
                        message: 'MCStats is busy. Try again later.', verifiedAccountUuid };
                    try {
                        mcstatsProfile = await fetchMcstatsProfile(name, uuid, recoverySignal);
                    } catch (error) {
                        if (error?.response?.status === 429) {
                            mcstatsCooldownUntil = Math.max(mcstatsCooldownUntil,
                                now() + (retryAfterMs(error, now()) || RATE_LIMIT_FALLBACK_MS));
                        }
                        if (error?.response?.status !== 404) throw error;
                    }
                    if (providerChanged()) return switchedResult();
                    if (!mcstatsProfile) {
                        const result = { error: true, errorType: 'mcstats_profile_missing',
                            message: 'MCStats has no Bed Wars stats for this player.', verifiedAccountUuid };
                        if (!recoverySignal.aborted && canRetry()) {
                            recentFailures.set(dedupeKey, { result, until: now() + LOOKUP_FAILURE_COOLDOWN_MS });
                        }
                        return result;
                    }
                }
                const activeUrchinOverride = pendingUrchinOverrides.get(dedupeKey) || null;
                let details = null, readyUrchin = activeUrchinOverride, readyPing = null;
                const detailsPromise = Promise.all([
                    (activeUrchinOverride ? Promise.resolve(activeUrchinOverride) : getUrchinRaw(name, uuid, { priority: options.apiPriority }))
                        .then(value => { readyUrchin = value; return value; }),
                    (useAurora ? Promise.resolve(parseAuroraPingResponse(auroraData.ping)) : getAuroraPingRaw(uuid))
                        .then(value => { readyPing = value; return value; })
                ]).then(value => { details = value; return value; });
                // Handle a secondary rejection immediately, even while the
                // primary request is retrying; awaiting below still throws it.
                detailsPromise.catch(() => {});
                const hRes = useAurora ? { data: auroraData.player_cache }
                    : useMcstats ? { data: mcstatsProfile } : await withRecovery('hypixel', (attempt, retrySignal) => hypixelApiGet(`https://api.hypixel.net/v2/player?uuid=${uuid}`, {
                    timeout: 5000,
                    apiPriority: options.apiPriority,
                    ...(retrySignal ? { signal: retrySignal } : {})
                }), signal, canRetry, recoverySignal);

                if ([401, 403].includes(hRes.status)) throw Object.assign(new Error('Hypixel denied the request.'), { response: hRes });
                if (source === 'hypixel' && hRes.data.player && !recoverySignal.aborted && canRetry()) onHypixelKeyResult(true);
                if (!hRes.data.player) {
                    const miss = { error: true, errorType: 'hypixel_player_missing', message: 'Player has no Hypixel profile data.' };
                    return miss;
                }
                if (savedUuid && realAccountUuid(hRes.data.player.uuid) !== savedUuid) {
                    return { error: true, errorType: 'lookup_failed', message: 'Player lookup returned a different account.' };
                }

                // The host returns true only for the local account. We retain
                // its private Slumber readings in the reminders, but strip
                // other players' minion and quest progress before caching.
                let isOwnPlayer = false;
                try {
                    if (source === 'hypixel' && !signal.aborted && !scopeSignal?.aborted && canRetry()) {
                        isOwnPlayer = Boolean(observeHypixelPlayerData(uuid, hRes.data.player));
                    }
                } catch (error) {
                    // A reminder observer must never affect a stats lookup.
                }

                const player = isOwnPlayer ? hRes.data.player : withoutEnderDust(hRes.data.player);
                if (useAurora && player.stats?.SkyWars) {
                    const sky = player.stats.SkyWars;
                    player.stats = { ...player.stats, SkyWars: {
                        ...sky, levelFormatted: sky.levelFormattedWithBrackets, win_streak: sky.winstreak
                    } };
                }
                const provenance = useAurora ? { statsProvider: 'aurora', statsUpdatedAt: auroraUpdatedAt }
                    : useMcstats ? { statsProvider: 'mcstats', statsUpdatedAt: mcstatsProfile.updatedAt } : {};
                if (!details && !signal.aborted && !scopeSignal?.aborted && progress.isCurrent() && getHypixelKey() === keyAtStart) {
                    progress.primary = { data: { player, ...provenance,
                        urchin: readyUrchin || { ok: false, requestStatus: 'pending', error: 'Player tags are still being checked.' },
                        ping: readyPing || makePingData({ ok: false, requestStatus: 'not_checked' }), status: '§7Not checked'
                    }, fromCache: false, supplementalPending: true };
                    for (const listener of progress.listeners) notifyPrimary(listener, progress.primary);
                    progress.listeners.clear();
                }
                const [urchin, ping] = await detailsPromise;
                const data = {
                    player,
                    ...provenance,
                    urchin,
                    status: '§7Not checked',
                    ping
                };
                recentFailures.delete(dedupeKey);
                if (useSharedCache && !signal.aborted && !scopeSignal?.aborted && getHypixelKey() === keyAtStart) {
                    const entry = { data, timestamp: now() };
                    globalCache.set(savedUuid ? `uuid:${savedUuid}` : lowerName, entry);
                }
                return { data, fromCache: false };
            } catch (e) {
                if (provider === 'hypixel' && !recoverySignal.aborted && canRetry() && isHypixelKeyRejection(e)) {
                    onHypixelKeyResult(false);
                }
                const classified = source !== 'hypixel' && provider === source && !e?.apiKillSwitchBlocked
                    ? { error: true, errorType: `${source}_profile_error`,
                        message: `${useMcstats ? 'MCStats' : 'Aurora'} stats are unavailable right now.`, verifiedAccountUuid }
                    : classifyPlayerLookupError(e, provider);
                if (isRetryableLookupError(e) && !recoverySignal.aborted && canRetry()) {
                    recentFailures.set(dedupeKey, {
                        result: classified,
                        until: Math.max(now() + LOOKUP_FAILURE_COOLDOWN_MS,
                            provider === 'mojang' ? mojangLookup.getCooldownUntil() : 0, now() + retryAfterMs(e, now()))
                    });
                }
                return classified;
            } finally {
                pendingUrchinOverrides.delete(dedupeKey);
            }
        };

        let profile;
        try {
            profile = await playerLookupDeduper.run(dedupeKey, async () => {
                try { return await executeLookup(); }
                finally { if (pendingProfiles.get(dedupeKey) === progress) pendingProfiles.delete(dedupeKey); }
            });
        } finally { unsubscribe(); }
        if (providerChanged()) return switchedResult();
        if (urchinOverride && profile?.data) {
            const data = {
                ...profile.data,
                urchin: mergeUrchinOverride(profile.data.urchin, urchinOverride)
            };
            if (useSharedCache && !lookupSignal.aborted && !scopeSignal?.aborted && getHypixelKey() === keyAtStart) {
                const entry = { data, timestamp: now() };
                globalCache.set(savedUuid ? `uuid:${savedUuid}` : lowerName, entry);
            }
            return finishProfile({ ...profile, data }, includeStatus);
        }
        if (profile?.error) return includeErrors ? profile : null;
        return finishProfile(profile, includeStatus);
    }

    async function resolveSavedIdentity(name, { signal, attempt = 1 }) {
        const cached = getCachedAccountUuid(globalCache, name) || uuidCache.get(name.toLowerCase())?.uuid;
        const uuid = cached || await mojangLookup.resolve(name, { signal, canRetry: () => !signal.aborted,
            singleAttempt: true, endpointIndex: attempt === 2 ? 1 : 0 });
        return { realUuid: uuid, realIGN: name };
    }
    return { getPlayerData, setStatsProvider, cancelPendingRetries, observePendingPlayerProfile, resolveSavedIdentity, resolveAccountUuid };
}

module.exports = { createStatsFetch };
