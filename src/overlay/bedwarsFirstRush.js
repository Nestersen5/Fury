'use strict';

const fs = require('fs');
const { TEAM_DEFS } = require('../net/session/bedwarsTeamEvidence');
const { nametagTagCategory } = require('./nametags');

const teamNames = TEAM_DEFS.map(team => team.name.toLowerCase());
const routes = new Set(['side', 'diagonal', 'none']);
const FIRST_RUSH_MARKER = '\u00a74[FIRST]\u00a7r';
const threatTags = new Set(['closet_cheater', 'blatant_cheater', 'confirmed_cheater', 'sniper']);

function mapKey(name) {
    const key = String(name || '').trim().replace(/ +/g, ' ').toLowerCase();
    return key.length <= 80 && /^[\p{L}\p{N}][\p{L}\p{N} .’'&(),_!+\-]*$/u.test(key) ? key : '';
}

function parseRoute(input) {
    const route = String(input || '').toLowerCase().replace(/\bgrey\b/g, 'gray');
    if (routes.has(route)) return route;
    const pairs = route.split(',').map(pair => pair.split(':'));
    const teams = pairs.flat();
    return pairs.every(pair => pair.length === 2)
        && teams.every(team => teamNames.includes(team))
        && new Set(teams).size === teams.length ? route : null;
}

function targetTeam(route, ownTeam) {
    const own = String(ownTeam || '').toLowerCase().replace(/^grey$/, 'gray');
    const index = teamNames.indexOf(own);
    if (index < 0 || !route || route === 'none') return null;
    if (route.includes(':')) {
        for (const [left, right] of route.split(',').map(pair => pair.split(':'))) {
            if (left === own) return right;
            if (right === own) return left;
        }
        return null;
    }

    // On the conventional eight-team layout Red side-rushes Blue and
    // diagonal-rushes Gray. Explicit pairs handle maps with different layouts.
    if (route === 'side') return teamNames[index ^ 1];
    if (route === 'diagonal') return teamNames[(index + (index % 2 ? 1 : 7)) % 8];
    return null;
}

function bedwarsFkdr(stats = {}) {
    return (Number(stats.final_kills_bedwars) || 0) / Math.max(Number(stats.final_deaths_bedwars) || 0, 1);
}

function strongestTeam(opponents) {
    const rankings = new Map();
    for (const { team, stats, tags } of opponents) {
        const tagCount = tags.filter(tag => tag.title !== 'Urchin API Status'
            && threatTags.has(nametagTagCategory(tag.value))).length;
        const hasStats = stats && [stats.final_kills_bedwars, stats.final_deaths_bedwars]
            .some(value => value != null && Number.isFinite(Number(value)));
        if (!tagCount && !hasStats) continue;
        const score = rankings.get(team) || { tags: 0, fkdr: 0 };
        score.tags += tagCount;
        if (hasStats) score.fkdr += bedwarsFkdr(stats);
        rankings.set(team, score);
    }

    let bestTeam = null;
    let best = { tags: -1, fkdr: 0 };
    for (const team of teamNames) {
        const score = rankings.get(team);
        if (score && (score.tags > best.tags || (score.tags === best.tags && score.fkdr > best.fkdr))) {
            bestTeam = team;
            best = score;
        }
    }
    return bestTeam;
}

function createFirstRushStore(filePath, writeJson) {
    let mappings = new Map();
    let loadError;
    try {
        const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Invalid map mappings');
        mappings = new Map(Object.entries(saved)
            .map(([map, route]) => [mapKey(map), typeof route === 'string' ? parseRoute(route) : null])
            .filter(([map, route]) => map && route));
    } catch (error) {
        if (error.code !== 'ENOENT') loadError = error;
    }

    let pending = Promise.resolve();
    function update(map, route, { onlyIfMissing = false } = {}) {
        const key = mapKey(map);
        const parsed = route === null ? null : parseRoute(route);
        const operation = pending.then(async () => {
            if (loadError) throw loadError;
            if (!key || (route !== null && !parsed)) throw new Error('Invalid map or route');
            if (onlyIfMissing && mappings.has(key)) return 'exists';
            if (route === null && !mappings.has(key)) return 'missing';
            if (mappings.get(key) === parsed) return 'unchanged';
            const next = new Map(mappings);
            if (route === null) next.delete(key);
            else next.set(key, parsed);
            await new Promise((resolve, reject) => {
                writeJson(filePath, Object.fromEntries(next), 'BedwarsFirstRush', error => error ? reject(error) : resolve());
            });
            mappings = next;
            return 'saved';
        });
        pending = operation.catch(() => {});
        return operation;
    }

    return { get: map => mappings.get(mapKey(map)), update };
}

module.exports = { createFirstRushStore, mapKey, parseRoute, targetTeam, bedwarsFkdr, strongestTeam, FIRST_RUSH_MARKER };
