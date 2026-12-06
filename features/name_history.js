'use strict';

const axios = require('axios');
const { version } = require('../package.json');
const { isAccountName } = require('../src/denick/identity');

function parseNameHistory(response) {
    const player = response?.data;
    if (response?.success !== true || !isAccountName(player?.username)) return null;
    const names = (Array.isArray(player.usernames) ? player.usernames : [])
        .filter(entry => isAccountName(entry?.username))
        .map(entry => ({
            name: entry.username,
            changedAt: typeof entry.changed_at === 'string' ? Date.parse(entry.changed_at) : NaN
        }))
        .sort((a, b) => (b.changedAt || 0) - (a.changedAt || 0));
    const current = names[0]?.name === player.username
        ? names.shift() : { name: player.username, changedAt: NaN };
    return { current, previous: names };
}

async function handleNameHistory(client, args, sendChat) {
    const target = args[1] || client.username;
    if (!isAccountName(target) || args.length > 2) {
        sendChat(client, '\u00a7cUsage: /history [player]');
        return;
    }

    sendChat(client, `\u00a76[Name History] \u00a77Looking up \u00a7f${target}\u00a77...`);
    let history;
    try {
        const key = process.env.CRAFTY_API_KEY?.trim();
        const response = await axios.get(`https://api.crafty.gg/api/v2/players/${target}`, {
            timeout: 5000,
            maxRedirects: 0,
            maxContentLength: 1024 * 1024,
            headers: {
                'User-Agent': `Fury/${version}`,
                ...(key ? { Authorization: `Bearer ${key}` } : {})
            }
        });
        history = parseNameHistory(response.data);
    } catch (error) {
        const status = error?.response?.status;
        const message = status === 404 ? 'Crafty could not find that player.'
            : status === 429 ? 'Crafty is busy. Try again later.'
            : status === 403 && error.response.headers?.['content-type']?.includes('text/html')
                ? 'Crafty blocked the proxy request. You can check the player on crafty.gg.'
            : status === 401 || status === 403 ? 'Crafty denied API access. Check your Crafty API key.'
            : 'Could not load name history from Crafty.';
        sendChat(client, `\u00a7c${message}`);
        return;
    }
    if (!history) {
        sendChat(client, '\u00a7cCrafty did not return a player profile.');
        return;
    }
    const date = entry => Number.isFinite(entry.changedAt)
        ? new Date(entry.changedAt).toISOString().slice(0, 10)
        : 'Date unknown';
    sendChat(client, '\u00a76Name History');
    sendChat(client, ` \u00a7a${history.current.name} \u00a78(Current) - ${date(history.current)}`);
    for (const entry of history.previous) {
        sendChat(client, ` \u00a7c${entry.name} \u00a78- ${date(entry)}`);
    }
    if (!history.previous.length) sendChat(client, '\u00a77Crafty has no previous usernames to show.');
}

module.exports = { handleNameHistory };
