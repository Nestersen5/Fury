'use strict';

const assert = require('node:assert/strict');
const { loadJavaProfile } = require('../../src/launcher/launcher_auth_worker');

const profile = { id: '11111111111111111111111111111111', name: 'Player' };
async function check(responses, expectedError) {
    const auth = { async getMinecraftJavaToken(options) {
        assert.equal(options.fetchProfile, false);
        return { token: 'fixture' };
    } };
    let calls = 0;
    global.fetch = async (url, options) => {
        assert.equal(url, 'https://api.minecraftservices.com/minecraft/profile');
        assert.equal(options.headers.Authorization, 'Bearer fixture');
        const result = responses[calls++];
        if (result instanceof Error) throw result;
        return new Response(JSON.stringify(result === 200 ? profile : {}), { status: result });
    };
    if (expectedError) await assert.rejects(loadJavaProfile(auth), expectedError);
    else assert.deepEqual(await loadJavaProfile(auth), profile);
    assert.equal(calls, responses.length);
}

async function main() {
    const originalFetch = global.fetch;
    try {
        await check([200]);
        await check([503, 200]);
        await check([new Error('network'), new Error('network')], /couldn’t load/);
        await check([404], /couldn’t find a Java profile/);
        await check([429], /too many requests/);
        await check([403], /didn’t allow/);
        await check([201, 201], /couldn’t load/);
        console.log('PASS Java profile sign-in and lookup failures');
    } finally {
        global.fetch = originalFetch;
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
