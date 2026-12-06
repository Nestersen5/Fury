'use strict';

const assert = require('assert');
const {
    shouldRenderNickedBedwarsStars,
    buildNickedBedwarsTabColumns
} = require('../../src/stats/tabStats.js');
const { formatBedwarsPrestige } = require('../../src/stats/format.js');
const { isFreshBedwarsAccount } = require('../../src/stats/freshBedwarsAccount.js');
const { createBedwarsTeamwipeTracker } = require('../../src/overlay/bedwarsTeamwipes.js');
const {
    mapKey: firstRushMapKey,
    parseRoute: parseFirstRushRoute,
    targetTeam: firstRushTargetTeam,
    strongestTeam: strongestFirstRushTeam
} = require('../../src/overlay/bedwarsFirstRush.js');
const { parseGameEvents } = require('../../src/session/gameEvents.js');
const {
    isTransientPlayerLookupFailure,
    isConfirmedPlayerLookupFailure
} = require('../../src/stats/lookupStatus.js');

const levelZero = formatBedwarsPrestige(0);

assert.equal(firstRushMapKey('  TeSt   Speedway  '), 'test speedway');
assert.equal(firstRushTargetTeam('side', 'Red'), 'blue');
assert.equal(firstRushTargetTeam('side', 'Green'), 'yellow');
assert.equal(firstRushTargetTeam('diagonal', 'Red'), 'gray');
assert.equal(firstRushTargetTeam('diagonal', 'Grey'), 'red');
assert.equal(firstRushTargetTeam('diagonal', 'Yellow'), 'aqua');
assert.equal(firstRushTargetTeam('none', 'Red'), null);
assert.equal(firstRushTargetTeam(undefined, 'Red'), null);
assert.equal(firstRushTargetTeam(parseFirstRushRoute('Red:Grey,Blue:Green'), 'Grey'), 'red');
assert.equal(parseFirstRushRoute('red:blue,red:green'), null);
assert.equal(parseFirstRushRoute('red:red'), null);

function rushOpponent(team, finals, deaths, ...tags) {
    return {
        team,
        stats: { final_kills_bedwars: finals, final_deaths_bedwars: deaths },
        tags: tags.map(value => ({ value }))
    };
}
assert.equal(strongestFirstRushTeam([
    rushOpponent('blue', 2, 1, 'Closet', 'Blatant'),
    rushOpponent('green', 50, 1, 'Confirmed', 'Legit Sniper', 'Blacklisted', 'Caution')
]), 'blue', 'Every qualifying tag counts, and other tags cannot boost a team');
assert.equal(strongestFirstRushTeam([
    rushOpponent('blue', 9, 1, 'Sniper'),
    rushOpponent('green', 10, 2, 'Confirmed'),
    rushOpponent('green', 5, 1)
]), 'green', 'Equal tag counts are ranked by the sum of individual FKDRs');
assert.equal(strongestFirstRushTeam([
    rushOpponent('green', 5, undefined),
    rushOpponent('blue', 5, 1)
]), 'blue', 'A full tie follows team order, including when a zero counter was omitted');
assert.equal(strongestFirstRushTeam([rushOpponent('blue', undefined, undefined, 'Caution')]), null);

assert.strictEqual(
    shouldRenderNickedBedwarsStars(['stars', 'name', 'fkdr']),
    true,
    'nicked BedWars rows use a dummy level when stars precedes name'
);
assert.strictEqual(
    shouldRenderNickedBedwarsStars(['tags', 'stars', 'name']),
    true,
    'the rule follows relative field order, even when another field comes first'
);
assert.strictEqual(
    shouldRenderNickedBedwarsStars(['name', 'stars', 'fkdr']),
    false,
    'name-first BedWars rows keep the existing nick rendering'
);
assert.strictEqual(
    shouldRenderNickedBedwarsStars(['stars', 'fkdr']),
    false,
    'a stars field without a rendered name is not treated as stars-before-name'
);

assert.deepStrictEqual(
    buildNickedBedwarsTabColumns(['stars', 'name', 'fkdr'], levelZero, 'NAME [NICK]'),
    [
        { field: 'stars', text: levelZero },
        { field: 'name', text: 'NAME [NICK]' }
    ],
    'nicked rows retain the configured stars/name order and use the real level-zero formatter'
);
assert.deepStrictEqual(
    buildNickedBedwarsTabColumns(['name', 'stars'], levelZero, 'NAME [NICK]'),
    [],
    'name-first nick rows do not gain a dummy level'
);

