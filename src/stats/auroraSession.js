'use strict';

const periods = { daily: '24 hours', weekly: '7 days', monthly: '28 days' };
const counter = /^(?:(?:eight_one|eight_two|four_three|four_four|two_four)_)?(?:wins|losses|kills|deaths|final_kills|final_deaths|beds_broken|beds_lost|games_played)_bedwars$/;
const streak = /^(?:(?:eight_one|eight_two|four_three|four_four|two_four)_)?winstreak$/;

async function fetchAuroraBedwarsSession(axios, { player, period, key, signal }) {
    if (!Object.hasOwn(periods, period)) return { error: 'Aurora offers daily, weekly, and monthly Bed Wars stats.' };
    if (!/^[a-z0-9_]{1,16}$/i.test(player)) return { error: 'Enter a valid Minecraft player name.' };
    if (!key) return { error: 'Add an Aurora API key to view Bed Wars period stats.' };
    try {
        const { data } = await axios.get(`https://api.bordic.xyz/v4/sessions/${period}`, {
            params: { name: player, key }, timeout: 6000, maxRedirects: 0, signal
        });
        if (data?.success !== true || !data.delta || typeof data.delta !== 'object' || Array.isArray(data.delta)) {
            return { error: 'Aurora has no Bed Wars stats for that period.' };
        }
        const Bedwars = {};
        for (const [field, value] of Object.entries(data.delta)) {
            if (field !== 'Experience' && !counter.test(field) && !streak.test(field)) continue;
            if (Number.isFinite(value)) Bedwars[field] = value;
            else if (Number.isFinite(value?.old) && Number.isFinite(value?.new)) Bedwars[field] = value.new - value.old;
        }
        const date = value => Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000
            ? new Date(value).toISOString().slice(0, 16).replace('T', ' ') : null;
        const start = date(data.start);
        const end = date(data.end);
        return {
            username: player,
            delta: { stats: { Bedwars } },
            periodLabel: `Aurora ${periods[period]}`,
            snapshotWindow: start && end ? `${start} to ${end} UTC` : null
        };
    } catch (error) {
        return { error: error?.response?.status === 404 ? 'Aurora has no Bed Wars stats for that period.'
            : 'Could not load Bed Wars period stats from Aurora.' };
    }
}

module.exports = { fetchAuroraBedwarsSession };
