'use strict';
const REPOSITORY_ROOT = require('path').resolve(__dirname, '../..');

// Real proxy process + Minecraft protocol sockets, isolated data and loopback
// upstream. A 1.8 client draws prefix + name + suffix from the one team holding
// a name, so a player left in no team renders plain white. The client model
// below follows Scoreboard/NetHandlerPlayClient: creating a team that exists
// drops the whole packet, adding to a missing team does nothing.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mc = require('minecraft-protocol');
const { unusedPorts, cleanEnvironment, startChild, stopChild, assertRunning, eventually, getJson } = require('../../scripts/smoke_packaged_app');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function createClientTeams() {
    const teams = new Map(), owners = new Map(), rejected = [];
    const addPlayers = (team, players = []) => {
        for (const player of players) {
            const previous = owners.get(player);
            if (previous) teams.get(previous)?.players.delete(player);
            owners.set(player, team);
            teams.get(team).players.add(player);
        }
    };
    return {
        rejected,
        apply(packet) {
            const { team, mode } = packet;
            if (mode === 0) {
                if (teams.has(team)) { rejected.push(`create existing ${team}`); return; }
                teams.set(team, { prefix: packet.prefix, suffix: packet.suffix, visibility: packet.nameTagVisibility, players: new Set() });
                addPlayers(team, packet.players);
            } else if (mode === 1) {
                for (const player of teams.get(team)?.players || []) owners.delete(player);
                teams.delete(team);
            } else if (mode === 2) {
                if (!teams.has(team)) { rejected.push(`update missing ${team}`); return; }
                Object.assign(teams.get(team), { prefix: packet.prefix, suffix: packet.suffix, visibility: packet.nameTagVisibility });
            } else if (mode === 3) {
                if (teams.has(team)) addPlayers(team, packet.players);
            } else if (mode === 4) {
                for (const player of packet.players || []) {
                    if (owners.get(player) !== team) { rejected.push(`remove ${player} from ${team}`); return; }
                    owners.delete(player);
                    teams.get(team).players.delete(player);
                }
            }
        },
        teamOf: name => owners.get(name) || null,
        visibilityOf: name => teams.get(owners.get(name))?.visibility,
        prefixOf: name => teams.get(owners.get(name))?.prefix ?? null,
        render: name => owners.has(name) ? `${teams.get(owners.get(name)).prefix}${name}${teams.get(owners.get(name)).suffix}` : name
    };
}

