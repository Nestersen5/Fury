'use strict';

const { realAccountUuid } = require('../denick/identity');

const BEDWARS_ACTIVITY_FIELDS = [
    'kills_bedwars',
    'deaths_bedwars',
    'final_kills_bedwars',
    'final_deaths_bedwars',
    'beds_broken_bedwars',
    'beds_lost_bedwars',
    'wins_bedwars',
    'losses_bedwars',
    'games_played_bedwars'
];

function isFreshBedwarsAccount(data) {
    if (!data?.player || data.isNicked || data.lookupFailed || data.statsProvider) return false;
    const { achievements, stats, uuid } = data.player;
    const { bedwars_level: stars = 0 } = achievements || {};
    if ((stars !== 0 && stars !== 1) || !realAccountUuid(uuid)) return false;
    if (stats !== undefined && (!stats || typeof stats !== 'object' || Array.isArray(stats))) return false;

    // A successful player response can omit Bed Wars or individual counters.
    // An explicit invalid value is insufficient evidence for a zero.
    const { Bedwars: bedwars = {} } = stats || {};
    if (!bedwars || typeof bedwars !== 'object' || Array.isArray(bedwars)) return false;
    return BEDWARS_ACTIVITY_FIELDS.every(field => bedwars[field] === undefined || bedwars[field] === 0);
}

module.exports = { isFreshBedwarsAccount };
