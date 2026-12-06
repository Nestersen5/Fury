'use strict';

// A disposable auth process makes cancellation real: no device-code polling
// or partially written credentials remain in the active account directory.
const { Authflow, Titles } = require('prismarine-auth');
const { setTimeout: delay } = require('node:timers/promises');

async function loadJavaProfile(auth) {
    // The auth library suppresses errors from its optional profile lookup.
    const { token } = await auth.getMinecraftJavaToken({ fetchProfile: false, fetchCertificates: false });
    const lookupFailed = 'Fury couldn’t load your Minecraft Java profile. Try again in a few minutes.';
    for (let attempt = 0; attempt < 2; attempt++) {
        let response;
        try {
            response = await fetch('https://api.minecraftservices.com/minecraft/profile', {
                headers: { Authorization: `Bearer ${token}` },
                signal: AbortSignal.timeout(10000),
                redirect: 'error'
            });
            if (response.ok) {
                const profile = await response.json();
                if (profile?.id && profile?.name) return profile;
                throw new Error(lookupFailed);
            }
        } catch {
            if (attempt === 1) throw new Error(lookupFailed);
        }
        if (response?.status === 404) {
            throw new Error('Minecraft couldn’t find a Java profile for this account. Open Java Edition in the Minecraft Launcher with the same Microsoft account, then try again.');
        }
        if (response?.status === 429) throw new Error('Minecraft is receiving too many requests. Wait a few minutes, then try again.');
        if (response?.status === 401 || response?.status === 403) throw new Error('Minecraft didn’t allow Fury to read your Java profile. Try signing in again.');
        if (response && !response.ok && response.status < 500) break;
        if (attempt === 0) await delay(1000);
    }
    throw new Error(lookupFailed);
}

if (require.main === module) process.once('message', async ({ username, cachePath }) => {
    try {
        const auth = new Authflow(username, cachePath, {
            flow: 'live', authTitle: Titles.MinecraftNintendoSwitch, forceRefresh: true
        }, data => process.send?.({ type: 'code', data }));
        const profile = await loadJavaProfile(auth);
        process.send?.({ type: 'success', profile });
    } catch (error) {
        process.send?.({ type: 'error', error: String(error?.message || 'Microsoft sign-in failed.') });
    }
    process.disconnect?.();
});

module.exports = { loadJavaProfile };
