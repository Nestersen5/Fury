'use strict';

const { getFkdrColor } = require('../stats/colors.js');
const { stripAnsi } = require('../../features/minecraft_chat.js');
const { isUrchinDeveloperNotice } = require('../stats/urchinNotice.js');
const { hasListedCheats } = require('../stats/tagReasonLabels.js');
const { parseOverlayUrchinTag } = require('../overlay/tags.js');
const { nametagTagCategory, stripNametagIconGlyphs } = require('../overlay/nametags.js');
const { formatBedwarsPrestige } = require('../stats/format.js');
const { createPregameCountdown } = require('./pregameCountdown.js');
const chatController = require('../../features/chat_controller.js');
const { createFeatureStatus } = require('../../features/feature_panel.js');

// Auto-dodger extracted from proxy.js. While in a Bedwars pregame lobby, when a
// chatting player matches a configured dodge condition (tagged, nicked, or a
// separate stat threshold), schedule a /l (leave) so we dodge before the game
// starts.
//
// Leave instantly or wait until the countdown reaches the safe pre-start
// boundary, allowing cancellation while waiting. Never leave an active game.
//
// All collaborators are injected. Per-connection state (pendingDodge,
// pregameCountdown) lives inside the instance, so create one per connection
// (mirrors createAutoGamblerSession in proxy.js).

// Leave enough room for the shared command lane's pacing and network delay.
const SAFETY_BUFFER_SECONDS = 2;
const DODGE_INCLUDE_PRESETS = new Set(['all_on', 'custom']);