(async () => {
    const root = REPOSITORY_ROOT;
    const auroraOnly = process.argv.includes('--aurora-only');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fury-duels-nametags-'));
    const clockFile = path.join(directory, 'advance-clock');
    const [directPort, failoverPort, healthPort, upstreamPort, cosmeticPort, blockedPort] = await unusedPorts(6);
    fs.writeFileSync(path.join(directory, 'server_config.json'), JSON.stringify({ proxyCustomPort: 0, proxyDirectPort: directPort, proxyFailoverPort: failoverPort, healthPort, proxyDirectHost: '127.0.0.1', proxyFailoverHost: '127.0.0.1' }));
    fs.writeFileSync(path.join(directory, 'features_config.json'), JSON.stringify({ apiKillSwitchEnabled: !auroraOnly, autoSkinDenickEnabled: false, autoStatsDenickEnabled: false, tabStatsEnabled: true, nametagOverlayEnabled: true,
        lobbyNickAlertsEnabled: true, lobbyNickAlertsDelaySeconds: 1,
        ...(auroraOnly ? { tabStatsDuelsFields: ['name', 'wlr', 'kdr', 'ws'] } : {}) }));
    if (auroraOnly) fs.writeFileSync(path.join(directory, 'statmod_key.txt'), 'Aurora API key: aurora-fixture\n');
    const preload = path.join(directory, 'offline-fixture.js');
    fs.writeFileSync(preload, `const fs = require('fs');
const mc = require(${JSON.stringify(require.resolve('minecraft-protocol'))});
const createServer = mc.createServer, createClient = mc.createClient;
mc.createServer = options => createServer({ ...options, host: '127.0.0.1', 'online-mode': false });
mc.createClient = options => createClient({ ...options, host: '127.0.0.1', port: ${upstreamPort}, auth: 'offline' });
require(${JSON.stringify(path.join(root, 'src/accounts/connectionAuth.js'))}).hasSavedLogin = () => true;
// Jumps the proxy's clock on demand so the roster age limit can pass quickly.
const now = Date.now; let offset = 0;
Date.now = () => now() + offset;
setInterval(() => { if (!offset && fs.existsSync(${JSON.stringify(clockFile)})) offset = 100000; }, 25).unref();
// First answers arrive in reverse name order, the order that shifts team indexes.
const firstDelay = new Map([['Alpha', 2400], ['Bravo', 1600], ['Charlie', 1200]]);
const primaryDelay = new Map([['Alpha', 350], ['Bravo', 220]]);
const duels = { wins: 10, losses: 5, kills: 10, deaths: 5, current_winstreak: 7, classic_duel_wins: 10, classic_duel_losses: 5, classic_duel_kills: 10, classic_duel_deaths: 5,
    bedwars_two_one_duels_rush_wins: 24, bedwars_two_one_duels_rush_losses: 4, bedwars_two_one_duels_rush_kills: 12, bedwars_two_one_duels_rush_deaths: 3 };
if (${auroraOnly}) {
    const ids = { Alpha: '2'.repeat(32), Bravo: '3'.repeat(32), Charlie: '4'.repeat(32) };
    require(${JSON.stringify(require.resolve('axios'))}).get = async (url, options = {}) => {
        const request = new URL(url);
        if (['api.mojang.com','api.minecraftservices.com'].includes(request.hostname)) {
            const name = request.pathname.split('/').pop();
            if (ids[name]) return { data: { id: ids[name], name } };
        }
        if (request.hostname === 'api.bordic.xyz' && request.pathname === '/v3/player/profile') {
            const uuid = options.params.uuid;
            const displayname = Object.keys(ids).find(name => ids[name] === uuid);
            return { data: { success: true, data: { player_cache: { lastUpdated: 1796306224944,
                player: { uuid, displayname, networkExp: 12000, stats: { Duels: duels } } }, ping: { data: [] } } } };
        }
        if (request.hostname === 'api.bordic.xyz' && ['/v4/sessions/daily', '/v4/sessions/weekly', '/v4/sessions/monthly'].includes(request.pathname)
            && options.params.key === 'aurora-fixture') {
            return { data: { success: true, uuid: ids.Alpha, start: 1796151726939, end: 1796306224944, delta: { wins_bedwars: 19 } } };
        }
        throw Error('Unexpected request in Aurora-only fixture: ' + request.hostname);
    };
} else require(${JSON.stringify(path.join(root, 'src/stats/fetch.js'))}).createStatsFetch = () => ({
    getPlayerData: async (name, options) => {
        const profile = { fromCache: false, data: { player: { displayname: name, stats: { Duels: duels } }, urchin: {}, seraph: {}, status: '' } };
        const wait = firstDelay.get(name) || 0;
        firstDelay.delete(name);
        const primaryWait = wait ? primaryDelay.get(name) || 0 : 0;
        if (primaryWait) await new Promise(resolve => setTimeout(resolve, primaryWait));
        options?.onPrimaryProfile?.(profile);
        if (wait) await new Promise(resolve => setTimeout(resolve, wait - primaryWait));
        return profile;
    }
});
`);
    const env = cleanEnvironment(directory, root, cosmeticPort, blockedPort);
    env.FURY_ENABLE_DIAGNOSTICS = '0';
    const upstream = mc.createServer({ host: '127.0.0.1', port: upstreamPort, 'online-mode': false, version: '1.8.9', keepAlive: false });
    const clientTeams = createClientTeams();
    const tabRows = new Map();
    const chatMessages = [];
    let originalTeamAt, firstNametagAt;
    function tabText(uuid) {
        const flatten = component => typeof component === 'string' ? component
            : (component?.text || '') + (component?.extra || []).map(flatten).join('');
        return flatten(JSON.parse(tabRows.get(uuid) || 'null'));
    }
    const errors = [];
    const opponents = [
        { uuid: '22222222-2222-2222-2222-222222222222', name: 'Alpha' },
        { uuid: '33333333-3333-3333-3333-333333333333', name: 'Bravo' },
        { uuid: '44444444-4444-4444-4444-444444444444', name: 'Charlie' }
    ];
    const names = opponents.map(player => player.name);
    let upstreamClient, player, child;
    const rawTeam = (mode, fields) => upstreamClient.write('scoreboard_team', { team: 'Opp', mode, ...fields });
    const rawProperties = prefix => ({ name: 'Opp', prefix, suffix: '', friendlyFire: 0, nameTagVisibility: 'always', color: 15 });
    const sidebarLine = (itemName, value, action = 0) => upstreamClient.write('scoreboard_score', action === 1
        ? { itemName, action, scoreName: 'duels' }
        : { itemName, action, scoreName: 'duels', value });
    upstream.on('error', error => errors.push(error.message));
    upstream.on('login', client => {
        upstreamClient = client;
        client.on('error', error => errors.push(error.message));
        client.write('login', { entityId: 1, gameMode: 0, dimension: 0, difficulty: 1, maxPlayers: 8, levelType: 'default', reducedDebugInfo: false });
        client.write('position', { x: 0, y: 80, z: 0, yaw: 0, pitch: 0, flags: 0 });
        client.write('player_info', { action: 'add_player', data: [{ uuid: client.uuid, name: 'DuelObserver', properties: [], gamemode: 0, ping: 1, displayName: null }, ...opponents.map(entry => ({ ...entry, properties: [], gamemode: 0, ping: 1, displayName: null }))] });
        rawTeam(0, { ...rawProperties('§c'), players: names });
        client.write('scoreboard_objective', { name: 'duels', action: 0, displayText: '§e§lDUELS', type: 'integer' });
        client.write('scoreboard_display_objective', { name: 'duels', position: 1 });
        sidebarLine('Mode: Classic Duel', 2);
    });
    const allAnnotated = async label => eventually(async () => {
        assertRunning(child);
        for (const name of names) {
            assert(/^.*!\d+$/.test(clientTeams.teamOf(name) || ''), `${label}: ${name} is in ${clientTeams.teamOf(name)}, rendered ${clientTeams.render(name)}`);
            assert((clientTeams.prefixOf(name) || '').endsWith('§c'), `${label}: ${name} rendered ${clientTeams.render(name)}`);
        }
    }, label, 10000);
    try {
        child = startChild(process.execPath, ['--require', preload, path.join(root, 'proxy.js')], env, 'Duels nametag proxy fixture');
        await eventually(async () => { assertRunning(child); assert((await getJson(`http://127.0.0.1:${healthPort}/health`)).ok); }, 'Starting isolated proxy');
        player = mc.createClient({ host: '127.0.0.1', port: directPort, username: 'DuelObserver', auth: 'offline', version: '1.8.9', keepAlive: false });
        player.on('error', error => errors.push(error.message));
        player.on('packet', (data, meta) => {
            if (meta.name === 'scoreboard_team') {
                clientTeams.apply(data);
                if (data.team === 'Opp' && data.mode === 0) originalTeamAt ||= Date.now();
                if (names.some(name => /!\d+$/.test(clientTeams.teamOf(name) || ''))) firstNametagAt ||= Date.now();
            }
            if (meta.name === 'player_info' && ['update_display_name', 3].includes(data.action)) {
                for (const row of data.data) tabRows.set(row.uuid, row.displayName);
            }
            if (meta.name === 'chat') chatMessages.push(data.message);
        });
        await eventually(async () => { assertRunning(child); assert(originalTeamAt); }, 'Forwarding Hypixel team');
        if (auroraOnly) {
            await eventually(() => {
                assert.match(tabText(opponents[0].uuid), /Overall.*WLR 2\.00.*KDR 2\.00/);
                assert.doesNotMatch(tabText(opponents[0].uuid), /\bWS\b/);
                assert.match(clientTeams.render('Alpha'), /All/);
            }, 'Aurora overall stats in Tab and nametags');
            upstreamClient.write('chat', { message: JSON.stringify({ text: 'Opponent: Alpha' }), position: 0 });
            player.write('chat', { message: '/scan' });
            await eventually(() => assert(chatMessages.some(message => /Overall.*WLR/.test(message))), 'Aurora overall scan');
            player.write('chat', { message: '/general Alpha' });
            await eventually(() => assert(chatMessages.some(message => /Aurora cache/.test(message))), 'Aurora general profile');
            for (const [command, label] of [['daily', '24 hours'], ['weekly', '7 days'], ['monthly', '28 days']]) {
                const start = chatMessages.length;
                player.write('chat', { message: `/${command} Alpha` });
                await eventually(() => {
                    const card = chatMessages.slice(start).join('\n');
                    assert(card.includes(`Aurora ${label}`));
                    assert.match(card, /Wins.*19/);
                }, `Aurora /${command} card`);
            }
            console.log('Aurora-only loopback passed: Duels stats, scan, general, and all three Bed Wars periods.');
            return;
        }

        // Stats arriving one player at a time shifts shared-team indexes.
        await eventually(async () => {
            assert(firstNametagAt);
            assert.strictEqual(tabText(opponents[2].uuid), 'Charlie | WLR 2.00 | KDR 2.00');
        }, 'First Duels stats');
        const firstNametagMs = firstNametagAt - originalTeamAt;
        assert(firstNametagMs < 1100, `Nametag waited ${firstNametagMs} ms for supplemental lookups`);
        console.log(`First Duels nametag after observing the upstream team: ${firstNametagMs} ms`);
        await allAnnotated('Shared team annotated out of order');
        assert.deepStrictEqual(clientTeams.rejected, [], 'overlay teams must never collide on the client');

        // Hypixel's colour byte is 15 on every team and the client never draws
        // it, so a prefix that loses its colour must not repaint the name white.
        rawTeam(2, rawProperties(''));
        await delay(400);
        await allAnnotated('Colourless Hypixel prefix');
        rawTeam(2, rawProperties('§c'));
        await delay(300);

        // A player present in the tab list stays annotated however long it has
        // been since their last latency update.
        fs.writeFileSync(clockFile, '');
        await delay(200);
        sidebarLine('Time Left: 13:59', 1);
        await delay(400);
        await allAnnotated('Roster age limit');
        // Regular tab updates resume, as they do from the real server.
        upstreamClient.write('player_info', { action: 'update_latency', data: opponents.map(({ uuid }) => ({ uuid, ping: 1 })) });
        await delay(200);

        // Losing the duel sidebar takes the overlay down: every player has to go
        // back to Hypixel's team, not into no team at all.
        sidebarLine('Mode: Classic Duel', 2, 1);
        await eventually(async () => {
            assertRunning(child);
            for (const name of names) assert.strictEqual(clientTeams.teamOf(name), 'Opp', `Sidebar change: ${name} rendered ${clientTeams.render(name)}`);
        }, 'Handing players back at the end of a duel');
        sidebarLine('Mode: Classic Duel', 2);
        await allAnnotated('Returning to the duel sidebar');

        // /nametags clear in a duel also restores Hypixel's team.
        player.write('chat', { message: '/nametags clear' });
        await eventually(async () => {
            for (const name of names) assert.strictEqual(clientTeams.teamOf(name), 'Opp', `/nametags clear: ${name} rendered ${clientTeams.render(name)}`);
        }, 'Restoring names on request');
        sidebarLine('Time Left: 13:58', 1);
        await allAnnotated('Annotating again after a clear');

        // Invisibility removes the annotation; the player returns afterwards.
        const alphaSortTeam = clientTeams.teamOf('Alpha');
        upstreamClient.write('named_entity_spawn', { entityId: 42, playerUUID: opponents[0].uuid, x: 0, y: 2560, z: 0, yaw: 0, pitch: 0, currentItem: 0, metadata: [{ type: 0, key: 0, value: 0 }] });
        await delay(200);
        upstreamClient.write('entity_metadata', { entityId: 42, metadata: [{ type: 0, key: 0, value: 0x20 }] });
        await eventually(() => {
            assert.strictEqual(clientTeams.teamOf('Alpha'), alphaSortTeam);
            assert.strictEqual(clientTeams.visibilityOf('Alpha'), 'never');
            assert.strictEqual(clientTeams.render('Alpha'), 'Alpha');
        }, 'Hiding the annotation while preserving its Tab position');
        upstreamClient.write('entity_metadata', { entityId: 42, metadata: [{ type: 0, key: 0, value: 0 }] });
        await allAnnotated('Visible again');

        // A duel ending while someone is invisible must not strand them either.
        upstreamClient.write('entity_metadata', { entityId: 42, metadata: [{ type: 0, key: 0, value: 0x20 }] });
        await eventually(() => assert.strictEqual(clientTeams.visibilityOf('Alpha'), 'never'), 'Invisible again');
        sidebarLine('Mode: Classic Duel', 2, 1);
        await eventually(async () => {
            for (const name of names) assert.strictEqual(clientTeams.teamOf(name), 'Opp', `Duel end while invisible: ${name} rendered ${clientTeams.render(name)}`);
        }, 'Restoring an invisible player at the end of a duel');
        await eventually(async () => assert.strictEqual(tabText(opponents[0].uuid), ''), 'Restoring the original tab display name at duel end');

        // A Rush intro with the ordinary Bed Wars sidebar must still load Rush stats.
        upstreamClient.write('entity_metadata', { entityId: 42, metadata: [{ type: 0, key: 0, value: 0 }] });
        upstreamClient.write('scoreboard_objective', { name: 'duels', action: 2, displayText: 'BED WARS', type: 'integer' });
        upstreamClient.write('chat', { message: JSON.stringify({ text: 'Bed Rush Duel' }), position: 0 });
        upstreamClient.write('chat', { message: JSON.stringify({ text: 'Destroy the enemy bed and then eliminate them!' }), position: 0 });
        for (let second = 0; second < 20; second++) sidebarLine(`Time: ${second}`, 1);
        await eventually(async () => {
            assert.strictEqual(tabText(opponents[0].uuid), 'Alpha | WLR 6.00 | KDR 4.00');
            assert.match(clientTeams.render('Alpha'), /6\.00.*Alpha.*4\.00/);
        }, 'Rush stats in Tab and above the player');
        upstreamClient.write('chat', { message: JSON.stringify({ text: 'Opponent: Alpha' }), position: 0 });
        await eventually(async () => {
            assert(chatMessages.some(message => /Bed Rush Duel.*WLR/.test(message)));
        }, 'Automatic Rush scan without the fixed start wait', 1500);

        upstreamClient.write('player_info', { action: 'update_display_name', data: [{ uuid: opponents[0].uuid, displayName: '{"text":"Upstream"}' }] });
        await eventually(async () => assert.strictEqual(tabText(opponents[0].uuid), 'Alpha | WLR 6.00 | KDR 4.00'), 'Restoring the Rush stats row');
        player.write('chat', { message: '/tabstats off' });
        await eventually(async () => assert.strictEqual(tabText(opponents[0].uuid), 'Upstream'), 'Disabling Duels Tab Stats');
        assert.match(clientTeams.render('Alpha'), /6\.00.*Alpha.*4\.00/);
        player.write('chat', { message: '/tabstats on' });
        await eventually(async () => assert.strictEqual(tabText(opponents[0].uuid), 'Alpha | WLR 6.00 | KDR 4.00'), 'Enabling Duels Tab Stats');

        const cardStart = chatMessages.length;
        player.write('chat', { message: '/duels Alpha bed_rush' });
        await eventually(async () => {
            const card = chatMessages.slice(cardStart);
            const navigation = card.findIndex(message => message.includes('run_command') && message.includes('/duels Alpha'));
            const details = card.findIndex(message => message.includes('show_text') && message.includes('Melee Accuracy'));
            const ratios = card.findIndex(message => /WLR.*6\.00.*KDR.*4\.00.*Win Rate/.test(message));
            assert(navigation >= 0 && details >= 0 && ratios > navigation && ratios > details);
            assert(card.some(message => /Wins.*24.*Losses.*4.*Games/.test(message)));
        }, 'Compact /duels card with navigation and details above the stats');

        const overallStart = chatMessages.length;
        player.write('chat', { message: '/duels Alpha' });
        await eventually(async () => {
            const card = chatMessages.slice(overallStart);
            const highlights = card.findIndex(message => message.includes('Most Played') && message.includes('run_command'));
            assert(highlights >= 0 && card.findIndex(message => /KDR.*Win Rate/.test(message)) > highlights);
        }, 'Overall highlights above the stats');

        const featureFile = path.join(directory, 'features_config.json');
        fs.writeFileSync(featureFile, JSON.stringify({
            ...JSON.parse(fs.readFileSync(featureFile, 'utf8')),
            tabStatsDuelsFields: ['wins', 'name', 'ws'],
            tabStatsBedwarsLabelStyle: 'full',
            tabStatsDuelsLabelStyle: 'value',
            nametagDuelsPrefix: 'wins',
            nametagDuelsSuffix: 'none'
        }));
        await eventually(async () => {
            assert.strictEqual(tabText(opponents[0].uuid), '24 | Alpha | 0');
            assert.match(clientTeams.render('Alpha'), /24.*Alpha$/);
        }, 'Applying saved Duels layout changes to the current match');

        // The lobby can arrive without a GAME OVER line or a world reset.
        upstreamClient.write('scoreboard_objective', { name: 'duels', action: 2, displayText: '§e§lDUELS', type: 'integer' });
        sidebarLine('Duel other players with:', 32);
        sidebarLine('§e/duel <player>', 31);
        sidebarLine('Tokens: 2477741', 30);
        await eventually(() => {
            assert.strictEqual(tabText(opponents[0].uuid), 'Upstream');
            for (const name of names) assert.strictEqual(clientTeams.teamOf(name), 'Opp');
        }, 'Restoring the original Tab and teams on return to the Duels lobby', 5000);
        const lobbyScanStart = chatMessages.length;
        player.write('chat', { message: '/scan' });
        await eventually(() => assert(chatMessages.slice(lobbyScanStart).some(message => message.includes('only available while you are in an active'))),
            'The lobby no longer accepts a scan');

        const chat = text => upstreamClient.write('chat', { message: JSON.stringify({ text }), position: 0 });
        const nickAlerts = () => chatMessages.filter(message => message.includes('Nick joined'));
        upstreamClient.write('scoreboard_objective', { name: 'duels', action: 1 });
        upstreamClient.write('scoreboard_objective', { name: 'duels', action: 0, displayText: 'BED WARS DUELS', type: 'integer' });
        upstreamClient.write('scoreboard_display_objective', { name: 'duels', position: 1 });
        sidebarLine('Mode: Bed Wars Duel', 4);
        chat('§kALPHA§r has joined (1/2)!');
        chat('§kFirstAlias§r has joined (2/2)!');
        sidebarLine('Players: 2/2', 3);
        sidebarLine('Starting in 5s', 2);
        await eventually(() => assert.equal(nickAlerts().length, 1), 'Checking nicknames before a Bed Wars Duel starts', 3000);
        assert.match(nickAlerts()[0], /"text":"1".* nick in total/);

        chat('PendingAlias has joined (2/2)!');
        chat('Bed Wars Duel');
        sidebarLine('Starting in 1s', 2);
        chat('LateAlias has joined (2/2)!');
        await delay(1200);
        assert.equal(nickAlerts().length, 1, 'Starting the duel cancels checks even while the waiting sidebar lingers');

        sidebarLine('Players: 2/2', 3, 1);
        sidebarLine('Starting in 1s', 2, 1);
        sidebarLine('Time Left: 14:59', 2);
        chat('Opponent: Alpha');
        sidebarLine('Time Left: 14:59', 2, 1);
        upstreamClient.write('scoreboard_objective', { name: 'duels', action: 2, displayText: 'DUELS', type: 'integer' });
        sidebarLine('Mode: Classic Duel', 4);
        sidebarLine('Players: 2/2', 3);
        chat('NextAlias has joined (2/2)!');
        await eventually(() => assert.equal(nickAlerts().length, 2), 'Checking nicknames in the next Classic Duel waiting room', 3000);
        assert.match(nickAlerts()[1], /"text":"1".* nick in total/);

        assert.deepStrictEqual(clientTeams.rejected, [], 'overlay teams must never collide on the client');
        assert.deepStrictEqual(errors, []);
        console.log('Duels integration passed: early stats, Rush, team rendering, scorecard navigation, live layouts and pregame nick alerts.');
    } finally {
        player?.end();
        upstreamClient?.end();
        player?.socket?.destroy();
        upstreamClient?.socket?.destroy();
        upstream.close();
        await stopChild(child);
        if (child) fs.writeFileSync(path.join(directory, 'proxy.log'), child.output);
    }
})().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
