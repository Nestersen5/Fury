'use strict';

const { parentPort } = require('worker_threads');
const { writeFileAtomic } = require('./atomic_file.js');

const fileQueues = new Map();
const sessionStates = new Map();

parentPort.on('message', (message = {}) => {
    if (!message.id || !message.filePath) return;
    const previous = fileQueues.get(message.filePath) || Promise.resolve();
    const next = previous
        .catch(() => {})
        .then(async () => {
            let value = message.value;
            let transientKeys;
            if (message.operation) {
                let state = sessionStates.get(message.filePath);
                if (!state) {
                    state = require('../session/sessionWorkerState').createSessionWorkerState(message.filePath);
                    sessionStates.set(message.filePath, state);
                }
                if (message.operation === 'readSessions') {
                    const result = state.readBatch(message.source, message.cursor);
                    parentPort.postMessage({ id: message.id, label: message.label, result });
                    return;
                }
                if (message.operation === 'projectSessions') {
                    const result = state.project(message.snapshot, message.revision, message.options);
                    parentPort.postMessage({ id: message.id, label: message.label, result },
                        result.historyBytes ? [result.historyBytes] : []);
                    return;
                }
                ({ value, transientKeys } = state.publication(message.snapshot));
            }
            const payload = JSON.stringify(value, null, Number(message.space) || 0);
            const publication = await writeFileAtomic(message.filePath, payload, 'utf8',
                {
                    publication: message.operation === 'saveSessions' || message.publication === true,
                    expectedStamp: message.expectedStamp
                });
            parentPort.postMessage({ id: message.id, label: message.label || '', error: null, publication, transientKeys });
        })
        .catch((error) => {
            parentPort.postMessage({
                id: message.id,
                label: message.label || '',
                error: error?.message || String(error)
            });
        });
    fileQueues.set(message.filePath, next);
    next.finally(() => {
        if (fileQueues.get(message.filePath) === next) fileQueues.delete(message.filePath);
    });
});
