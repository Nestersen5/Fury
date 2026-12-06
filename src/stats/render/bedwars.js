'use strict';

// BedWars stat rendering: the /stats card, its per-mode stat rows, and
// the session card used by /daily, /weekly, /monthly, /yearly bw.
//
// Direct module deps cover the chat primitives + format/color modules.
// The factory takes:
//   - `helpers` — the createRenderHelpers output (mini cards, urchin
//     sections, colored value formatters, etc.)
//   - `deps` — pieces that still live in proxy.js or come from sibling
//     factories: collectBedwarsStats (from createStatsCollector),
//     BEDWARS_MODE_DEFS, SESSION_PERIODS, and the four shared render
//     entry points (renderStatsMetaBlock, renderModeNav, renderPeriodNav,
//     sessionMiniCard) that the general/dashboard/nav carve will move
//     later.

const { sendChat, getRankedName } = require('../../../features/minecraft_chat.js');
const { titleCaseWords } = require('../../util/text.js');
const { formatInt, formatRatio } = require('../format.js');
const {
    getWlrColor,
    getFkdrColor,
    getKdrColor,
    getWsColor
} = require('../colors.js');

function createBedwarsRender({ helpers, deps } = {}) {
    if (!helpers) throw new Error('createBedwarsRender requires helpers');
    if (!deps) throw new Error('createBedwarsRender requires deps');

    const {
        coloredSigned,
        coloredInt,
        coloredRatio,
        coloredSignedFixed,
        sendUrchinSection,
        statPair,
        bedwarsLevelPrefix,
        avgPingBadge,
        formatBedwarsMiniCard
    } = helpers;

    const {
        collectBedwarsStats,
        sessionMiniCard,
        renderStatsMetaBlock,
        renderModeNav,
        renderPeriodNav,
        BEDWARS_MODE_DEFS,
        SESSION_PERIODS
    } = deps;

    function renderBedwarsModeStatRows(client, stats, {
        session = false,
        periodLabel = null,
        stars = null,
        sessionProgressStats = null,
        separateDetails = true,
        separatePerformance = true,
        available
    } = {}) {
        const cell = (label, field, render) => !available || available(field) ? [label, render(stats[field])] : null;
        const good = value => session ? coloredSigned(value, '§a') : coloredInt(value, '§a');
        const bad = value => session ? coloredSigned(value, '§c') : coloredInt(value, '§c');
        const progressStats = sessionProgressStats || stats;
        const ratios = [
            [cell('WLR', 'wlr', value => coloredRatio(value, getWlrColor)), cell('FKDR', 'fkdr', value => coloredRatio(value, getFkdrColor))],
            [cell('KDR', 'kdr', value => coloredRatio(value, getKdrColor)), cell('BBLR', 'bblr', value => `§e${formatRatio(value)}`)]
        ];
        const performanceRows = [
            [cell('Kills', 'kills', good), cell('Deaths', 'deaths', bad)],
            [cell('Beds', 'beds', good), cell('Beds Lost', 'bedsLost', bad)],
            [cell('Wins', 'wins', good), cell('Losses', 'losses', bad)],
            [cell('Finals', 'finals', good), cell('FDeaths', 'finalDeaths', bad)]
        ];
        const details = [
            [cell('Games', 'games', value => session ? coloredSigned(value, '§6') : coloredInt(value, '§e')),
                cell('WS', 'ws', value => session ? coloredSigned(value, '§6') : `${getWsColor(value)}${formatInt(value)}`)]
        ];

        if (periodLabel) details.push([['Period', `§6${periodLabel}`]]);
        if (session && Number.isFinite(Number(progressStats.starsGained))) {
            details.push([['Stars', coloredSignedFixed(progressStats.starsGained, '§6', 2)]]);
        }

        const sections = [
            ['Ratios', ratios, true],
            ['Performance', performanceRows, separatePerformance],
            ['Details', details, separateDetails]
        ];
        let rendered = false;
        for (const [title, rows, separate] of sections) {
            const visible = rows.map(row => row.filter(Boolean)).filter(row => row.length);
            if (!visible.length) continue;
            rendered = true;
            if (separate) sendUrchinSection(client, title, visible);
            else {
                sendChat(client, '§r ');
                visible.forEach(([left, right]) => sendChat(client, statPair(left, right)));
            }
        }
        if (!rendered) sendChat(client, '§7No stats are available for this mode.');
    }

    function renderBedwarsStats(client, data, mode = BEDWARS_MODE_DEFS[0], { detailed = false, isCached = false } = {}) {
        const p = data.player;
        if (data.bedwarsSummary) {
            const summary = data.bedwarsSummary;
            const stars = Number.isFinite(summary.stars) ? bedwarsLevelPrefix(summary.stars) : '';
            sendChat(client, `§6Bed Wars §8| §f${stars}${p.displayname} §8(Khadow)`);
            if (mode.id !== 'overall') {
                sendChat(client, '\u00a77Khadow only provides a Bed Wars summary without individual modes.');
                return;
            }
            renderBedwarsModeStatRows(client, summary, {
                separateDetails: false, separatePerformance: false, available: key => Number.isFinite(summary[key])
            });
            return;
        }
        const bw = p.stats?.Bedwars || {};
        const stars = p.achievements?.bedwars_level || 0;
        const stats = collectBedwarsStats(bw, mode, data);
        const name = getRankedName(p);
        const line = '§8§m--------------------------------------------------';

        sendChat(client, `\n${line}`);
        const partial = Boolean(data.statsProvider);
        const sourceName = data.statsProvider === 'mcstats' ? 'MCStats' : 'Aurora';
        const level = !partial || Number.isFinite(p.achievements?.bedwars_level) ? bedwarsLevelPrefix(stars) : '';
        sendChat(client, `${level}${name}${avgPingBadge(data)}${isCached && !partial ? ' §8(Cached)' : ''}`);
        if (partial) {
            const date = new Date(data.statsUpdatedAt ?? NaN);
            sendChat(client, Number.isFinite(date.getTime())
                ? `§8${sourceName} cache · ${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
                : '§8${sourceName} cache · Update time unknown');
        }
        const modeAvailability = selected => {
            if (!partial) return undefined;
            const prefix = selected.prefix ? `${selected.prefix}_` : '';
            const fields = {
                kills: 'kills', deaths: 'deaths', beds: 'beds_broken', bedsLost: 'beds_lost',
                wins: 'wins', losses: 'losses', finals: 'final_kills', finalDeaths: 'final_deaths', games: 'games_played'
            };
            const ratios = { wlr: ['wins', 'losses'], fkdr: ['finals', 'finalDeaths'], kdr: ['kills', 'deaths'], bblr: ['beds', 'bedsLost'] };
            const has = key => Number.isFinite(bw[`${prefix}${fields[key]}_bedwars`]);
            return key => key === 'ws' ? Number.isFinite(bw[`${prefix}winstreak`])
                : ratios[key] ? ratios[key].every(has) : has(key);
        };
        renderStatsMetaBlock(client, data, stars);
        sendChat(client, '§r ');
        renderModeNav(client, p.displayname, 'BEDWARS', mode, null, {
            hoverForMode: (previewMode) => {
                if (partial) return '§7Open this mode to see available cached stats.';
                const previewStats = collectBedwarsStats(bw, previewMode, data);
                return formatBedwarsMiniCard(`Bedwars ${previewMode.label}`, previewStats);
            }
        });

        renderBedwarsModeStatRows(client, stats, { stars, separateDetails: false, separatePerformance: false, available: modeAvailability(mode) });
        sendChat(client, '§r ');

        if (detailed) {
            sendChat(client, '§r ');
            sendChat(client, '§6§lDetailed Modes');
            BEDWARS_MODE_DEFS.filter(m => m.id !== 'overall').forEach(m => {
                const s = collectBedwarsStats(bw, m, data);
                sendChat(client, `§6§l${m.label}`);
                renderBedwarsModeStatRows(client, s, { separateDetails: false, separatePerformance: false, available: modeAvailability(m) });
            });
        }

        sendChat(client, `${line}\n`);
    }

    function renderBedwarsSession(client, player, displayName, period, mode, root, periodData = {}, profileData = null, options = {}) {
        const bw = root.delta?.stats?.Bedwars || {};
        const stats = collectBedwarsStats(bw, mode, root);
        const overallSessionStats = collectBedwarsStats(bw, BEDWARS_MODE_DEFS[0], root);
        const profilePlayer = profileData?.player;
        const profileStars = profilePlayer?.achievements?.bedwars_level;
        const periodLabel = root.periodLabel || SESSION_PERIODS[period]?.label || titleCaseWords(period);
        const line = '§8§m--------------------------------------------------';
        const headerName = Number.isFinite(Number(profileStars))
            ? `${bedwarsLevelPrefix(profileStars)}${displayName}${avgPingBadge(profileData)}`
            : `${displayName}${avgPingBadge(profileData)}`;

        sendChat(client, `\n${line}`);
        sendChat(client, headerName);
        if (root.periodLabel) {
            sendChat(client, `§8${periodLabel}${root.snapshotWindow ? ` · ${root.snapshotWindow}` : ''}`);
        }
        if (options.showPeriodNav === false) sendChat(client, '§r ');
        if (options.showPeriodNav !== false) {
            renderPeriodNav(client, player, 'BEDWARS', mode, period, {
                hoverForPeriod: (previewPeriod) => sessionMiniCard('BEDWARS', mode, previewPeriod, periodData[previewPeriod])
            });
        }
        renderModeNav(client, player, 'BEDWARS', mode, period, {
            commandForMode: options.periodShortcut
                ? (previewMode) => `/${period} ${player} bw ${previewMode.short}`
                : undefined,
            hoverForMode: (previewMode) => {
                const previewStats = collectBedwarsStats(bw, previewMode, root);
                const previewLabel = SESSION_PERIODS[period]?.label || titleCaseWords(period);
                return formatBedwarsMiniCard(`Bedwars ${previewMode.label} - ${previewLabel}`, previewStats);
            }
        });
        if (options.showStats) {
            renderBedwarsModeStatRows(client, stats, {
                session: true,
                periodLabel,
                stars: Number.isFinite(Number(profileStars)) ? profileStars : null,
                sessionProgressStats: overallSessionStats
            });
        }
        sendChat(client, `${line}\n`);
    }

    return {
        renderBedwarsModeStatRows,
        renderBedwarsStats,
        renderBedwarsSession
    };
}

module.exports = { createBedwarsRender };
