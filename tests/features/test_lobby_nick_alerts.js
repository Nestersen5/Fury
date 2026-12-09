'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { sendChat, setChatPrefixAccent, stripAnsi } = require('../../features/minecraft_chat');
const { createLobbyNickAlerts, normalizeLobbyNickAlertDelay } = require('../../src/denick/lobbyNickAlerts');

function fixture(deliver, { getKnownDenick = () => null, isTeammate = () => false } = {}) {
    let now = 0;
    let eligible = true;
    const jobs = new Map();
    const messages = [];
    const settings = { lobbyNickAlertsEnabled: true, lobbyNickAlertsDelaySeconds: 1 };
    const detector = createLobbyNickAlerts({
        getSettings: () => settings,
        canCheck: () => eligible,
        isOwnName: name => name.toLowerCase() === 'localplayer',
        getKnownDenick,
        isTeammate,
        sendChat: deliver || (message => messages.push(stripAnsi(message))),
        setTimer(callback, delay) {
            const job = { callback, due: now + delay };
            jobs.set(job, job);
            return job;
        },
        clearTimer: job => jobs.delete(job)
    });
    detector.addProfile('local', 'LocalPlayer');
    return {
        ...detector, settings, messages,
        setEligible: value => { eligible = value; },
        advance(ms) {
            now += ms;
            for (const [job, { callback, due }] of jobs) {
                if (due > now) continue;
                jobs.delete(job);
                callback();
            }
        }
    };
}

test('tab comparison respects the deadline across 100 profile arrival times', () => {
    for (let offset = -50; offset <= 50; offset += 1) {
        if (offset === 0) continue;
        const lobby = fixture();
        lobby.observeChatLine('\u00a7b\u00a7kSomePlayer\u00a7e has joined (\u00a7b7\u00a7e/\u00a7b16\u00a7e)!');
        if (offset > 0) lobby.advance(1000);
        lobby.advance(offset > 0 ? offset : 1000 + offset);
        lobby.addProfile('other', '\u00a7kSOMEPLAYER');
        lobby.advance(1000);
        assert.deepEqual(lobby.messages, offset > 0 ? ['Pregame » Nick joined (1 nick in total)'] : [], `Tab offset ${offset} ms`);
    }
});

test('repeated joins restart the delay and count the name once', () => {
    const lobby = fixture();
    lobby.settings.lobbyNickAlertsDelaySeconds = 2;
    lobby.observeChatLine('Some-Name has joined (4/16)!');
    lobby.advance(1900);
    lobby.observeChatLine('SOME-NAME has joined (5/16)!');
    lobby.advance(1999);
    assert.deepEqual(lobby.messages, []);
    lobby.advance(1);
    lobby.advance(3000);
    assert.deepEqual(lobby.messages, ['Pregame » Nick joined (1 nick in total)']);
});

test('the chat packet colors the alert and omits the name even with the legacy setting', () => {
    const packets = [];
    setChatPrefixAccent('#55ff55');
    const lobby = fixture(message => sendChat({ write: (type, packet) => packets.push({ type, ...packet }) }, message));
    lobby.settings.lobbyNickAlertsShowName = true;
    for (const name of ['First', 'Second', 'Third']) lobby.observeChatLine(`${name} has joined (5/16)!`);
    lobby.advance(1000);

    assert.equal(packets.length, 3);
    const packet = packets.at(-1);
    assert.equal(packet.type, 'chat');
    assert.equal(packet.position, 0);
    const { extra } = JSON.parse(packet.message);
    assert.deepEqual(extra.map(({ text, color, bold }) => [text, color, Boolean(bold)]), [
        ['Pregame ', 'green', true],
        ['»', 'green', false],
        [' ', 'dark_gray', false],
        ['Nick joined ', 'light_purple', false],
        ['(', 'dark_gray', false],
        ['3', 'green', false],
        [' nicks in total)', 'dark_gray', false]
    ]);
});

test('only whole join lines for other players can trigger checks', () => {
    const lobby = fixture();
    for (const line of ['LOCALplayer has joined (8/16)!', 'Other: Ghost has joined (7/16)!',
        'Ghost joined the lobby!', 'Ghost has joined (7/16)! ', ' Ghost has joined (7/16)!']) {
        lobby.observeChatLine(line);
    }
    lobby.advance(1000);
    assert.deepEqual(lobby.messages, []);
});