assert.strictEqual(
    isTransientPlayerLookupFailure({ lookupFailed: true, lookupErrorType: 'hypixel_api_error' }),
    true,
    'temporary Hypixel service failures may preserve a confirmed nick'
);
assert.strictEqual(
    isConfirmedPlayerLookupFailure({ lookupFailed: true, lookupErrorType: 'hypixel_api_error' }),
    false,
    'temporary Hypixel service failures are not treated as definitive player failures'
);
assert.strictEqual(
    isConfirmedPlayerLookupFailure({ lookupFailed: true, lookupErrorType: 'hypixel_key_failed' }),
    true,
    'non-transient lookup failures clear nick precedence'
);
assert.strictEqual(
    isConfirmedPlayerLookupFailure({ lookupFailed: true }),
    true,
    'an unclassified lookup failure fails closed instead of fabricating a nick'
);
assert.strictEqual(
    isConfirmedPlayerLookupFailure({ lookupFailed: true, isNicked: true }),
    true,
    'a definitive failure remains authoritative even if a stale nick flag is also present'
);

console.log('Tab stats nick-field tests passed.');

const { resolveTabPing } = require('../../src/stats/tabStats.js');
assert.strictEqual(resolveTabPing({ avgPing: 40, ping: 45 }), 40, 'tab ping uses the Aurora average shown by /stats and nametags');
assert.strictEqual(resolveTabPing({ avgPing: -1, ping: 45 }), null, 'missing Aurora average hides the column');
assert.strictEqual(resolveTabPing({ avgPing: 0 }), null, 'zero is not a known ping');
assert.strictEqual(resolveTabPing(null), null, 'missing Aurora data hides the column');

const zeroCounters = {
    kills_bedwars: 0,
    deaths_bedwars: 0,
    final_kills_bedwars: 0,
    final_deaths_bedwars: 0,
    beds_broken_bedwars: 0,
    beds_lost_bedwars: 0,
    wins_bedwars: 0,
    losses_bedwars: 0,
    games_played_bedwars: 0
};
const player = { uuid: 'a'.repeat(32), achievements: { bedwars_level: 1 }, stats: { Bedwars: zeroCounters } };
assert(isFreshBedwarsAccount({ player }), 'one star with all zero counters qualifies');
assert(isFreshBedwarsAccount({ player: { ...player, achievements: { bedwars_level: 0 } } }));
assert(isFreshBedwarsAccount({ player: { uuid: player.uuid, stats: {} } }), 'a verified profile can omit untouched Bed Wars stats');
assert(!isFreshBedwarsAccount({ player: { ...player, achievements: { bedwars_level: 2 } } }));
for (const field of Object.keys(zeroCounters)) {
    assert(!isFreshBedwarsAccount({ player: { ...player, stats: { Bedwars: { [field]: 1 } } } }), field);
}
assert(!isFreshBedwarsAccount({ player: { ...player, stats: { Bedwars: { deaths_bedwars: null } } } }));
assert(!isFreshBedwarsAccount({ player: { displayname: 'PendingPlayer', stats: null } }));
assert(!isFreshBedwarsAccount({ player, isNicked: true }));
assert(!isFreshBedwarsAccount({ player, lookupFailed: true }));

const teams = new Map([['one', 'Blue'], ['two', 'Blue'], ['three', 'Blue'], ['solo', 'Green'], ['rusher', 'Red'], ['helper', 'Red']]);
const wipe = createBedwarsTeamwipeTracker({
    playerTeam: name => teams.get(name.toLowerCase()),
    teamMembers: team => [...teams].filter(([, color]) => color === team).map(([name]) => name)
});
function observeWipeChat(text) {
    const [event] = parseGameEvents(text);
    return event ? wipe.observe(event) : null;
}
const eliminateBlue = 'TEAM ELIMINATED > Blue Team has been eliminated!';
const firstFinal = "One was Rusher's final #36. FINAL KILL!";
const secondFinal = 'Two was killed by RUSHER. FINAL KILL!';
const lastFinal = 'Three was killed by Rusher. FINAL KILL!';
for (const line of [firstFinal, secondFinal, lastFinal, eliminateBlue]) assert.equal(observeWipeChat(line), null);
assert(!wipe.has('Rusher'), 'joining mid-match does not qualify');
wipe.start();
for (const line of [firstFinal, firstFinal, secondFinal, lastFinal]) assert.equal(observeWipeChat(line), null);
assert.equal(observeWipeChat(eliminateBlue), 'rusher');
assert(wipe.has('Rusher'));
assert.equal(observeWipeChat(eliminateBlue), null, 'duplicate elimination does not repaint');
wipe.reset();
wipe.start();
assert(!wipe.has('Rusher'), 'new matches start without the tag');
for (const line of [firstFinal, secondFinal, 'Three was killed by Helper. FINAL KILL!', eliminateBlue]) {
    assert.equal(observeWipeChat(line), null, 'split final kills do not qualify');
}
wipe.reset();
wipe.start();
for (const line of [firstFinal, secondFinal, 'Three disconnected.', eliminateBlue,
    'Solo was killed by Rusher. FINAL KILL!', 'TEAM ELIMINATED > Green Team has been eliminated!']) {
    assert.equal(observeWipeChat(line), null, 'an uncredited death or a one-player team does not qualify');
}
assert.equal(observeWipeChat('Rusher: Three was killed by Rusher. FINAL KILL!'), null);
assert.equal(observeWipeChat(lastFinal), 'rusher', 'confirmation can arrive before the last credited final');
