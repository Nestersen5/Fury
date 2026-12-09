'use strict';

const { stripAnsi } = require('../../features/minecraft_chat');

const JOIN_LINE = /^(\S+) has joined \(\d+\/\d+\)!$/;
const LEAVE_LINE = /^(\S+) has quit!$/;
const MAX_PENDING = 64;

function normalizeLobbyNickAlertDelay(value) {
    if (value === 2 || value === '2') return 2;
    if (value === 3 || value === '3') return 3;
    return 1;
}

function createLobbyNickAlerts({ getSettings, canCheck, isOwnName, getKnownDenick, isTeammate, sendChat,
    setTimer = setTimeout, clearTimer = clearTimeout }) {
    // The client keeps these profiles across respawns. Pending checks are
    // scoped to a lobby, but the upstream ADD/REMOVE list is connection-scoped.
    const tabNames = new Map();
    const pending = new Map();
    const detectedNickNames = new Set();

    function cancel(key) {
        if (!pending.has(key)) return;
        clearTimer(pending.get(key));
        pending.delete(key);
    }

    function addProfile(uuid, name) {
        tabNames.set(uuid, stripAnsi(name).toLowerCase());
    }

    function removeProfile(uuid) {
        const key = tabNames.get(uuid);
        if (key) cancel(key);
        tabNames.delete(uuid);
    }

    function cancelPending() {
        for (const timer of pending.values()) clearTimer(timer);
        pending.clear();
    }

    function reset() {
        cancelPending();
        detectedNickNames.clear();
    }

    function clear() {
        reset();
        tabNames.clear();
    }

    function observeChatLine(text) {
        const settings = getSettings();
        if (!settings.lobbyNickAlertsEnabled || !canCheck()) return;
        const line = stripAnsi(text);
        const leave = LEAVE_LINE.exec(line);
        if (leave) {
            cancel(leave[1].toLowerCase());
            return;
        }

        const join = JOIN_LINE.exec(line);
        if (!join || isOwnName(join[1])) return;
        const [, name] = join;
        const key = name.toLowerCase();
        cancel(key);
        if (pending.size >= MAX_PENDING) return;

        pending.set(key, setTimer(() => {
            pending.delete(key);
            const current = getSettings();
            if (!current.lobbyNickAlertsEnabled || !canCheck() || !tabNames.size || isOwnName(name)) return;
            for (const tabName of tabNames.values()) {
                if (tabName === key) return;
            }
            const realName = getKnownDenick(name)?.realName;
            if (realName && isTeammate(name, realName)) return;
            detectedNickNames.add(key);
            const count = detectedNickNames.size;
            const label = count === 1 ? 'nick' : 'nicks';
            sendChat(`\u00a7b\u00a7lPregame \u00a78\u00bb \u00a7dNick joined \u00a78(\u00a7a${count}\u00a78 ${label} in total)`);
        }, settings.lobbyNickAlertsDelaySeconds * 1000));
    }

    return { observeChatLine, addProfile, removeProfile, cancelPending, reset, clear };
}

module.exports = { createLobbyNickAlerts, normalizeLobbyNickAlertDelay };
