'use strict';

// Duels stat rendering: /duels card, per-mode stat rows, and the mode-nav.
//
// Mirrors src/stats/render/bedwars.js + skywars.js. The factory takes:
//   - `helpers` — createRenderHelpers output (nav button, mini card, ping badge,
//     percent formatter)
//   - `deps` — collectDuelsStats, visibleDuelsModeDefs, findDuelsModeDef,
//     bestDuelsMode, duelsModeRating, DUELS_MODE_DEFS, renderStatsMetaBlock.

const { sendChat, getRankedName } = require('../../../features/minecraft_chat.js');
const { formatInt, formatRatio } = require('../format.js');
const { getDuelsRatioColor } = require('../colors.js');

const THIN_RULE = `§8§m${'-'.repeat(46)}`;

function createDuelsRender({ helpers, deps } = {}) {
    if (!helpers) throw new Error('createDuelsRender requires helpers');
    if (!deps) throw new Error('createDuelsRender requires deps');

    const {
        navButton,
        avgPingBadge,
        formatDuelsMiniCard,
        formatPercentValue
    } = helpers;

    const {
        collectDuelsStats,
        visibleDuelsModeDefs,
        findDuelsModeDef,
        bestDuelsMode,
        duelsModeRating,
        renderStatsMetaBlock,
        DUELS_MODE_DEFS
    } = deps;

    function familyGroups(duels) {
        const groups = new Map();
        visibleDuelsModeDefs(duels)
            .filter(mode => mode.id !== 'overall')
            .forEach((mode) => {
                const family = mode.family || 'Other';
                if (!groups.has(family)) groups.set(family, []);
                groups.get(family).push(mode);
            });
        return groups;
    }

    function renderDuelsModeNav(client, player, duels, activeMode) {
        const groups = familyGroups(duels);
        const currentFamily = activeMode.id === 'overall' ? null : activeMode.family;

        // Line 1: Overview + the family you're currently viewing, expanded.
        const overviewStats = collectDuelsStats(duels, DUELS_MODE_DEFS[0]);
        const line1 = { text: '', extra: [{ text: '§fModes:  ' }] };
        line1.extra.push(navButton(
            'Overview',
            `/duels ${player}`,
            formatDuelsMiniCard('Duels Overall', overviewStats),
            activeMode.id === 'overall' ? '§d' : '§8'
        ));
        if (currentFamily && groups.has(currentFamily)) {
            line1.extra.push({ text: `   §d${currentFamily}:  ` });
            groups.get(currentFamily).forEach((mode, index) => {
                if (index > 0) line1.extra.push({ text: ' ' });
                const stats = collectDuelsStats(duels, mode);
                line1.extra.push(navButton(
                    mode.option || mode.label,
                    `/duels ${player} ${mode.short || mode.id}`,
                    formatDuelsMiniCard(`Duels ${mode.label}`, stats),
                    mode.id === activeMode.id ? '§d' : '§8'
                ));
            });
        }
        sendChat(client, line1);

        // Line 2: every other family as one button -> its primary mode.
        const others = Array.from(groups.entries()).filter(([family]) => family !== currentFamily);
        if (others.length > 0) {
            const line2 = { text: '', extra: [{ text: '§8More:  ' }] };
            others.forEach(([family, modes], index) => {
                if (index > 0) line2.extra.push({ text: ' ' });
                const primary = modes[0];
                const stats = collectDuelsStats(duels, primary);
                line2.extra.push(navButton(
                    family,
                    `/duels ${player} ${primary.short || primary.id}`,
                    formatDuelsMiniCard(`Duels ${primary.label}`, stats),
                    '§8'
                ));
            });
            sendChat(client, line2);
        }
    }

    function renderDuelsModeStatRows(client, stats, mode) {
        const isBridge = mode.family === 'The Bridge';
        const gap = '   \u00a78\u00b7   ';
        const stat = (label, value, color = '\u00a7f') => `\u00a77${label} ${color}${value}`;
        sendChat(client, [
            stat('WLR', formatRatio(stats.wlr), getDuelsRatioColor(stats.wlr)),
            stat('KDR', formatRatio(stats.kdr), getDuelsRatioColor(stats.kdr)),
            stat('Win Rate', formatPercentValue(stats.winrate))
        ].join(gap));
        sendChat(client, [
            stat('Wins', formatInt(stats.wins)), stat('Losses', formatInt(stats.losses)), stat('Games', formatInt(stats.games))
        ].join(gap));
        sendChat(client, [stat('Kills', formatInt(stats.kills)), stat('Deaths', formatInt(stats.deaths))].join(gap));
        sendChat(client, [
            stat('Winstreak', formatInt(stats.currentWs)), stat('Best', formatInt(stats.bestWs), '\u00a76')
        ].join(gap));
        if (isBridge) {
            sendChat(client, [
                stat('Goals', formatInt(stats.goals), '\u00a7b'),
                stat('Bridge Kills', formatInt(stats.bridgeKills)),
                stat('Bridge Deaths', formatInt(stats.bridgeDeaths))
            ].join(gap));
        }
    }

    function renderDuelsStats(client, data, mode = DUELS_MODE_DEFS[0], { isCached = false } = {}) {
        const p = data.player;
        const duels = p.stats?.Duels || {};
        const activeMode = mode?.id === 'overall' ? mode : findDuelsModeDef(mode?.id || mode?.short, duels);
        const stats = collectDuelsStats(duels, activeMode);
        const name = getRankedName(p);
        const modeLabel = activeMode.id === 'overall' ? 'Overall' : activeMode.label;
        const mostPlayed = bestDuelsMode(duels, s => s.games);
        const bestStats = bestDuelsMode(duels, duelsModeRating);

        sendChat(client, '§r ');
        sendChat(client, `§d✦ §lDUELS  §r§7${modeLabel}  §8·  ${name}${avgPingBadge(data)}${isCached ? '  §8(Cached)' : ''}`);
        renderStatsMetaBlock(client, data);
        renderDuelsModeNav(client, p.displayname, duels, activeMode);

        if (activeMode.id === 'overall') {
            const highlight = { text: '', extra: [{ text: '§7Highlights:  ' }] };
            if (mostPlayed) {
                highlight.extra.push(navButton(
                    `Most Played: ${mostPlayed.mode.label}`,
                    `/duels ${p.displayname} ${mostPlayed.mode.short}`,
                    formatDuelsMiniCard(`Duels ${mostPlayed.mode.label}`, mostPlayed.stats),
                    '§d'
                ));
            }
            if (mostPlayed && bestStats) highlight.extra.push({ text: '  ' });
            if (bestStats) {
                highlight.extra.push(navButton(
                    `Best: ${bestStats.mode.label}`,
                    `/duels ${p.displayname} ${bestStats.mode.short}`,
                    formatDuelsMiniCard(`Duels ${bestStats.mode.label}`, bestStats.stats),
                    '§b'
                ));
            }
            if (highlight.extra.length > 1) {
                sendChat(client, highlight);
            }
        }

        sendChat(client, {
            text: '',
            extra: [{
                text: '\u00a77[Details]',
                hoverEvent: {
                    action: 'show_text',
                    value: [
                        `\u00a77Melee Accuracy \u00a7f${formatPercentValue(stats.meleeAccuracy)}`,
                        `\u00a77Bow Accuracy \u00a7f${formatPercentValue(stats.bowAccuracy)}`,
                        `\u00a77Damage \u00a7f${formatInt(stats.damage)}`,
                        `\u00a77Blocks \u00a7f${formatInt(stats.blocksPlaced + stats.blocksBroken)}`,
                        `\u00a77Coins \u00a76${formatInt(stats.coins)}`
                    ].join('\n')
                }
            }]
        });
        sendChat(client, THIN_RULE);
        renderDuelsModeStatRows(client, stats, activeMode);
        sendChat(client, `${THIN_RULE}`);
        sendChat(client, '§r ');
    }

    return {
        renderDuelsModeNav,
        renderDuelsModeStatRows,
        renderDuelsStats
    };
}

module.exports = { createDuelsRender };
