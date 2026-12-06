'use strict';

const axios = require('axios');
const { realAccountUuid } = require('../denick/identity');

const modes = new Map([
    ['Overall', ''], ['Solo', 'eight_one_'], ['Doubles', 'eight_two_'],
    ['3v3v3v3', 'four_three_'], ['4v4v4v4', 'four_four_'], ['4v4', 'two_four_']
]);
const fields = new Map([
    ['Games', 'games_played'], ['Wins', 'wins'], ['Losses', 'losses'],
    ['Final kills', 'final_kills'], ['Final deaths', 'final_deaths'],
    ['Beds broken', 'beds_broken'], ['Beds lost', 'beds_lost']
]);

function readCount(value) {
    const digits = value?.trim().replace(/,/g, '');
    const count = /^\d+$/.test(digits || '') ? Number(digits) : NaN;
    return Number.isSafeInteger(count) ? count : undefined;
}

function parseMcstatsProfile(html, uuid) {
    if (typeof html !== 'string' || !realAccountUuid(uuid)) return null;
    const metadata = html.match(/<script type="application\/ld\+json">([^<]+)<\/script>/);
    if (!metadata) return null;
    let profile;
    try {
        profile = JSON.parse(metadata[1]);
    } catch {
        return null;
    }
    const identity = profile.mainEntity;
    if (profile['@type'] !== 'ProfilePage' || realAccountUuid(identity?.identifier) !== realAccountUuid(uuid)
        || !/^[a-z0-9_]{1,16}$/i.test(identity.name)) return null;

    const table = html.match(/<table class="stats"><thead>(.*?)<\/thead><tbody>(.*?)<\/tbody><\/table>/s);
    const stars = readCount(html.match(/class="tool-card kpi k-star"><div class="kpi-value">([\d,]+)/)?.[1]);
    if (!table || stars === undefined) return null;
    const columns = [...table[1].matchAll(/<th\b[^>]*>([^<]+)<\/th>/g)].slice(1);
    const bedwars = {};
    for (const row of table[2].matchAll(/<tr\b[^>]*><th scope="row">([^<]+)<\/th>(.*?)<\/tr>/gs)) {
        const prefix = modes.get(row[1]);
        if (prefix === undefined) continue;
        const cells = [...row[2].matchAll(/<td\b[^>]*>([^<]*)<\/td>/g)];
        if (cells.length !== columns.length) continue;
        columns.forEach((column, i) => {
            const field = fields.get(column[1]);
            const value = readCount(cells[i][1]);
            if (field && value !== undefined) bedwars[`${prefix}${field}_bedwars`] = value;
        });
    }
    if (![...fields.values()].every(field => Number.isSafeInteger(bedwars[`${field}_bedwars`]))) return null;
    const xp = readCount(html.match(/class="kpi-desc">[^<]*?, ([\d,]+) XP<\/div>/)?.[1]);
    if (xp !== undefined) bedwars.Experience = xp;
    const plusRank = html.match(/class="badge badge-[^"]+">(MVP\+\+|MVP\+|MVP|VIP\+|VIP)<\/span>/)?.[1];
    const packageRank = plusRank?.replace(/\+\+$/, '+').replace('+', '_PLUS');
    const player = {
        uuid: realAccountUuid(uuid),
        displayname: identity.name,
        ...(packageRank ? { newPackageRank: packageRank } : {}),
        ...(plusRank === 'MVP++' ? { monthlyPackageRank: 'SUPERSTAR' } : {}),
        achievements: { bedwars_level: stars },
        stats: { Bedwars: bedwars }
    };
    return { player, updatedAt: profile.dateModified };
}

async function fetchMcstatsProfile(name, uuid, signal) {
    if (!/^[a-z0-9_]{1,16}$/i.test(name)) return null;
    const { data } = await axios.get(`https://mcstats.mutebefehl.de/player/${name}`, {
        signal, timeout: 5000, responseType: 'text', maxRedirects: 0, maxContentLength: 512 * 1024
    });
    return parseMcstatsProfile(data, uuid);
}

module.exports = { fetchMcstatsProfile, parseMcstatsProfile };
