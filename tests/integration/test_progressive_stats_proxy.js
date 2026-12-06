'use strict';

// Real 1.8.9 packets, production lookup/scheduler/rendering, synthetic upstream
// services and isolated storage. Slow tags/ping must not hold primary tab rows.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const mc = require('minecraft-protocol');
const { extractText } = require('../../features/minecraft_chat');
const { unusedPorts, cleanEnvironment, startChild, stopChild, assertRunning, eventually, getJson } = require('../../scripts/smoke_packaged_app');
const root = path.resolve(__dirname, '../..');

async function run() {
    const recovery = process.argv.find(arg => arg.startsWith('--recover-key='))?.split('=')[1];
    if (recovery) assert(['command', 'notification', 'watcher', 'nametags', 'late', 'mixed'].includes(recovery));
    const fresh = process.argv.includes('--fresh');
    const switchProvider = process.argv.includes('--switch-provider');
    const khadowFallback = process.argv.find(arg => arg.startsWith('--khadow-fallback='))?.split('=')[1];
    const auroraFallback = khadowFallback || process.argv.find(arg => arg.startsWith('--aurora-fallback='))?.split('=')[1];
    if (auroraFallback) assert(['missing', 'expired'].includes(auroraFallback));
    const teamwipeDoubles = process.argv.includes('--teamwipe-doubles');
    const firstRush = process.argv.includes('--first-rush');
    const teamwipe = firstRush || teamwipeDoubles || process.argv.includes('--teamwipe');
    const doublesPregameLines = ['Map: Airshow', 'Players: 5/16', 'Waiting...', 'Mode: Doubles'];
    const firstRushMapRow = '\u{1F52E}';
    const firstRushPregameLines = [firstRushMapRow, 'Players: 5/16', 'Waiting...'];
    const slowMojang = process.argv.includes('--slow-mojang');
    const rateLimitedMojang = process.argv.includes('--rate-limited-mojang');
    const baselineArg = process.argv.find(arg => arg.startsWith('--proxy-baseline='));
    const baselineProxy = baselineArg ? path.resolve(baselineArg.slice('--proxy-baseline='.length)) : null;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fury-progressive-stats-'));
    // Production hides missing-key badges; keep its key state consistent with
    // the synthetic provider clients used below.
    const initialHypixelKey = auroraFallback === 'missing' ? '' : 'synthetic-key';
    const auroraKey = recovery ? '' : 'synthetic-key';
    fs.writeFileSync(path.join(directory, 'statmod_key.txt'), [initialHypixelKey, 'synthetic-key', auroraKey, ''].join('\n'));
    const [direct, failover, health, upstreamPort, cosmetic, blocked] = await unusedPorts(6);
    fs.writeFileSync(path.join(directory, 'server_config.json'), JSON.stringify({ proxyCustomPort: 0, proxyDirectHost: '127.0.0.1',
        proxyDirectPort: direct, proxyFailoverHost: '127.0.0.1', proxyFailoverPort: failover, healthPort: health }));
    fs.writeFileSync(path.join(directory, 'features_config.json'), JSON.stringify({ apiKillSwitchEnabled: false,
        urchinRequestDelayMs: 400, urchinRequestConcurrency: 2,
        hypixelRequestDelayMs: 400, hypixelRequestConcurrency: 2,
        autoSkinDenickEnabled: false, autoStatsDenickEnabled: false, tabStatsEnabled: recovery !== 'nametags',
        ...(switchProvider ? { statsProvider: 'khadow' } : {}),
        ...(khadowFallback ? { statsProvider: 'mcstats' } : {}),
        ...(teamwipe ? { sessionTrackingEnabled: false, autoScanOnGameStart: false } : {}),
        shareTagsAuto: Boolean(recovery), nametagOverlayEnabled: fresh || switchProvider || Boolean(khadowFallback) || recovery === 'nametags', showTagsInTabStats: true,
        ...(fresh || switchProvider || khadowFallback || recovery === 'nametags' ? {nametagOthersSuffix: 'fkdr', nametagThreatsSuffix: 'fkdr', nametagTeammatesSuffix: 'fkdr'} : {}),
        tabStatsBedwarsFields: ['stars', 'name', 'fkdr', 'tags', 'ws'], scanMode: 'all' }));
    const preload = path.join(directory, 'fixture.cjs');
    const resolve = name => JSON.stringify(require.resolve(name));
    const extraPlayers = Array.from({ length: 13 }, (_, i) => ({
        name: `Roster${i}`, uuid: (i + 4).toString(16).padStart(32, '0')
            .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')
    }));
    fs.writeFileSync(preload, `
${baselineProxy ? `const Module=require('module'),loadJs=Module._extensions['.js'];
Module._extensions['.js']=(m,f)=>f===${JSON.stringify(path.join(root, 'proxy.js'))}?m._compile(require('fs').readFileSync(${JSON.stringify(baselineProxy)},'utf8'),f):loadJs(m,f);` : ''}
const mc=require(${resolve('minecraft-protocol')}),server=mc.createServer,client=mc.createClient;
const ids={FastTags:'2'.repeat(32),LateTags:'3'.repeat(32),...${JSON.stringify(Object.fromEntries(extraPlayers.map(p => [p.name, p.uuid.replace(/-/g, '')])))}};
mc.createServer=o=>{const s=server({...o,host:'127.0.0.1','online-mode':false});s.on('login',c=>{ids[c.username]=c.uuid.replace(/-/g,'');});return s;};
mc.createClient=o=>client({...o,host:'127.0.0.1',port:${upstreamPort},auth:'offline'});
require(${resolve('../../src/accounts/connectionAuth')}).hasSavedLogin=()=>true;
const H=require(${resolve('../../features/hypixel_api_client')}),createH=H.createHypixelApiClient;
if (!${fresh || switchProvider || Boolean(recovery) || Boolean(auroraFallback)}) H.createHypixelApiClient=o=>createH({...o,getKeys:()=>({hypixel:'synthetic-key'})});
const U=require(${resolve('../../features/urchin_client')}),createU=U.createUrchinClient;
U.createUrchinClient=o=>createU({...o,getKey:()=> 'synthetic-key'});
const S=require(${resolve('../../src/stats/sources')}),createS=S.createStatsSources;
S.createStatsSources=o=>createS({...o,getAuroraKey:()=> 'synthetic-key'});
if (${switchProvider}) { ids.CacheNick = '4'.repeat(32); ids.CachePlayer = '5'.repeat(32); }
let holdingOldReply = false, healthyWithOldKey = '';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const note=(provider,name)=>require('fs').appendFileSync(${JSON.stringify(path.join(directory, 'requests.jsonl'))},JSON.stringify({provider,name,at:Date.now()})+'\\n');
require(${resolve('axios')}).post=async(url,body,options={})=>{
 if(url==='https://api.khadow.lol/stats' && ${Boolean(khadowFallback)}) {
   if(body.username!=='LateTags'||body.fetch_type!=='hypixel') throw Error('Khadow must only fill the Aurora miss');
   note('khadow',body.username);
   return {data:{username:body.username,hypixel:{status:'ok',bedwars_level:'246',core_fkdr:'7.25',core_wlr:'2.10',winstreak:'0'}}};
 }
 if(url!=='https://api.urchin.gg/v3/players')throw Error('Unexpected external POST');
 if(!Array.isArray(body.uuids)||body.uuids.length<1||body.uuids.length>2)throw Error('Invalid UUID batch size');
 const names=body.uuids.map(id=>Object.keys(ids).find(n=>ids[n]===id));
 if(names.some(n=>!n)||options.headers['X-API-Key']!=='synthetic-key')throw Error('Invalid UUID batch');
 note('tag_http',names);names.forEach(name=>note('tags',name));
 await sleep(names.includes('LateTags') && !${fresh || teamwipe || switchProvider || Boolean(recovery)} ? 6000 : 80);
 names.forEach(name=>note('tags_end',name));note('tag_http_end',names);
 return {status:200,headers:{},data:{players:Object.fromEntries(body.uuids.map((id,i)=>[id,
    (names[i]==='LateTags'||(${firstRush}&&names[i]==='Roster0'))?[{tag_type:'sniper',reason:'Synthetic fixture',added_by_username:'Fixture'}]:[]]))}};
};
require(${resolve('axios')}).get=async(url,options={})=>{
 const u=new URL(url);
 if(u.hostname==='api.mojang.com'||u.hostname==='api.minecraftservices.com'){
   const name=u.pathname.split('/').pop(),fallback=u.hostname==='api.minecraftservices.com';note(fallback?'mojang_fallback':'mojang',name);
   if(${rateLimitedMojang}&&!fallback)throw Object.assign(Error('Mojang edge rate limit'),{response:{status:429,headers:{}}});
   if(${slowMojang}&&!fallback&&name==='FastTags')await new Promise((resolve,reject)=>{
     const timer=setTimeout(()=>reject(Object.assign(Error('Timeout'),{code:'ECONNABORTED'})),3000);
     options.signal.addEventListener('abort',()=>{clearTimeout(timer);note('mojang_cancel',name);reject(Object.assign(Error('Cancelled'),{code:'ERR_CANCELED'}));},{once:true});
   });
   if(!ids[name] || (${firstRush} && name === 'LateTags'))throw Object.assign(Error('Missing'),{response:{status:404}});await sleep(30);return {data:{id:ids[name],name}};
 }
 if(u.hostname==='api.hypixel.net'){
   await sleep(80);const id=u.searchParams.get('uuid'),name=Object.keys(ids).find(n=>ids[n]===id);
   if (${recovery === 'mixed'} && !healthyWithOldKey) healthyWithOldKey = name;
   const acceptedOld = ${recovery === 'mixed'} && name === healthyWithOldKey && options.headers['API-Key'] !== 'replacement-fixture';
   if (${Boolean(recovery || auroraFallback)} && options.headers['API-Key'] !== 'replacement-fixture' && !acceptedOld) {
     note('hypixel_rejected', name);
     if (${recovery === 'late'} && !holdingOldReply) {
       holdingOldReply = true;note('held',name);
       const releaseFile=${JSON.stringify(path.join(directory,'release-old'))};
       while (!require('fs').existsSync(releaseFile)) await sleep(50);
       note('released',name);
     }
     throw Object.assign(Error('Invalid API key'), {response:{status:403,data:{success:false,cause:'Invalid API key'}}});
   }
   if (${switchProvider || Boolean(auroraFallback)} && !id) {
     note('hypixel_validated', name);
     throw Object.assign(Error('Missing UUID'), {response:{status:400,data:{success:false,cause:'Missing UUID'}}});
   }
   note(acceptedOld ? 'healthy-old' : 'hypixel',name);
   if (${fresh} && (name === 'FastTags' || name === 'StatsTester')) {
     const counters = options.headers['API-Key'] === 'synthetic-key' ? {} : {final_kills_bedwars:10,final_deaths_bedwars:1};
     return {status:200,headers:{},data:{player:{uuid:id,displayname:name,achievements:{bedwars_level:1},stats:{Bedwars:counters}}}};
   }
   const finals=${firstRush}&&name.startsWith('Roster')?20:200;
   return {status:200,headers:{},data:{player:{uuid:id,displayname:name,achievements:{bedwars_level:100},stats:{Bedwars:{final_kills_bedwars:finals,final_deaths_bedwars:20,wins_bedwars:100,losses_bedwars:50,winstreak:${Boolean(khadowFallback)}&&name==='LateTags'?0:2}}}}};
 }
 if(u.hostname==='api.urchin.gg'&&u.pathname.endsWith('/player/tags')){
   throw Error('Automatic stats must use ready UUIDs, not name-tag prefetches');
 }
 if (u.hostname==='api.bordic.xyz' && u.pathname==='/v3/player/profile' && ${switchProvider || Boolean(auroraFallback)}) {
   const uuid=options.params.uuid, name=Object.keys(ids).find(n=>ids[n]===uuid);
   note('aurora',name);
   if (name==='CacheNick' || name==='CachePlayer' || (${Boolean(khadowFallback)} && name==='LateTags')) throw Object.assign(Error('Missing cached stats'), {response:{status:404}});
   if (name==='LateTags' && ${switchProvider}) {
     const releaseFile=${JSON.stringify(path.join(directory,'release-aurora'))};
     while (!require('fs').existsSync(releaseFile)) await sleep(30);
     note('aurora_released',name);
   }
   return {data:{success:true,data:{player_cache:{lastUpdated:123,player:{uuid,displayname:name,achievements:{bedwars_level:125},stats:{Bedwars:{final_kills_bedwars:80,final_deaths_bedwars:20,wins_bedwars:100,losses_bedwars:50,winstreak:${Boolean(auroraFallback)}&&name==='LateTags'?undefined:2,two_four_wins_bedwars:10,two_four_losses_bedwars:0,two_four_final_kills_bedwars:25,two_four_final_deaths_bedwars:5,two_four_winstreak:0}}}},ping:{data:[]}}}};
 }
 if(u.hostname==='bordic.xyz'){const id=options.params.uuid.replace(/-/g,'');await sleep(id===ids.LateTags?4500:80);return {data:{success:true,data:[]}};}
 throw Error('External request blocked in progressive stats fixture');
};
`);
    const upstream = mc.createServer({ host: '127.0.0.1', port: upstreamPort,
        'online-mode': false, version: '1.8.9', keepAlive: false });
    let peer, player, child, refreshTimer, roster, rejoiningFirstRush = false;
    let firstRushServerId = 'mini1A';
    const nametagPackets = [];
    const freshTabColors = new Map();
    let teamwiperColor;
    const firstRushStyles = new Map();
    const tab = [], chat = [], upstreamChat = [], latestTab = new Map(), started = Date.now();
    upstream.on('login', c => {
        c.on('chat', packet => upstreamChat.push(packet.message));
        peer = c; c.on('error', () => {});
        c.write('login', { entityId: 1, gameMode: 0, dimension: 0, difficulty: 1, maxPlayers: 16, levelType: 'default', reducedDebugInfo: false });
        c.write('position', { x: 0, y: 80, z: 0, yaw: 0, pitch: 0, flags: 0 });
        const players = [{ uuid: c.uuid, name: 'StatsTester' },
            { uuid: '22222222-2222-2222-2222-222222222222', name: 'FastTags' },
            { uuid: '33333333-3333-3333-3333-333333333333', name: 'LateTags' }];
        if (teamwipe) players.push(...extraPlayers.slice(0, 2));
        roster = players;
        c.write('player_info', { action: 'add_player', data: players.map(p => ({ ...p, properties: [], gamemode: 0, ping: 1, displayName: null })) });
        const teams = firstRush
            ? [['Yellow1', '\u00a7eY ', ['StatsTester']], ['Aqua1', '\u00a7bA ', ['FastTags', 'LateTags']]]
            : [['Red1', '\u00a7cR ', ['StatsTester']], ['Blue1', '\u00a79B ', ['FastTags', 'LateTags']]];
        if (teamwipe) teams.push(['Green1', '\u00a7aG ', ['Roster0', 'Roster1']]);
        for (const [team, prefix, names] of teams) {
            c.write('scoreboard_team', { team, mode: 0, name: team, prefix, suffix: '', friendlyFire: 0,
                nameTagVisibility: 'always', color: 15, players: names });
        }
        if (firstRush) c.write('scoreboard_team', { team: 'MapRow', mode: 0, name: 'MapRow',
            prefix: 'Map: Test Speed', suffix: 'way', friendlyFire: 0, nameTagVisibility: 'always',
            color: 15, players: [firstRushMapRow] });
        c.write('scoreboard_objective', { name: 'bedwars', action: 0, displayText: 'BED WARS', type: 'integer' });
        c.write('scoreboard_display_objective', { name: 'bedwars', position: 1 });
        if (firstRush) c.write('scoreboard_score', { itemName: '12/04/26 ' + firstRushServerId, action: 0, scoreName: 'bedwars', value: 6 });
        if (khadowFallback || teamwipeDoubles || (firstRush && !rejoiningFirstRush)) {
            for (const [index, itemName] of (firstRush ? firstRushPregameLines : doublesPregameLines).entries()) {
                c.write('scoreboard_score', { itemName, action: 0, scoreName: 'bedwars', value: index });
            }
        } else {
            if (teamwipe) c.write('scoreboard_score', { itemName: 'Mode: Threes', action: 0, scoreName: 'bedwars', value: 4 });
            c.write('scoreboard_score', { itemName: 'Diamond II in 5:00', action: 0, scoreName: 'bedwars', value: 5 });
        }
    });
    try {
        child = startChild(process.execPath, ['--require', preload, path.join(root, 'proxy.js')],
            cleanEnvironment(directory, root, cosmetic, blocked), 'Progressive stats proxy');
        await eventually(async () => { assertRunning(child); assert((await getJson(`http://127.0.0.1:${health}/health`)).ok); }, 'Proxy startup');
        const usage = (await getJson(`http://127.0.0.1:${health}/health`)).urchinUsage;
        assert.equal(usage.concurrency, 2, 'The production proxy must load the two-read policy');
        assert.equal(usage.minSpacingMs, 400, 'Saved Urchin settings must load when the proxy starts');
        assert.equal(usage.localBudget.limit, 300);
        const hypixelQueue = (await getJson(`http://127.0.0.1:${health}/health`)).hypixelUsage.queue;
        assert.equal(hypixelQueue.gameSpacingMs, 400);
        assert.equal(hypixelQueue.concurrency, 2);
        function observePlayerPacket(data, meta) {
            if ((fresh || switchProvider || khadowFallback || recovery === 'nametags') && meta.name === 'scoreboard_team') nametagPackets.push(data);
            if (meta.name === 'player_info' && (data.action === 'update_display_name' || data.action === 3)) {
                for (const row of data.data) {
                    const uuid = (row.uuid || row.UUID).replace(/-/g, '');
                    const display = row.displayName ? JSON.parse(row.displayName) : null;
                    const text = display ? extractText(display) : '';
                    if (fresh) freshTabColors.set(uuid, display?.extra?.find(part => part.text.includes('[FRESH]'))?.color);
                    if (teamwipe && uuid === '2'.repeat(32)) {
                        teamwiperColor = display?.extra?.find(part => part.text.includes('[TEAMWIPER]'))?.color;
                    }
                    if (firstRush) firstRushStyles.set(uuid, display?.extra?.find(part => part.text.includes('[FIRST]')));
                    latestTab.set(uuid, text);
                    if (row.displayName) tab.push({ uuid, text, at: Date.now() - started });
                }
            }
            if (meta.name === 'chat') chat.push({ text: extractText(JSON.parse(data.message)), packet: JSON.parse(data.message), at: Date.now() - started });
        }
        function connectPlayer() {
            const connection = mc.createClient({ host: '127.0.0.1', port: direct, username: 'StatsTester', auth: 'offline', version: '1.8.9', keepAlive: false });
            connection.on('error', () => {});
            connection.on('packet', observePlayerPacket);
            return connection;
        }
        player = connectPlayer();
        if (auroraFallback) {
            const uuid = '2'.repeat(32);
            const requestsPath = path.join(directory, 'requests.jsonl');
            const requests = () => fs.readFileSync(requestsPath, 'utf8').trim().split('\n').map(JSON.parse);
            if (khadowFallback) {
                await eventually(async () => assert((await getJson('http://127.0.0.1:' + health + '/health')).liveGame.bedwarsPregameActive), 'Waiting room detected');
                peer.write('chat', { message: JSON.stringify({ text: 'LateTags: hello' }), position: 0 });
                await eventually(() => {
                    const row = chat.find(({text}) => /Pregame.*LateTags.*FKDR:.*7\.25.*WLR:.*2\.10/.test(text));
                    assert(row);
                    assert.doesNotMatch(row.text, /WS: 0|-1ms/);
                }, 'Pregame chat displays the Khadow summary');
                const pregame = (await getJson('http://127.0.0.1:' + health + '/health')).liveGame;
                assert.equal(pregame.overlayPlayers.find(row => row.name === 'LateTags')?.stats.fkdr, 7.25);
                for (const itemName of doublesPregameLines) {
                    peer.write('scoreboard_score', { itemName, action: 1, scoreName: 'bedwars', value: 0 });
                }
                peer.write('scoreboard_score', { itemName: 'Diamond II in 5:00', action: 0, scoreName: 'bedwars', value: 5 });
                peer.write('chat', { message: JSON.stringify({ text: 'Protect your bed and destroy the enemy beds.' }), position: 0 });
            }
            await eventually(() => assert.match(latestTab.get(uuid) || '', /4\.00/), 'Aurora fills Tab Stats automatically');
            assert.match(latestTab.get(uuid), /\bWS: 2\b/);
            if (khadowFallback) {
                await eventually(() => assert.match(latestTab.get('3'.repeat(32)) || '', /7\.25/), 'Khadow fills the Aurora miss in Tab Stats');
                assert.doesNotMatch(latestTab.get('3'.repeat(32)), /\bWS\b/, 'Khadow zero streak is hidden');
                await eventually(() => assert(nametagPackets.some(packet => /7\.25/.test(packet.suffix || ''))), 'Khadow FKDR reaches nametags');
            } else {
                await eventually(() => assert.match(latestTab.get('3'.repeat(32)) || '', /4\.00/), 'Aurora fills stats for a player without a reported winstreak');
                assert.doesNotMatch(latestTab.get('3'.repeat(32)), /\bWS\b/);
            }
            assert.equal(requests().some(row => row.provider === 'hypixel_rejected'), auroraFallback === 'expired');
            player.write('chat', { message: '/tabstats off' });
            await eventually(() => {
                const settings = JSON.parse(fs.readFileSync(path.join(directory, 'features_config.json'), 'utf8'));
                assert.equal(settings.tabStatsEnabled, false);
                assert(!Object.hasOwn(settings, 'statsProvider'));
            }, 'An in-game settings save drops the retired provider preference');
            player.write('chat', { message: '/tabstats on' });
            const beforeScan = chat.length;
            player.write('chat', { message: '/scan' });
            await eventually(() => assert(chat.slice(beforeScan).some(row => /FastTags.*FKDR:.*4\.00.*WS: 2/.test(row.text))), 'Scan shows the reported Aurora winstreak');
            if (khadowFallback) {
                await eventually(() => assert(chat.slice(beforeScan).some(row => /LateTags.*FKDR:.*7\.25/.test(row.text))), 'Scan fills the Aurora miss from Khadow');
                assert.equal(requests().filter(row => row.provider === 'khadow').length, 1, 'Display surfaces reuse one Khadow lookup');
            }

            const rejectedBefore = requests().filter(row => row.provider === 'hypixel_rejected').length;
            player.write('chat', { message: '/apikey hypixel bad-replacement-fixture' });
            await eventually(() => assert(requests().filter(row => row.provider === 'hypixel_rejected').length > rejectedBefore), 'Replacement key was checked');
            assert.match(latestTab.get(uuid) || '', /4\.00/);
            if (auroraFallback === 'expired') {
                fs.writeFileSync(path.join(directory, 'statmod_key.txt'), 'replacement-fixture\nsynthetic-key\nsynthetic-key\n');
            } else {
                player.write('chat', { message: '/apikey hypixel replacement-fixture' });
            }
            await eventually(() => assert.match(latestTab.get(uuid) || '', /10\.00.*WS: 2/), 'Valid Hypixel key restores Tab Stats with WS');
            if (khadowFallback) {
                await eventually(() => assert.match(latestTab.get('3'.repeat(32)) || '', /10\.00/), 'Hypixel replaces the Khadow fallback');
                assert.doesNotMatch(latestTab.get('3'.repeat(32)), /\bWS\b/, 'Hypixel zero streak is hidden');
            }
            assert(requests().some(row => row.provider === 'hypixel_validated'));
            const afterReplacement = chat.length;
            player.write('chat', { message: '/scan' });
            await eventually(() => assert(chat.slice(afterReplacement).some(row => /FastTags.*FKDR:.*10\.00/.test(row.text))), 'Scan returns to Hypixel');
            assertRunning(child);
            console.log(`PASS automatic ${khadowFallback ? 'Aurora and Khadow' : 'Aurora'} fallback and Hypixel recovery with a ${auroraFallback} key state`);
            return;
        }
        if (switchProvider) {
            const uuid = '2'.repeat(32);
            const lateUuid = '3'.repeat(32);
            await eventually(() => assert.match(latestTab.get(uuid) || '', /10\.00/), 'Initial Hypixel Tab stats');
            const featuresPath = path.join(directory, 'features_config.json');
            const saveProvider = statsProvider => {
                const features = JSON.parse(fs.readFileSync(featuresPath, 'utf8'));
                fs.writeFileSync(featuresPath, JSON.stringify({ ...features, statsProvider }));
            };
            const notifySettings = async () => {
                const response = await fetch(`http://127.0.0.1:${health}/settings-changed`, {
                    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ silent: true })
                });
                assert(response.ok);
                return response.json();
            };
            saveProvider('aurora');
            assert.equal((await notifySettings()).runtime.statsProvider, 'hypixel', 'Ignore a legacy provider edit');
            const saveHypixelKey = key => fs.writeFileSync(path.join(directory, 'statmod_key.txt'),
                [key, 'synthetic-key', 'synthetic-key', ''].join('\n'));
            saveHypixelKey('');
            assert.equal((await notifySettings()).runtime.statsProvider, 'aurora');
            await eventually(() => assert.match(latestTab.get(uuid) || '', /4\.00/), 'Aurora Tab stats without reconnecting');
            peer.write('player_info', { action: 'add_player', data: [
                { uuid: '66666666-6666-6666-6666-666666666666', name: 'CacheNick' },
                { uuid: '55555555-5555-5555-5555-555555555555', name: 'CachePlayer' }
            ].map(p => ({ ...p, properties: [], gamemode: 0, ping: 1, displayName: null })) });
            peer.write('scoreboard_team', { team: 'Blue1', mode: 3, players: ['CacheNick', 'CachePlayer'] });
            await eventually(() => {
                assert.match(latestTab.get('6'.repeat(32)) || '', /\[NICK(?:ED)?\]/i);
                assert.match(latestTab.get('5'.repeat(32)) || '', /\[FAIL\]/);
            }, 'Aurora misses distinguish nickname collisions from uncached real players');
            await eventually(() => assert(nametagPackets.some(packet => /4\.00/.test(packet.suffix || ''))), 'Aurora FKDR reaches nametags');
            const beforeCard = chat.length;
            player.write('chat', { message: '/stats FastTags 4v4' });
            await eventually(() => {
                const card = chat.slice(beforeCard).map(row => row.text.replace(/§[0-9a-fk-or]/gi, '')).join('\n');
                assert(card.includes('Aurora cache'));
                assert.match(card, /WLR: 10\.00.*FKDR: 5\.00/);
                assert.match(card, /Losses: 0/);
                assert.match(card, /WS: 0/);
                assert.doesNotMatch(card, /\b(?:KDR|BBLR|Kills|Deaths|Beds|Games):|—/);
            }, 'Aurora 4v4 card shows only real stats, including zero');
            const beforeEmptyCard = chat.length;
            player.write('chat', { message: '/stats FastTags solo' });
            await eventually(() => assert(chat.slice(beforeEmptyCard).some(row => row.text.includes('No stats are available for this mode.'))), 'Aurora empty mode notice');
            const requestsPath = path.join(directory, 'requests.jsonl');
            const requested = (provider, name) => fs.readFileSync(requestsPath, 'utf8').trim().split('\n').map(JSON.parse)
                .some(row => row.provider === provider && row.name === name);
            await eventually(() => assert(requested('aurora', 'LateTags')), 'An Aurora response is still pending');
            saveHypixelKey('synthetic-key');
            // Exercise the file watcher too, with no second notification.
            await eventually(() => {
                assert.match(latestTab.get(uuid) || '', /10\.00/);
                assert.match(latestTab.get(lateUuid) || '', /10\.00/);
            }, 'Switch back to Hypixel without reconnecting');
            const beforeLateReply = tab.length;
            fs.writeFileSync(path.join(directory, 'release-aurora'), '');
            await eventually(() => assert(requested('aurora_released', 'LateTags')), 'Release the superseded Aurora response');
            await new Promise(resolve => setTimeout(resolve, 200));
            assert(!tab.slice(beforeLateReply).some(row => row.uuid === lateUuid && /4\.00/.test(row.text)));

            saveHypixelKey('');
            assert.equal((await notifySettings()).runtime.statsProvider, 'aurora');
            await eventually(() => assert.match(latestTab.get('5'.repeat(32)) || '', /\[FAIL\]/), 'Uncached player stays marked in Tab Stats');
            const beforeScan = chat.length;
            player.write('chat', { message: '/scan' });
            await eventually(() => {
                const scan = chat.slice(beforeScan);
                assert(scan.some(row => row.text.includes('FastTags') && row.text.includes('FKDR:')));
                assert.equal(scan.at(-1)?.text.trim(), '');
            }, 'Aurora scan finishes with available player stats');
            assert(!chat.slice(beforeScan).some(row => row.text.includes('CachePlayer')), 'The scan omits the uncached player');
            assert.match(latestTab.get('5'.repeat(32)) || '', /\[FAIL\]/);
            assertRunning(child);
            console.log('PASS automatic provider switching via key edits and legacy provider settings ignored');
            return;
        }
        if (firstRush) {
            const mappingPath = path.join(directory, 'launcher_data', 'bedwars-first-rush.json');
            const command = message => player.write('chat', { message });
            const send = text => peer.write('chat', { message: JSON.stringify({ text }), position: 0 });
            const prompts = () => chat.filter(row => row.text.includes('choose your first rush'));
            const readChoice = () => JSON.parse(fs.readFileSync(mappingPath, 'utf8'))['test speedway'];
            const normal = '2'.repeat(32);
            const nicked = '3'.repeat(32);
            const green = extraPlayers[0].uuid.replace(/-/g, '');
            const setFirstRushVisibility = async (saved, ranked) => {
                const file = path.join(directory, 'features_config.json');
                const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
                fs.writeFileSync(file, JSON.stringify({
                    ...settings, tabStatsShowFirstRush: saved, tabStatsShowRankedFirstRush: ranked
                }));
                const response = await fetch(`http://127.0.0.1:${health}/settings-changed`, {
                    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ silent: true })
                });
                assert(response.ok);
            };
            await eventually(async () => assert((await getJson('http://127.0.0.1:' + health + '/health')).liveGame.bedwarsPregameActive), 'Waiting room detected');
            command('/firstrush set side TEST Speedway');
            await eventually(() => assert(chat.some(row => row.text.includes('Use /firstrush debug on'))), 'The disabled command is handled locally');
            assert.equal(prompts().length, 0);
            assert(!fs.existsSync(mappingPath));
            assert(!upstreamChat.some(text => text.startsWith('/firstrush')));

            command('/firstrush debug on');
            await eventually(() => assert.equal(prompts().length, 1), 'Enabling debug in the queue shows one prompt');
            const choices = prompts()[0].packet.extra.filter(part => part.clickEvent);
            assert.deepEqual(choices.map(part => part.text.trim()), ['[SIDE]', '[DIAGONAL]', '[STRONGEST TEAM]']);
            command(choices[2].clickEvent.value);
            await eventually(() => assert.equal(readChoice(), 'none'), 'Clicking Strongest Team persists the legacy route');
            command(choices[0].clickEvent.value);
            await eventually(() => assert(chat.some(row => row.text.includes('already has a saved choice'))), 'Old prompt cannot overwrite the map');
            assert.equal(readChoice(), 'none');

            send('Protect your bed and destroy the enemy beds.');
            for (const itemName of firstRushPregameLines) {
                peer.write('scoreboard_score', { itemName, action: 1, scoreName: 'bedwars' });
            }
            peer.write('scoreboard_score', { itemName: 'Diamond II in 5:00', action: 0, scoreName: 'bedwars', value: 5 });
            await eventually(() => assert.match(latestTab.get(green) || '', /\[Sniper\]/), 'Green shows its Urchin tag');
            assert(![...firstRushStyles.values()].some(Boolean), 'First Rush is off by default');
            await setFirstRushVisibility(false, true);
            await eventually(() => {
                assert.match(latestTab.get(green) || '', /\[FIRST\].*\[Sniper\]/);
                assert(!firstRushStyles.get(normal));
            }, 'The tagged Green team outranks Aqua despite lower combined FKDR');
            await setFirstRushVisibility(true, false);
            await eventually(() => assert(!firstRushStyles.get(green)), 'Turning the setting off clears the marker');
            command('/firstrush modify diagonal test SPEEDWAY');
            await eventually(() => assert.equal(readChoice(), 'diagonal'), 'The saved route can be edited in a match');
            await eventually(() => assert(firstRushStyles.get(normal)), 'The saved switch shows a diagonal marker');
            await setFirstRushVisibility(false, true);
            await eventually(() => assert(!firstRushStyles.get(normal)), 'The ranked switch cannot show a saved diagonal marker');
            command('/firstrush debug off');
            await eventually(() => assert(chat.some(row => row.text.includes('Map editing is off'))), 'First-rush debug disabled');
            await setFirstRushVisibility(true, false);
            await eventually(() => {
                assert.equal(readChoice(), 'diagonal');
                for (const uuid of [normal, nicked]) {
                    assert.equal(firstRushStyles.get(uuid)?.color, 'dark_red');
                    assert.notEqual(firstRushStyles.get(uuid)?.bold, true);
                }
                assert.match(latestTab.get(normal), /FastTags \[FIRST\]/);
                assert.match(latestTab.get(nicked), /LateTags \[FIRST\] \[NICK\]/);
            }, 'The saved diagonal targets Aqua from Yellow with debug off and no mode line');

            command('/firstrush remove TeSt Speedway');
            send('Roster0 was killed by LateTags. FINAL KILL!');
            send("Roster1 was LateTags's final #42. FINAL KILL!");
            send('TEAM ELIMINATED > Green Team has been eliminated!');
            await eventually(() => {
                assert.match(latestTab.get(nicked) || '', /\[NICK\].*\[TEAMWIPER\]/);
                assert.doesNotMatch(latestTab.get(nicked), /\[FIRST\]/);
            }, 'Teamwiper supersedes first rush while preserving the nick tag');
            assert.equal(readChoice(), 'diagonal');
            assert(firstRushStyles.get(normal), 'Turning debug off leaves saved tags visible');

            async function reconnect(serverId) {
                let disconnected = false;
                player.once('end', () => { disconnected = true; });
                player.socket.destroy();
                await eventually(() => assert(disconnected), 'The client disconnects');
                rejoiningFirstRush = true;
                firstRushServerId = serverId;
                latestTab.clear();
                firstRushStyles.clear();
                player = connectPlayer();
            }
            await reconnect('mini1A');
            await eventually(() => assert.match(latestTab.get(normal) || '', /FastTags \[FIRST\]/), 'The reconnect restores the saved map');
            firstRushStyles.clear();
            send('Protect your bed and destroy the enemy beds.');
            await eventually(() => assert(chat.filter(row => row.text === 'Protect your bed and destroy the enemy beds.').length >= 2),
                'The reconnect receives the match introduction');
            await eventually(() => assert(firstRushStyles.get(normal)), 'The match introduction preserves the first-rush marker');

            command('/firstrush debug on');
            command('/firstrush remove TEST speedway');
            await eventually(() => {
                assert.equal(readChoice(), undefined);
                assert(!firstRushStyles.get(normal));
                assert.match(latestTab.get(nicked) || '', /\[NICK\]/);
            }, 'Removing the map clears the rush tag');
            command('/firstrush set diagonal Test Speedway');
            await eventually(() => assert(firstRushStyles.get(normal)), 'Restoring the saved map choice reapplies the marker');
            await reconnect('mini2B');
            await eventually(() => assert.match(latestTab.get(normal) || '', /FastTags/), 'The new server renders Tab');
            assert(!firstRushStyles.get(normal), 'A different server cannot inherit the map');
            assert(!chat.some(row => row.text.includes('[Stats Debug]')), 'First-rush editing does not enable stats debug');
            console.log('PASS real proxy: ranked and saved first rush, setting, tag priority, and same-match reconnect');
            return;
        }
        if (teamwipe) {
            const sendChat = text => peer.write('chat', { message: JSON.stringify({ text }), position: 0 });
            const firstFinal = 'Roster0 was killed by FastTags. FINAL KILL!';
            const lastFinal = "Roster1 was FastTags's final #42. FINAL KILL!";
            const teamEliminated = 'TEAM ELIMINATED > Green Team has been eliminated!';
            const wiperUuid = '2'.repeat(32);
            if (teamwipeDoubles) {
                await eventually(async () => assert((await getJson(`http://127.0.0.1:${health}/health`)).liveGame.bedwarsPregameActive), 'Doubles waiting room detected');
                sendChat('Protect your bed and destroy the enemy beds.');
                for (const itemName of doublesPregameLines) {
                    peer.write('scoreboard_score', { itemName, action: 1, scoreName: 'bedwars' });
                }
                peer.write('scoreboard_score', { itemName: 'Diamond II in 5:00', action: 0, scoreName: 'bedwars', value: 5 });
            }
            await eventually(() => assert(roster.every(({ uuid }) => latestTab.get(uuid.replace(/-/g, ''))?.includes('10.00'))), 'All teams are in Tab');
            if (!teamwipeDoubles) sendChat('Protect your bed and destroy the enemy beds.');
            sendChat(firstFinal);
            sendChat(lastFinal);
            await eventually(() => assert(chat.some(row => row.text === lastFinal)), 'Both finals were relayed');
            assert(!latestTab.get(wiperUuid).includes('[TEAMWIPER]'));
            peer.write('player_info', { action: 'remove_player', data: roster.slice(3).map(({ uuid }) => ({ uuid })) });
            sendChat(teamEliminated);
            if (teamwipeDoubles) {
                sendChat('Teamwipe check complete');
                await eventually(() => assert(chat.some(row => row.text === 'Teamwipe check complete')), 'The proxy processed the team elimination');
                assert(!tab.some(row => row.uuid === wiperUuid && row.text.includes('[TEAMWIPER]')), 'Doubles never displays the tag after the mode line disappears');
                console.log('PASS real proxy: [TEAMWIPER] stays hidden in Doubles');
                return;
            }
            await eventually(() => {
                assert.match(latestTab.get(wiperUuid) || '', /FastTags \[TEAMWIPER\]/);
                assert.equal(teamwiperColor, 'gold');
            }, 'The gold Tab tag appears after the whole team is eliminated');
            peer.write('scoreboard_team', { team: 'Blue1', mode: 3, players: ['StatsTester'] });
            await eventually(() => assert.equal(teamwiperColor, undefined), 'A team change hides a teammate’s tag');
            peer.write('scoreboard_team', { team: 'Red1', mode: 3, players: ['StatsTester'] });
            await eventually(() => assert.equal(teamwiperColor, 'gold'), 'The tag returns when the player is an opponent');
            sendChat('You left the game');
            await eventually(() => {
                assert(chat.some(row => row.text === 'You left the game'));
                assert.equal(teamwiperColor, undefined);
            }, 'Leaving clears the Tab annotation');
            console.log('PASS real proxy: [TEAMWIPER] uses retained team members and works with session tracking off');
            return;
        }
        if (fresh) {
            const freshUuid = '2'.repeat(32);
            let freshTeam;
            await eventually(() => {
                assertRunning(child);
                assert.match(latestTab.get(freshUuid) || '', /FastTags \[FRESH\]/);
                assert.equal(freshTabColors.get(freshUuid), 'light_purple');
                assert.match(latestTab.get(roster[0].uuid.replace(/-/g, '')) || '', /0\.00/);
                assert(!latestTab.get(roster[0].uuid.replace(/-/g, '')).includes('[FRESH]'));
                assert.match(latestTab.get('3'.repeat(32)) || '', /10\.00/);
                assert(!latestTab.get('3'.repeat(32)).includes('[FRESH]'));
                freshTeam = nametagPackets.find(packet => packet.players?.includes('FastTags') && packet.suffix === ' \u00a7d[FRESH]');
                assert(freshTeam);
                assert(freshTeam.prefix.includes('\u00a79B '), 'The player keeps their blue team prefix');
            }, 'Pink [FRESH] in Tab and above the player');
            assert(!nametagPackets.some(packet => packet.players?.includes('LateTags') && packet.suffix?.includes('[FRESH]')));
            const beforeTeamChange = nametagPackets.length;
            peer.write('scoreboard_team', { team: 'Blue1', mode: 3, players: ['StatsTester'] });
            await eventually(() => {
                const text = latestTab.get(freshUuid);
                assert.match(text, /0\.00/);
                assert(!text.includes('[FRESH]'));
                assert(nametagPackets.slice(beforeTeamChange).some(packet => packet.team === freshTeam.team
                    && /0\.00/.test(packet.suffix) && !packet.suffix.includes('[FRESH]')));
            }, 'A team change hides [FRESH] on a teammate in Tab and nametags', 8000);
            const beforeTeamRestore = nametagPackets.length;
            peer.write('scoreboard_team', { team: 'Red1', mode: 3, players: ['StatsTester'] });
            await eventually(() => {
                assert.equal(freshTabColors.get(freshUuid), 'light_purple');
                assert(nametagPackets.slice(beforeTeamRestore).some(packet => packet.team === freshTeam.team
                    && packet.suffix === ' \u00a7d[FRESH]'));
            }, 'Both tags return when the player is an opponent', 8000);

            // Invalidate the shared fetch cache, then request a normal roster refresh.
            player.write('chat', { message: '/apikey hypixel replacement-fixture' });
            await eventually(() => assert(chat.some(row => row.text.includes('Hypixel API key updated.'))), 'Save the replacement key', 5000);
            const beforeRefresh = nametagPackets.length;
            player.write('chat', { message: '/tabstats on' });
            await eventually(() => {
                assertRunning(child);
                const text = latestTab.get(freshUuid) || '';
                assert.match(text, /10\.00/);
                assert(!text.includes('[FRESH]'));
                assert(nametagPackets.slice(beforeRefresh).some(packet => packet.team === freshTeam.team
                    && /10/.test(packet.suffix) && !packet.suffix.includes('[FRESH]')));
            }, 'Later activity clears [FRESH] in Tab and nametags', 8000);
            console.log('PASS real proxy: pink [FRESH] in Bed Wars Tab and nametags, cleared on refresh');
            return;
        }
        if (recovery) {
            const matches = phrase => chat.filter(row => row.text.includes(phrase)).length;
            const healthUrl = 'http://127.0.0.1:' + health;
            await eventually(() => assert.equal(matches('Hypixel rejected your API key'), 1), 'One rejection notice');
            // Finish the normal match-start refreshes and the failed opening scan.
            if (recovery !== 'late') await eventually(() => assert(matches('[FAIL]')), 'Initial scan prints failed rows', 15000);
            await new Promise(resolve => setTimeout(resolve, 5500));
            const providerRequests = () => fs.readFileSync(path.join(directory, 'requests.jsonl'), 'utf8')
                .trim().split('\n').map(JSON.parse);
            const rosterRequests = () => providerRequests().filter(row => row.provider === 'hypixel');
            const healthy = providerRequests().find(row => row.provider === 'healthy-old');
            if (recovery === 'mixed') assert(healthy);
            assert.equal(rosterRequests().length, 0);
            const partyMessages = () => upstreamChat.filter(command => /^\/(pc|p chat) /i.test(command)).length;
            const partyCountBeforeSave = partyMessages();
            if (recovery === 'command' || recovery === 'nametags' || recovery === 'late') {
                player.write('chat', { message: '/apikey hypixel replacement-fixture' });
            } else {
                fs.writeFileSync(path.join(directory, 'statmod_key.txt'), 'replacement-fixture\nsynthetic-key\n\n');
                if (recovery === 'notification') {
                    const response = await fetch(healthUrl + '/settings-changed', { method: 'POST',
                        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ changes: [], silent: true }) });
                    assert.equal(response.status, 200);
                }
            }
            await eventually(() => {
                assert.equal(matches('Key working.'), 1);
                for (const {name} of roster) {
                    assert.equal(rosterRequests().filter(row => row.name === name).length, healthy?.name === name ? 0 : 1);
                }
                if (recovery === 'nametags') {
                    assert(nametagPackets.some(packet => /10/.test(packet.suffix)), 'Recovered FKDR reaches a nametag packet');
                } else {
                    for (const id of ['2', '3']) assert(latestTab.get(id.repeat(32))?.includes('10.00'));
                }
            }, 'Recover both players without any more server packets', 8000);
            assert.equal(matches('Hypixel rejected your API key'), 1);
            if (recovery === 'late') {
                fs.writeFileSync(path.join(directory,'release-old'), '');
                await eventually(() => assert(fs.readFileSync(path.join(directory,'requests.jsonl'),'utf8').includes('"released"')), 'Release old request');
                await new Promise(resolve => setTimeout(resolve, 300));
                for (const p of roster) assert(latestTab.get(p.uuid.replace(/-/g,''))?.includes('10.00'));
                assert.equal(matches('Hypixel rejected your API key'), 1);
            }
            assert.equal(partyMessages(), partyCountBeforeSave, 'Recovery stays private with auto-share enabled');
            player.write('chat', { message: '/share all' });
            await eventually(() => assert(matches('No scan for this game')), 'Manual share rebuilds failed scan');
            console.log('PASS automatic mid-game Hypixel key recovery via ' + recovery);
            return;
        }
        await eventually(() => {
            assertRunning(child);
            assert(tab.some(row => row.uuid === '3'.repeat(32) && row.text.includes('10.00') && row.text.includes('[U:...]')));
        }, 'Primary LateTags stats before tags and ping', 4000);
        assert(!tab.some(row => row.uuid === '3'.repeat(32) && /sniper/i.test(row.text)));
        player.write('chat', { message: '/scan' });
        await new Promise(resolve => setTimeout(resolve, 1500));
        assertRunning(child);
        assert(!chat.some(row => /SCAN RESULTS|SCAN COMPLETE|FKDR:/.test(row.text)),
            'Local scan results and headers wait while another player is still loading');
        await eventually(() => {
            assertRunning(child);
            assert(tab.some(row => row.uuid === '3'.repeat(32) && /sniper/i.test(row.text)));
            assert(chat.some(row => row.text.includes('FastTags') && row.text.includes('FKDR:')));
            assert(chat.some(row => row.text.includes('LateTags') && row.text.includes('FKDR:')));
        }, 'Late tags enrich Tab Stats and finish the scan', 12000);
        assert.equal(chat.filter(row => row.text.includes('FastTags') && row.text.includes('FKDR:')).length, 1);
        assert.equal(chat.filter(row => row.text.includes('LateTags') && row.text.includes('FKDR:')).length, 1);
        assert(!chat.some(row => row.text.includes('SCAN COMPLETE')), 'Scan has no completion footer');
        const headerIndex = chat.findIndex(row => row.text.includes('SCAN RESULTS'));
        assert.equal(chat[headerIndex].text, 'SCAN RESULTS');
        assert.equal(chat[headerIndex + 1].text.trim(), '', 'Blank chat packet after the results heading');
        assert.match(chat[headerIndex + 2].text, /TEAM$/);
        const lastPlayerIndex = chat.findLastIndex(row => row.text.includes('FKDR:'));
        await eventually(() => assert.equal(chat[lastPlayerIndex + 1]?.text.trim(), ''), 'Blank chat packet after the final player');
        const taggedRow = chat.find(row => row.text.includes('LateTags') && row.text.includes('FKDR:'));
        assert(taggedRow.packet.extra.some(part => part.hoverEvent && part.clickEvent), 'Buffered badges retain their hover/click actions');

        // Configure the actual proxy through Minecraft chat, without making
        // extra lookups or resetting the allowance already spent above.
        const budgetBefore = (await getJson(`http://127.0.0.1:${health}/health`)).urchinUsage.localBudget.remaining;
        player.write('chat', { message: '/urchinrate delay 350' });
        await eventually(async () => {
            assert.equal((await getJson(`http://127.0.0.1:${health}/health`)).urchinUsage.minSpacingMs, 350);
        }, 'Changing Urchin delay immediately');
        player.write('chat', { message: '/urchinrate concurrency 1' });
        await eventually(async () => {
            assert.equal((await getJson(`http://127.0.0.1:${health}/health`)).urchinUsage.concurrency, 1);
        }, 'Changing Urchin concurrency immediately');
        const savedRate = JSON.parse(fs.readFileSync(path.join(directory, 'features_config.json')));
        assert.equal(savedRate.urchinRequestDelayMs, 350);
        assert.equal(savedRate.urchinRequestConcurrency, 1);
        assert.equal(savedRate.autoStatsDenickEnabled, false);
        assert(chat.some(row => row.text.includes('Delay: 350 ms')));
        player.write('chat', { message: '/urchinrate concurrency 0' });
        await eventually(() => assert(chat.some(row => row.text.includes('whole number from 1 to 16'))), 'Invalid Urchin setting feedback');
        assert.equal((await getJson(`http://127.0.0.1:${health}/health`)).urchinUsage.concurrency, 1);
        player.write('chat', { message: '/urchinrate reset' });
        await eventually(async () => {
            const rate = (await getJson(`http://127.0.0.1:${health}/health`)).urchinUsage;
            assert.equal(rate.minSpacingMs, 200); assert.equal(rate.concurrency, 1);
            assert.equal(rate.localBudget.remaining, budgetBefore);
        }, 'Restoring Urchin defaults without refilling the budget');
        assert(!upstreamChat.some(text => text.startsWith('/urchinrate')), 'Settings commands stay local');

        const hypixelSpent = (await getJson(`http://127.0.0.1:${health}/health`)).hypixelUsage.lastFiveMinutes;
        player.write('chat', { message: '/hypixelrate delay 350' });
        await eventually(async () => assert.equal((await getJson(`http://127.0.0.1:${health}/health`)).hypixelUsage.queue.gameSpacingMs, 350), 'Changing Hypixel delay');
        player.write('chat', { message: '/hypixelrate concurrency 1' });
        await eventually(async () => assert.equal((await getJson(`http://127.0.0.1:${health}/health`)).hypixelUsage.queue.concurrency, 1), 'Changing Hypixel concurrency');
        const savedHypixel = JSON.parse(fs.readFileSync(path.join(directory, 'features_config.json')));
        assert.equal(savedHypixel.hypixelRequestDelayMs, 350);
        assert.equal(savedHypixel.hypixelRequestConcurrency, 1);
        assert.equal(savedHypixel.urchinRequestDelayMs, 200);
        assert.equal(savedHypixel.urchinRequestConcurrency, 1);
        const priorMessages = chat.length;
        player.write('chat', { message: '/hypixelrate delay -1' });
        await eventually(() => assert(chat.slice(priorMessages).some(row => row.text.includes('whole number from 0 to 60000'))), 'Invalid Hypixel delay feedback');
        assert.equal((await getJson(`http://127.0.0.1:${health}/health`)).hypixelUsage.queue.gameSpacingMs, 350);
        player.write('chat', { message: '/hypixelrate reset' });
        await eventually(async () => {
            const rate = (await getJson(`http://127.0.0.1:${health}/health`)).hypixelUsage;
            assert.equal(rate.queue.gameSpacingMs, 150); assert.equal(rate.queue.concurrency, 2);
            assert.equal(rate.lastFiveMinutes, hypixelSpent);
        }, 'Restoring Hypixel defaults without resetting usage');
        assert(!upstreamChat.some(text => text.startsWith('/hypixelrate')));

        // A full Bed Wars tab can receive a fresh display-name packet every
        // second. Later entries must not have their 175 ms stagger reset
        // forever, and cached rows must survive the server replacements.
        peer.write('player_info', { action: 'add_player', data: extraPlayers.map(p => ({ ...p, properties: [], gamemode: 0, ping: 1, displayName: null })) });
        for (const [team, prefix, names, mode] of [
            ['Red1', '\u00a7cR ', extraPlayers.slice(0, 3).map(p => p.name), 3],
            ['Blue1', '\u00a79B ', extraPlayers.slice(3, 5).map(p => p.name), 3],
            ['Green1', '\u00a7aG ', extraPlayers.slice(5, 9).map(p => p.name), 0],
            ['Yellow1', '\u00a7eY ', extraPlayers.slice(9).map(p => p.name), 0]
        ]) peer.write('scoreboard_team', { team, mode, name: team, prefix, suffix: '', friendlyFire: 0,
            nameTagVisibility: 'always', color: 15, players: names });
        roster = [...roster, ...extraPlayers];
        const refresh = () => peer.write('player_info', { action: 'update_display_name', data: roster.map((p, i) => ({
            uuid: p.uuid, displayName: JSON.stringify({ text: `Server row ${i}` })
        })) });
        refresh();
        refreshTimer = setInterval(refresh, 1000);
        await eventually(() => {
            assertRunning(child);
            for (const p of roster) assert(latestTab.get(p.uuid.replace(/-/g, ''))?.includes('10.00'), `${p.name} must keep its loaded stats during repeated server updates`);
        }, 'All sixteen rows render while server display updates continue', 8000);
        await new Promise(resolve => setTimeout(resolve, 1150));
        for (const p of roster) assert(latestTab.get(p.uuid.replace(/-/g, ''))?.includes('10.00'), 'Another raw server update must not leave loaded stats hidden');
        clearInterval(refreshTimer); refreshTimer = null;
        await eventually(() => {
            assertRunning(child);
            for (const p of roster) assert(!latestTab.get(p.uuid.replace(/-/g, ''))?.includes('[U:...]'), 'Paced tags eventually finish after the primary stats');
        }, 'Finishing paced tag enrichment without delaying primary stats', 12000);
        const requests = fs.readFileSync(path.join(directory, 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        assert.equal(requests.filter(r => r.provider === 'mojang_fallback').length,
            rateLimitedMojang ? new Set(requests.filter(r => r.provider === 'hypixel').map(r => r.name)).size : slowMojang ? 1 : 0,
            'Rate-limited or stalled names use one shared official fallback across tab and Scan.');
        if (slowMojang) {
            const primary = requests.find(r => r.provider === 'mojang' && r.name === 'FastTags');
            const fallback = requests.find(r => r.provider === 'mojang_fallback' && r.name === 'FastTags');
            assert(fallback.at - primary.at >= 980 && fallback.at - primary.at < 1600);
            assert.equal(requests.filter(r => r.provider === 'mojang_cancel' && r.name === 'FastTags').length, 1);
        }
        const initialTagsFinishedAt = Math.max(...requests.filter(r => r.provider === 'tags_end' && ['FastTags', 'LateTags'].includes(r.name)).map(r => r.at)) - started;
        const resultRows = chat.filter(row => row.text.includes('FKDR:'));
        assert(resultRows.every(row => row.at >= initialTagsFinishedAt), 'All scan rows follow the slow tag check');
        let activeTags = 0, peakTags = 0, previousTagStart = null;
        for (const request of requests) {
            if (request.provider === 'tag_http') {
                peakTags = Math.max(peakTags, ++activeTags);
                if (previousTagStart !== null) assert(request.at - previousTagStart >= 180, 'Real proxy tag starts retain the paced floor within timestamp tolerance');
                previousTagStart = request.at;
            } else if (request.provider === 'tag_http_end') activeTags--;
        }
        assert(peakTags <= 4, 'The real proxy must respect the shared physical-request cap');
        assert(requests.some(row => row.provider === 'tag_http'));
        assert(requests.filter(row => row.provider === 'tag_http').every(row => row.name.length <= 2));
        for (const name of ['FastTags', 'LateTags', ...extraPlayers.map(p => p.name)]) for (const provider of [rateLimitedMojang ? 'mojang_fallback' : 'mojang', 'hypixel', 'tags']) {
            assert.equal(requests.filter(row => row.provider === provider && row.name === name).length, 1,
                `${name}: prefetch, scan and repeated tab updates share one ${provider} request`);
        }
        fs.mkdirSync(path.join(root, 'output/progressive-stats'), { recursive: true });
        fs.writeFileSync(path.join(root, 'output/progressive-stats/packets.json'), JSON.stringify({ tab, chat, requests }, null, 2));
        console.log('PASS real proxy: early Tab Stats, complete scan batches, stable sixteen-player refreshes, provider deduplication' + (rateLimitedMojang ? ', and immediate official fallback during Mojang rate limits.' : slowMojang ? ', and one delayed Mojang fallback with loser cancellation.' : '.'));
    } catch (error) { console.error(child?.output, JSON.stringify({ tab, chat }, null, 2)); throw error; }
    finally {
        clearInterval(refreshTimer);
        player?.end(); peer?.end(); player?.socket?.destroy(); peer?.socket?.destroy(); upstream.close();
        await stopChild(child);
        fs.rmSync(directory, { recursive: true, force: true });
    }
}
run().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
