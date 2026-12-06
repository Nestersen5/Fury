const assert = require('assert');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const axios = require('axios');
const { installApiKillSwitch } = require('../../src/net/apiKillSwitch');
const { createProviderRequestUsage, installProviderRequestUsage, COSMETIC_USAGE_HEADER } = require('../../src/net/providerRequestUsage');
const { createProviderUsageCsv } = require('../../src/storage/providerUsageCsv');
const {
    API_KEY_TYPES,
    createApiKeyCommandHandler,
    formatUsageCountdown
} = require('../../features/api_key_commands.js');

const sent = [];
const keys = {
    hypixel: 'primary-old',
    urchin: '',
    aurora: '',
    seraph: ''
};
let savedKeys = null;
const changed = [];

const handler = createApiKeyCommandHandler({
    sendChat: (client, message) => sent.push(message),
    getKeys: () => keys,
    saveKeys: next => {
        savedKeys = { ...next };
    },
    loadKeyMeta: () => ({
        hypixelUpdatedAt: '2026-06-24 08:00:00'
    }),
    getHypixelApiUsageSnapshot: () => ({
        headers: { remaining: 299, resetInMs: 120000 },
        currentGameActive: true,
        currentGame: 8,
        currentGameMode: 'BEDWARS',
        lastMinute: 3,
        lastFiveMinutes: 9,
        currentWindow: { count: 9, remaining: 291, resetInMs: 120000 },
        limit: 300,
        queue: { active: 1, queued: 2, concurrency: 20, cooldownInMs: 0 },
        recent429: 0,
        keyPool: [{ label: 'primary', healthy: true, active: 1, requests: 5, failures: 0 }]
    }),
    getUrchinRateLimitSnapshot: () => ({
        limit: 120,
        remaining: 119,
        resetInMs: 60000,
        queuedPlayers: 1,
        requestInFlight: false,
        cachedPlayers: 2,
        cooldownInMs: 0
    }),
    getProviderRequestUsage: () => ({
        elapsedMs: 65000,
        current: { hypixel: 3, urchin: 2, aurora: 1 },
        previous: [{ hypixel: 8, urchin: 2, aurora: 4 }]
    }),
    onKeyChanged: (field, previous, next) => changed.push({ field, previous, next })
});

assert.strictEqual(API_KEY_TYPES.hypixel, 'Hypixel');
assert.strictEqual(formatUsageCountdown(65000), '1m 05s');

handler({}, ['/apikey']);
assert(!sent.some(message => String(message).includes('hypixel2')), 'Usage should not mention a second Hypixel key');

sent.length = 0;
handler({}, ['/apikey', 'view']);
assert(sent.some(message => String(message).includes('Hypixel updated:')), 'View should show key metadata');

sent.length = 0;
handler({}, ['/apikey', 'hypixel', 'primary-new']);
assert.strictEqual(keys.hypixel, 'primary-new');
assert.strictEqual(savedKeys.hypixel, 'primary-new');
assert.deepStrictEqual(changed.pop(), { field: 'hypixel', previous: 'primary-old', next: 'primary-new' });
assert(sent.some(message => String(message).includes('Hypixel API key updated.')), 'Update should confirm primary key change');

sent.length = 0;
handler({}, ['/apikey', 'usage']);
assert(sent.some(message => JSON.stringify(message).includes('Hypixel API Usage')), 'Usage should render Hypixel usage');
assert(sent.some(message => String(message).includes('Urchin API Usage')), 'Usage should render Urchin usage');
assert(sent.some(message => String(message).includes('primary')), 'Usage should render primary key health');
assert(sent.some(message => /Current \(1m 05s\).*Hypixel 3.*Urchin 2.*Aurora 1/.test(String(message))));
assert(sent.some(message => /Previous 5 min.*Hypixel 8.*Urchin 2.*Aurora 4/.test(String(message))));

async function checkProviderRequestUsage() {
    let now = 0;
    let session = createProviderRequestUsage(() => now);
    let paused = false;
    const cosmeticOrigin = 'http://127.0.0.1:1234';
    const transport = axios.create({
        adapter: async config => ({
            config,
            status: 200,
            headers: config.url.startsWith(cosmeticOrigin) ? { [COSMETIC_USAGE_HEADER]: '299999' } : {},
            data: null
        })
    });
    installProviderRequestUsage(transport, () => session, cosmeticOrigin);
    installApiKillSwitch(transport, () => paused);
    await transport.get('https://api.hypixel.net/v2/player');
    await transport.post('https://api.urchin.gg/v3/players');
    paused = true;
    await assert.rejects(transport.get('https://api.urchin.gg/v3/player/winstreaks'), { code: 'API_KILL_SWITCH' });
    paused = false;
    now = 300000;
    await transport.get(`${cosmeticOrigin}/api/cosmetics/search`);
    await transport.get('https://api.bordic.xyz/v3/player/profile');
    await transport.get('https://api.minecraftservices.com/minecraft/profile/lookup/name/Player');
    assert.deepStrictEqual(session.snapshot(), {
        elapsedMs: 0,
        current: { hypixel: 0, urchin: 0, aurora: 1, khadow: 0, mcstats: 0 },
        previous: [{ hypixel: 1, urchin: 1, aurora: 1, khadow: 0, mcstats: 0 }]
    });
    now = 8 * 300000;
    assert.strictEqual(session.snapshot().previous.length, 6);
    session = null;
    await transport.get('https://api.hypixel.net/v2/player');
}

async function checkProviderUsageArchive() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fury-usage-'));
    try {
        const file = path.join(directory, 'launcher_data', 'api-request-usage.csv');
        let now = Date.parse('2026-12-04T23:58:00Z');
        const first = createProviderRequestUsage(() => now, createProviderUsageCsv(file));
        first.record('hypixel');
        now += 300000;
        first.record('aurora');
        now += 12000;
        await first.close();
        await first.close();

        now = Date.parse('2026-12-06T09:00:00Z');
        const second = createProviderRequestUsage(() => now, createProviderUsageCsv(file));
        second.record('urchin');
        now += 60000;
        await second.close();

        assert.deepStrictEqual((await fs.readFile(file, 'utf8')).trimEnd().split('\r\n'), [
            'window_start_utc,window_end_utc,duration_seconds,complete,hypixel,urchin,aurora,khadow,mcstats',
            '2026-12-04T23:58:00.000Z,2026-12-05T00:03:00.000Z,300,true,1,0,0,0,0',
            '2026-12-05T00:03:00.000Z,2026-12-05T00:03:12.000Z,12,false,0,0,1,0,0',
            '2026-12-06T09:00:00.000Z,2026-12-06T09:01:00.000Z,60,false,0,1,0,0,0'
        ]);
    } finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
}

Promise.all([checkProviderRequestUsage(), checkProviderUsageArchive()]).then(() => console.log('API key command and connection usage tests passed.'), error => {
    console.error(error);
    process.exitCode = 1;
});
