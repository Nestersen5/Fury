'use strict';

const { BoundedTtlMap } = require('../util/bounded_ttl_map');
const { InFlightDeduper } = require('../util/in_flight_deduper');

const bedwarsFields = {
    stars: 'bedwars_level',
    fkdr: 'core_fkdr',
    wlr: 'core_wlr',
    kdr: 'core_kdr',
    ws: 'winstreak'
};

function createKhadowBedwarsLookup(axios, now = Date.now) {
    const cache = new BoundedTtlMap({ ttlMs: 300000, maxEntries: 256, now });
    const inFlight = new InFlightDeduper();
    let cooldownUntil = 0;

    return async function lookup(name, uuid, signal) {
        if (signal.aborted) return null;
        const key = uuid + ':' + name.toLowerCase();
        const cached = cache.get(key);
        if (cached) return cached.summary;
        return inFlight.run(key, async () => {
            if (signal.aborted || now() < cooldownUntil) return null;
            let response;
            try {
                response = await axios.post('https://api.khadow.lol/stats', {
                    username: name, fetch_type: 'hypixel'
                }, { signal, timeout: 5000 });
            } catch (error) {
                if (error?.response?.status === 429) cooldownUntil = now() + 60000;
                return null;
            }
            if (signal.aborted) return null;
            const data = response.data;
            const stats = data?.hypixel;
            if (stats?.status === 'ratelimited') cooldownUntil = now() + 60000;
            if (stats?.status !== 'ok' || typeof data.username !== 'string'
                || data.username.toLowerCase() !== name.toLowerCase()) return null;

            const summary = Object.fromEntries(Object.entries(bedwarsFields).map(([field, source]) => {
                const raw = stats[source];
                const value = typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? Number(raw) : NaN;
                return [field, Number.isFinite(value) && value >= 0 ? value : null];
            }));
            if (!Object.values(summary).some(Number.isFinite)) return null;
            cache.set(key, { timestamp: now(), summary });
            return summary;
        });
    };
}

module.exports = { createKhadowBedwarsLookup };