test('only saved nicknames of current teammates are excluded from alerts and totals', () => {
    const savedNames = new Map([['partynick', 'PartyFriend'], ['opponentnick', 'Opponent'], ['silentnick', 'SilentFriend']]);
    const partyMembers = new Set(['PartyFriend', 'SilentFriend']);
    const lobby = fixture(undefined, {
        getKnownDenick: nick => ({ realName: savedNames.get(nick.toLowerCase()) }),
        isTeammate: (nick, realName) => partyMembers.has(realName) || nick === 'TeamNick' || nick === 'UnknownNick'
    });
    lobby.addProfile('silent', 'SilentNick');
    for (const nick of ['PARTYNICK', 'TeamNick', 'OpponentNick', 'UnknownNick']) {
        lobby.observeChatLine(`${nick} has joined (6/16)!`);
    }
    savedNames.set('teamnick', 'GameTeammate');
    lobby.advance(1000);
    assert.deepEqual(lobby.messages, [
        'Pregame » Nick joined (1 nick in total)',
        'Pregame » Nick joined (2 nicks in total)'
    ]);

    lobby.observeChatLine('PartyNick has joined (7/16)!');
    partyMembers.delete('PartyFriend');
    lobby.advance(1000);
    assert.equal(lobby.messages.at(-1), 'Pregame » Nick joined (3 nicks in total)');
});

test('departures, lobby changes, and disconnects cancel only their own checks', () => {
    const lobby = fixture();
    lobby.observeChatLine('LeftViaChat has joined (1/16)!');
    lobby.observeChatLine('LeftViaTab has joined (2/16)!');
    lobby.addProfile('leaver', 'leftviatab');
    lobby.removeProfile('leaver');
    lobby.observeChatLine('LEFTVIACHAT has quit!');
    lobby.addProfile('normal', 'PlayerStillInTab');
    lobby.observeChatLine('ActuallyMissing has joined (3/16)!');
    lobby.advance(1000);
    lobby.observeChatLine('FromOldLobby has joined (4/16)!');
    lobby.reset();
    lobby.observeChatLine('PlayerStillInTab has joined (5/16)!');
    lobby.advance(1000);
    lobby.clear();
    lobby.observeChatLine('NoRosterYet has joined (6/16)!');
    lobby.advance(1000);
    assert.deepEqual(lobby.messages, ['Pregame » Nick joined (1 nick in total)']);
});

test('the total counts distinct alerts until the lobby resets', () => {
    const lobby = fixture();
    lobby.observeChatLine('First has joined (2/16)!');
    lobby.advance(1000);
    lobby.observeChatLine('First has quit!');
    lobby.observeChatLine('FIRST has joined (2/16)!');
    lobby.advance(1000);
    assert.equal(lobby.messages.at(-1), 'Pregame » Nick joined (1 nick in total)');

    lobby.observeChatLine('Cancelled has joined (3/16)!');
    lobby.cancelPending();
    lobby.advance(1000);
    lobby.observeChatLine('Second has joined (4/16)!');
    lobby.advance(1000);
    assert.equal(lobby.messages.at(-1), 'Pregame » Nick joined (2 nicks in total)');

    lobby.reset();
    lobby.observeChatLine('First has joined (2/16)!');
    lobby.advance(1000);
    assert.equal(lobby.messages.at(-1), 'Pregame » Nick joined (1 nick in total)');
});

test('checks respect disabled settings and ineligible game state both before and after scheduling', () => {
    const lobby = fixture();
    lobby.settings.lobbyNickAlertsEnabled = false;
    lobby.observeChatLine('WhileDisabled has joined (2/16)!');
    lobby.settings.lobbyNickAlertsEnabled = true;
    lobby.setEligible(false);
    lobby.observeChatLine('WhileInGame has joined (2/16)!');
    lobby.setEligible(true);
    lobby.advance(1000);
    lobby.observeChatLine('BeforeDisabled has joined (2/16)!');
    lobby.settings.lobbyNickAlertsEnabled = false;
    lobby.advance(1000);
    lobby.settings.lobbyNickAlertsEnabled = true;
    lobby.observeChatLine('BeforeGame has joined (2/16)!');
    lobby.setEligible(false);
    lobby.advance(1000);
    assert.deepEqual(lobby.messages, []);
});

test('a full pending queue still refreshes repeated joins', () => {
    const lobby = fixture();
    for (let i = 0; i < 64; i += 1) lobby.observeChatLine(`Alias${i} has joined (2/16)!`);
    lobby.advance(500);
    lobby.observeChatLine('TooMany has joined (3/16)!');
    lobby.observeChatLine('ALIAS0 has joined (4/16)!');
    lobby.advance(500);
    assert.equal(lobby.messages.length, 63);
    lobby.advance(500);
    assert.equal(lobby.messages.length, 64);
    assert.equal(lobby.messages.at(-1), 'Pregame » Nick joined (64 nicks in total)');
});

test('the delay only accepts launcher choices and defaults safely for malformed settings', () => {
    for (const value of [undefined, null, true, false, 0, 4, Infinity, '0', '2.5', [2], { toString: null, valueOf: null }]) {
        assert.equal(normalizeLobbyNickAlertDelay(value), 1);
    }
    for (const value of [1, 2, 3]) {
        assert.equal(normalizeLobbyNickAlertDelay(value), value);
        assert.equal(normalizeLobbyNickAlertDelay(String(value)), value);
    }
});
