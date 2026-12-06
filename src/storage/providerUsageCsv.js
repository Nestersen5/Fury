'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const header = 'window_start_utc,window_end_utc,duration_seconds,complete,hypixel,urchin,aurora,khadow,mcstats\r\n';

function createProviderUsageCsv(file, logger = console) {
    let tail = Promise.resolve();
    return function appendWindows(windows) {
        if (!windows.length) return tail;
        const rows = windows.map(({ start, end, complete, counts }) => [
            new Date(start).toISOString(), new Date(end).toISOString(), (end - start) / 1000, complete,
            counts.hypixel, counts.urchin, counts.aurora, counts.khadow, counts.mcstats
        ].join(',')).join('\r\n') + '\r\n';
        tail = tail.then(async () => {
            await fs.mkdir(path.dirname(file), { recursive: true });
            const handle = await fs.open(file, 'a');
            try {
                const { size } = await handle.stat();
                await handle.appendFile((size ? '' : header) + rows, 'utf8');
            } finally {
                await handle.close();
            }
        }).catch(error => logger.warn(`[API usage] Could not write CSV: ${error.message}`));
        return tail;
    };
}

module.exports = { createProviderUsageCsv };