function createAutoDodger(deps) {
    const {
        sendChat,
        sendLeaveCommand,
        isPregameActive,
        isGameActive,
        getPregameSessionId,
        isEnabled,
        getLeaveMode = () => 'before_start',
        getDodgeSettings,
        applyConfig,
        compactTagName,
        isPartyMember = () => false,
        isPartyRosterUsable = () => true,
        getKnownDenick = () => null,
        // Injectable clock so tests can pin the countdown math; live use
        // always runs on Date.now.
        now = Date.now
    } = deps;

    let pendingDodge = null;
    const pregameCountdown = createPregameCountdown({ isPregameActive, now });
    // Snapshot of the user's Custom include selection, captured the moment they
    // switch to All. Switching back to Custom restores from this snapshot so
    // their original choices come back. In-memory only — if the proxy restarts
    // while All is active, switching back to Custom leaves the booleans where
    // they were persisted (all true).
    let customIncludeSnapshot = null;

    function numberOr(value, fallback) {
        const number = Number(value);
        return Number.isFinite(number) ? number : fallback;
    }

    function normalizeIncludePreset(value) {
        const clean = String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
        return DODGE_INCLUDE_PRESETS.has(clean) ? clean : 'custom';
    }

    function getSettings() {
        const raw = typeof getDodgeSettings === 'function' ? (getDodgeSettings() || {}) : {};
        const includePreset = normalizeIncludePreset(raw.includePreset);
        const customSettings = {
            taggedPlayers: raw.taggedPlayers !== undefined ? Boolean(raw.taggedPlayers) : true,
            nickedPlayers: raw.nickedPlayers !== undefined ? Boolean(raw.nickedPlayers) : false,
            statThreats: raw.statThreats !== undefined ? Boolean(raw.statThreats) : false
        };
        const presetSettings = includePreset === 'all_on'
            ? { taggedPlayers: true, nickedPlayers: true, statThreats: true }
            : customSettings;
        return {
            includePreset,
            ...presetSettings,
            minFkdr: Math.max(0, numberOr(raw.minFkdr, 3)),
            minStars: Math.max(0, numberOr(raw.minStars, 1000))
        };
    }

    function getReportDodgeTag(rawTag) {
        const report = parseOverlayUrchinTag(rawTag);
        if (!report) return '';
        // Keep the provider's classification. The display parser can call a
        // report Caution solely because its reason contains the boilerplate.
        const derived = String(rawTag.tooltip || '').split('(')[0].trim();
        const value = stripNametagIconGlyphs(stripAnsi(derived || report.value)).replace(/[\[\]]/g, '').trim();
        const category = nametagTagCategory(value);
        if (category === 'account' || category === 'blacklisted') return '';
        if (/^replays?(?: needed)?$/i.test(value)) return '';
        if (category === 'caution' && !hasListedCheats(report.reasons)) return '';
        return compactTagName(value);
    }

    // Evaluate every genuine report: exempt tags cannot hide another report.
    // API developer notices remain excluded regardless of their wording.
    function getUrchinDodgeTag(urchin) {
        if (!urchin) return '';
        const rawTags = Array.isArray(urchin.rawTags) ? urchin.rawTags : [];
        const genuine = rawTags.filter((tag) => {
            const tooltip = String(tag?.tooltip || '');
            if (!tooltip.toLowerCase().includes('added by')) return false;
            return !isUrchinDeveloperNotice(tooltip);
        });
        if (genuine.length > 0) {
            for (let index = genuine.length - 1; index >= 0; index--) {
                const tag = getReportDodgeTag(genuine[index]);
                if (tag) return tag;
            }
            return '';
        }
        // No genuine report tags. If the notice is present among rawTags (or is
        // what the pre-derived tag came from), there is nothing to dodge.
        if (rawTags.some((tag) => isUrchinDeveloperNotice(String(tag?.tooltip || '')))) return '';
        if (isUrchinDeveloperNotice(String(urchin.tag || ''))) return '';
        return getReportDodgeTag({ tooltip: urchin.tag });
    }

    function hasKnownDenick(knownDenick) {
        return Boolean(String(knownDenick?.realName || knownDenick?.realIGN || '').trim());
    }

    function getDodgeTagReason(data, knownDenick = null) {
        // A nick we have already resolved in the denick list is evaluated with
        // its real profile. Do not discard that profile's tag merely because
        // the chat-facing alias is still marked as nicked.
        if (!data || data.lookupFailed || (data.isNicked && !hasKnownDenick(knownDenick))) return null;
        const urchinTag = getUrchinDodgeTag(data.urchin);
        if (urchinTag) return `§cUrchin §f${urchinTag}`;
        return null;
    }

    function getBedwarsStats(data) {
        const player = data?.player || {};
        const bw = player.stats?.Bedwars || {};
        const stars = numberOr(player.achievements?.bedwars_level, 0);
        const finalKills = numberOr(bw.final_kills_bedwars, 0);
        const finalDeaths = numberOr(bw.final_deaths_bedwars, 0);
        const aurora = data?.statsProvider === 'aurora';
        return {
            stars: aurora && !Number.isFinite(player.achievements?.bedwars_level) ? null : stars,
            fkdr: aurora && ![bw.final_kills_bedwars, bw.final_deaths_bedwars].every(Number.isFinite)
                ? null : finalKills / Math.max(finalDeaths, 1)
        };
    }

    function getDodgeStatThreatReason(data, knownDenick = null) {
        if (!data || data.lookupFailed || (data.isNicked && !hasKnownDenick(knownDenick)) || !data.player) return null;
        const settings = getSettings();
        const stats = getBedwarsStats(data);
        const matches = [];
        if (stats.fkdr !== null && stats.fkdr >= settings.minFkdr) matches.push(`FKDR ${stats.fkdr.toFixed(2)}`);
        if (stats.stars !== null && stats.stars >= settings.minStars) matches.push(`${Math.round(stats.stars)}★`);
        return matches.length ? `§6Stats §f${matches.join(' / ')}` : null;
    }

    function getDodgeReason(data, knownDenick = null) {
        const settings = getSettings();
        if (settings.taggedPlayers) {
            const tagReason = getDodgeTagReason(data, knownDenick);
            if (tagReason) return tagReason;
        }
        // Known denicks are treated as their real account, not as an
        // automatically-dodgeable unknown nick. This means they can still
        // trigger the enabled tag/stat filters after their real profile loads.
        if (settings.nickedPlayers && data && !data.lookupFailed && data.isNicked && !hasKnownDenick(knownDenick)) {
            return '§cNicked player';
        }
        if (settings.statThreats) {
            const statReason = getDodgeStatThreatReason(data, knownDenick);
            if (statReason) return statReason;
        }
        return null;
    }

    function noteScoreboard(scoreboardText) {
        if (pregameCountdown.note(scoreboardText)) refreshPendingDodge();
    }

    function noteChat(text) {
        if (pregameCountdown.noteChat(text)) refreshPendingDodge();
    }

    function refreshPendingDodge() {
        if (!pendingDodge || pendingDodge.queued || getLeaveMode() === 'instant') return;
        const plan = pendingDodge;
        clearTimeout(plan.timer);
        schedulePlan(plan);
    }

    function estimateSecondsRemaining() {
        return pregameCountdown.estimateSecondsRemaining();
    }

    function effectiveDelaySeconds() {
        if (getLeaveMode() === 'instant') return 0;
        const remaining = estimateSecondsRemaining();
        return remaining === null ? null : Math.max(0, remaining - SAFETY_BUFFER_SECONDS);
    }

    function schedulePlan(plan) {
        const delaySeconds = effectiveDelaySeconds();
        plan.dueAt = delaySeconds === null ? null : now() + delaySeconds * 1000;
        plan.timer = delaySeconds === null ? null : setTimeout(() => executeDodge(plan), delaySeconds * 1000);
    }

    function canExecuteDodge(plan) {
        if (pendingDodge !== plan || plan.controller.signal.aborted) return false;
        if (plan.sessionId !== getPregameSessionId() || !isPregameActive() || isGameActive()) return false;
        // Party updates and denick results can arrive during the delay. A
        // scheduled match is not authority to leave over a current teammate.
        if (!isEnabled() || !isPartyRosterUsable()
            || isPartyTarget(plan.player, getKnownDenick(plan.player) || plan.knownDenick)) return false;
        return Boolean(getDodgeReason(plan.data, getKnownDenick(plan.player) || plan.knownDenick));
    }

    function revalidate() {
        if (pendingDodge && !pendingDodge.dispatched && !canExecuteDodge(pendingDodge)) {
            cancel('settings changed', { announce: false });
        }
    }

    function executeDodge(plan) {
        if (pendingDodge !== plan || plan.queued) return;
        const complete = () => { if (pendingDodge === plan) pendingDodge = null; };
        if (!canExecuteDodge(plan)) { complete(); return; }
        plan.queued = true;
        sendChat(`§b§lDodge §8» §cLeaving lobby §7— §f${plan.player} §7matched auto-dodge (${plan.reason}§7).`);
        try {
            // The shared command lane may add a pacing delay. Keep the same
            // guard on dispatch so a party update in that gap also wins.
            const result = sendLeaveCommand(() => {
                if (!canExecuteDodge(plan)) { complete(); return false; }
                plan.dispatched = true;
                return true;
            }, { signal: plan.controller.signal });
            if (result && typeof result.then === 'function') result.then(complete, error => {
                complete();
                sendChat(`§b§lDodge §8» §cFailed to send leave command: §f${error.message || 'unknown error'}`);
            });
            else complete();
        } catch (error) {
            complete();
            sendChat(`§b§lDodge §8» §cFailed to send leave command: §f${error.message || 'unknown error'}`);
        }
    }

    function cancel(reason, { announce = true } = {}) {
        if (!pendingDodge || pendingDodge.dispatched) return false;
        clearTimeout(pendingDodge.timer);
        const cancelled = pendingDodge;
        pendingDodge = null;
        cancelled.controller.abort();
        if (announce) {
            sendChat(`§b§lDodge §8» §7Cancelled dodge of §f${cancelled.player}§7${reason ? ` §8(${reason})` : ''}.`);
        }
        return true;
    }

    function reset() {
        cancel('reset', { announce: false });
        pregameCountdown.reset();
    }

    function isPartyTarget(name, knownDenick) {
        if (isPartyMember(name)) return true;
        const realName = String(knownDenick?.realName || knownDenick?.realIGN || '').trim();
        return Boolean(realName && isPartyMember(realName));
    }

    function maybeSchedule(name, profile, options = {}) {
        if (!isEnabled() || !isPregameActive() || isGameActive()) return;
        if (pendingDodge) return; // first matching player wins; later triggers are ignored
        // A partial roster after joining or a leader change is not evidence
        // that a missing name is an opponent. Wait for /p list to confirm it
        // before acting on a party member's tag or stats.
        if (!isPartyRosterUsable()) return;
        const knownDenick = options.knownDenick || getKnownDenick(name) || null;
        // Party tracking sees the real IGN, while pregame chat sees the nick.
        // Resolve that mismatch before deciding whether this is an opponent.
        if (isPartyTarget(name, knownDenick)) return;
        const reason = getDodgeReason(profile?.data, knownDenick);
        if (!reason) return;

        const delaySeconds = effectiveDelaySeconds();
        const plan = {
            player: name,
            knownDenick,
            data: profile.data,
            reason,
            controller: new AbortController(),
            queued: false,
            dispatched: false,
            sessionId: getPregameSessionId(),
            timer: null,
            dueAt: null
        };
        pendingDodge = plan;
        schedulePlan(plan);

        if (delaySeconds === 0) return; // immediate leave announces on the next tick

        sendChat(`§b§lDodge §8» §e${name} §7matched auto-dodge (${reason}§7). Leaving just before the game starts.`);
        sendChat({
            text: '',
            extra: [
                { text: 'Dodge ', color: 'aqua', bold: true },
                { text: '» ', color: 'gray' },
                { text: 'Click ', color: 'white' },
                {
                    text: '[Cancel]',
                    color: 'red',
                    bold: true,
                    clickEvent: { action: 'run_command', value: '/dodge cancel' },
                    hoverEvent: {
                        action: 'show_text',
                        value: `Cancel auto-dodge of ${name}.`
                    }
                },
                { text: ' to stay in this lobby.', color: 'white' }
            ]
        });
    }

    function onGameStart() {
        if (!pendingDodge) return;
        sendChat(`§b§lDodge §8» §cThe game started before Fury could leave §7(§f${pendingDodge.player}§7). Use §e/dodge timing instant §7to leave as soon as a player matches.`);
        cancel('game started', { announce: false });
    }

    function normalizeDodgeIncludeName(name) {
        const clean = String(name || '').toLowerCase().trim();
        if (['tag', 'tags', 'tagged'].includes(clean)) return 'taggedPlayers';
        if (['nick', 'nicks', 'nicked'].includes(clean)) return 'nickedPlayers';
        if (['threat', 'threats', 'stat', 'stats'].includes(clean)) return 'statThreats';
        if (['all', 'everything'].includes(clean)) return 'all';
        return '';
    }

    function onOffValue(value) {
        const clean = String(value || '').toLowerCase().trim();
        if (['on', 'enable', 'enabled', 'true', 'yes'].includes(clean)) return true;
        if (['off', 'disable', 'disabled', 'false', 'no'].includes(clean)) return false;
        return null;
    }

    function applyPresetTransition(targetPreset, options = {}) {
        const current = getSettings();
        if (targetPreset === 'all_on') {
            if (current.includePreset !== 'all_on') {
                // Save the user's current Custom selection so we can restore it
                // when they switch back. Take the snapshot from the *stored*
                // booleans (not getSettings' override) so we don't snapshot
                // all-true derived values.
                const raw = typeof getDodgeSettings === 'function' ? (getDodgeSettings() || {}) : {};
                customIncludeSnapshot = {
                    taggedPlayers: Boolean(raw.taggedPlayers),
                    nickedPlayers: Boolean(raw.nickedPlayers),
                    statThreats: Boolean(raw.statThreats)
                };
            }
            applyConfig({
                includePreset: 'all_on',
                taggedPlayers: true,
                nickedPlayers: true,
                statThreats: true
            });
            return;
        }
        if (targetPreset === 'custom') {
            const patch = { includePreset: 'custom' };
            if (options.allOff) {
                patch.taggedPlayers = false;
                patch.nickedPlayers = false;
                patch.statThreats = false;
                customIncludeSnapshot = { taggedPlayers: false, nickedPlayers: false, statThreats: false };
            } else if (customIncludeSnapshot) {
                patch.taggedPlayers = customIncludeSnapshot.taggedPlayers;
                patch.nickedPlayers = customIncludeSnapshot.nickedPlayers;
                patch.statThreats = customIncludeSnapshot.statThreats;
            }
            applyConfig(patch);
            return;
        }
        applyConfig({ includePreset: targetPreset });
    }

    function normalizePresetCommand(value) {
        const clean = String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
        if (['all', 'all_on', 'on', 'enabled'].includes(clean)) return 'all_on';
        if (['custom', 'manual'].includes(clean)) return 'custom';
        return '';
    }

    function createControllerPanel() {
        return createFeatureStatus({
            sendLine: sendChat,
            title: 'Auto Dodge',
            subtitle: 'PREGAME SAFETY',
            section: 'safety',
            helpTopic: 'dodge'
        });
    }

    function renderAdjustRow(panel, labelText, valueText, downCommand, upCommand, editCommand, canDown, canUp, hoverBase) {
        panel.row([
            panel.label(labelText),
            chatController.component(String(valueText).padEnd(8), 'white'),
            ...panel.action('-', canDown ? downCommand : null, canDown ? `Lower ${hoverBase}.` : 'Already at minimum.', { locked: !canDown }),
            chatController.text(' ', panel.colors.quiet),
            ...panel.action('edit', editCommand, `Type a new ${hoverBase}.`, { action: 'suggest_command' }),
            chatController.text(' ', panel.colors.quiet),
            ...panel.action('+', canUp ? upCommand : null, canUp ? `Raise ${hoverBase}.` : 'Already at maximum.', { locked: !canUp })
        ]);
    }

    function sendController() {
        const settings = getSettings();
        const enabled = isEnabled();
        const leaveMode = getLeaveMode();
        const includeLocked = settings.includePreset !== 'custom';
        const pending = pendingDodge ? pendingDodge.player : null;
        const lockedHover = includeLocked
            ? ['Preset "All" locks this option.', 'Switch to Custom to edit.']
            : null;
        const panel = createControllerPanel();

        const fkdr = settings.minFkdr;
        const stars = Math.round(settings.minStars);
        const fkdrDown = Math.max(0, Number((fkdr - 0.5).toFixed(2)));
        const fkdrUp = Number((fkdr + 0.5).toFixed(2));
        const starsDown = Math.max(0, stars - 50);
        const starsUp = stars + 50;

        panel.open();
        panel.section('Overview');
        panel.toggleRow('Power', enabled, '/dodge on', '/dodge off',
            'Leave a risky BedWars pregame when an included threat is found.');
        panel.valueRow('Pending leave', pending || 'none', {
            color: pending ? panel.colors.value : panel.colors.quiet
        });

        panel.section('Players to dodge');
        panel.row([
            panel.label('Preset'),
            ...panel.pick('All', settings.includePreset === 'all_on', '/dodge preset all', 'Include tagged, nicked, and stat threats.'),
            chatController.text(' ', panel.colors.quiet),
            ...panel.pick('Custom', settings.includePreset === 'custom', '/dodge preset custom', 'Pick include options yourself.')
        ]);
        panel.row([
            panel.label('Include'),
            ...panel.flag('Tagged', settings.taggedPlayers,
                includeLocked ? null : `/dodge include tagged ${settings.taggedPlayers ? 'off' : 'on'}`,
                lockedHover || (settings.taggedPlayers ? 'Click to exclude tagged players.' : 'Click to include tagged players.'),
                { locked: includeLocked }),
            chatController.text(' ', panel.colors.quiet),
            ...panel.flag('Nicked', settings.nickedPlayers,
                includeLocked ? null : `/dodge include nicks ${settings.nickedPlayers ? 'off' : 'on'}`,
                lockedHover || (settings.nickedPlayers ? 'Click to exclude nicked players.' : 'Click to include nicked players.'),
                { locked: includeLocked }),
            chatController.text(' ', panel.colors.quiet),
            ...panel.flag('Stat Threats', settings.statThreats,
                includeLocked ? null : `/dodge include threats ${settings.statThreats ? 'off' : 'on'}`,
                lockedHover || (settings.statThreats ? 'Click to ignore stat thresholds.' : 'Click to dodge players above stat thresholds.'),
                { locked: includeLocked })
        ]);

        panel.section('Timing');
        panel.valueRow('Leave timing', leaveMode === 'instant' ? 'Instantly' : 'Before game starts');

        panel.section('Threat rules');
        renderAdjustRow(panel, 'FKDR >=', `${getFkdrColor(fkdr)}${fkdr.toFixed(2)}`,
            `/dodge threat fkdr ${fkdrDown}`, `/dodge threat fkdr ${fkdrUp}`, '/dodge threat fkdr ',
            fkdr > 0, true, 'FKDR threshold');
        renderAdjustRow(panel, 'Stars >=', formatBedwarsPrestige(stars),
            `/dodge threat stars ${starsDown}`, `/dodge threat stars ${starsUp}`, '/dodge threat stars ',
            stars > 0, true, 'star threshold');

        if (pending) {
            panel.section('Current action');
            panel.row([
                ...panel.action(`Cancel ${pending}`, '/dodge cancel', `Cancel auto-dodge of ${pending}.`, { color: 'red' })
            ]);
        }
        panel.close();
    }

    function settingsLine() {
        revalidate();
        sendController();
    }

    function handleCommand(args) {
        const subCmd = String(args[1] || 'status').toLowerCase();
        if (subCmd === 'cancel' || subCmd === 'stay') {
            if (!cancel('manual', { announce: true })) {
                sendChat('§b§lDodge §8» §7No dodge is pending.');
            }
        }
        else if (['on', 'enable', 'enabled', 'true'].includes(subCmd)) {
            applyConfig({ enabled: true });
            settingsLine();
        }
        else if (['off', 'disable', 'disabled', 'false'].includes(subCmd)) {
            applyConfig({ enabled: false });
            cancel('disabled', { announce: false });
            settingsLine();
        }
        else if (subCmd === 'timing') {
            const mode = String(args[2] || '').toLowerCase();
            if (!['instant', 'before_start'].includes(mode)) {
                sendChat('§b§lDodge §8» §7Usage: §e/dodge timing instant|before_start');
                return;
            }
            applyConfig({ leaveMode: mode });
            if (pendingDodge && !pendingDodge.queued) {
                clearTimeout(pendingDodge.timer);
                schedulePlan(pendingDodge);
            }
            settingsLine();
        }
        else if (subCmd === 'delay') {
            sendChat('§b§lDodge §8» §7Leave delay has been replaced. Use §e/dodge timing instant|before_start§7.');
        }
        else if (subCmd === 'include') {
            const includeName = normalizeDodgeIncludeName(args[2]);
            const desired = onOffValue(args[3]);
            if (!includeName || desired === null) {
                sendChat('§b§lDodge §8» §7Usage: §e/dodge include <tagged|nicks|threats|all> on|off');
                return;
            }
            if (includeName === 'all') {
                applyPresetTransition(desired ? 'all_on' : 'custom', { allOff: !desired });
            } else {
                // Individual flag edit always lands in Custom mode. If we were
                // in All, restore the snapshot first so the unrelated flags
                // come back to their pre-All values, then overlay the change.
                const current = getSettings();
                const patch = { includePreset: 'custom', [includeName]: desired };
                if (current.includePreset === 'all_on' && customIncludeSnapshot) {
                    patch.taggedPlayers = customIncludeSnapshot.taggedPlayers;
                    patch.nickedPlayers = customIncludeSnapshot.nickedPlayers;
                    patch.statThreats = customIncludeSnapshot.statThreats;
                    patch[includeName] = desired;
                }
                applyConfig(patch);
                // Refresh the snapshot to mirror the new Custom state.
                const next = getSettings();
                customIncludeSnapshot = {
                    taggedPlayers: next.taggedPlayers,
                    nickedPlayers: next.nickedPlayers,
                    statThreats: next.statThreats
                };
            }
            settingsLine();
        }
        else if (subCmd === 'preset') {
            const preset = normalizePresetCommand(args[2]);
            if (!preset) {
                sendChat('§b§lDodge §8» §7Usage: §e/dodge preset <all|custom>');
                return;
            }
            applyPresetTransition(preset);
            settingsLine();
        }
        else if (subCmd === 'threat') {
            const metric = String(args[2] || '').toLowerCase();
            const value = Number(args[3]);
            if (!['fkdr', 'star', 'stars'].includes(metric) || !Number.isFinite(value) || value < 0) {
                sendChat('§b§lDodge §8» §7Usage: §e/dodge threat fkdr <number> §7or §e/dodge threat stars <number>');
                return;
            }
            if (metric === 'fkdr') {
                applyConfig({ minFkdr: value });
            } else {
                applyConfig({ minStars: value });
            }
            settingsLine();
        }
        else if (subCmd === 'info') {
            sendChat('§b§lDodge §8» §7Preset §aAll§7 locks the include row. Use §eCustom§7 to edit individual include options.');
            sendChat('§b§lDodge §8» §7Yellow controls edit values or perform actions. Stat threats use the FKDR/stars thresholds shown in the controller.');
        }
        else if (subCmd === 'status') {
            settingsLine();
        }
        else {
            sendChat('§cUsage: /dodge on|off|preset <all|custom>|timing instant|before_start|include <tagged|nicks|threats|all> on|off|threat fkdr/stars <n>|cancel|status');
        }
    }

    function getDebugState() {
        const remaining = estimateSecondsRemaining();
        const settings = getSettings();
        return {
            autoDodge: isEnabled() ? `on/${getLeaveMode()}` : 'off',
            autoDodgeFilters: [
                settings.taggedPlayers && 'tagged',
                settings.nickedPlayers && 'nicks',
                settings.statThreats && `stats(fkdr>=${settings.minFkdr.toFixed(2)},stars>=${Math.round(settings.minStars)})`
            ].filter(Boolean).join(',') || 'none',
            autoDodgePreset: settings.includePreset,
            pendingDodge: pendingDodge ? pendingDodge.player : 'none',
            pregameSecondsLeft: remaining === null ? 'unknown' : Math.max(0, Math.round(remaining))
        };
    }

    return {
        maybeSchedule,
        cancel,
        reset,
        noteScoreboard,
        noteChat,
        onGameStart,
        revalidate,
        handleCommand,
        getDebugState
    };
}

module.exports = { createAutoDodger };
