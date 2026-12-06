'use strict';

// Off-thread JSON writer. Lazily spawns a single worker_threads worker that
// serializes writes per filePath via writeFileAtomic. The worker is held as
// a singleton inside the closure — must remain single-instance because
// multiple callers debounce-save to the same paths.

const { Worker } = require('worker_threads');

function createJsonWriter({ workerPath, logger = console } = {}) {
    if (!workerPath) throw new Error('createJsonWriter requires workerPath');

    let worker = null;
    let sequence = 0;
    const callbacks = new Map();
    let sealed = false;
    let failure = null;
    let draining = null;
    let closing = false;
    const waiters = new Set();

    function settled() {
        if (callbacks.size) return;
        for (const resolve of waiters) resolve();
        waiters.clear();
    }
    function fail(error) {
        failure ||= new Error('JSON persistence did not complete.');
        for (const { callback } of callbacks.values()) { try { callback?.(error); } catch {} }
        callbacks.clear();
        settled();
    }

    function ensureWorker() {
        if (worker) return worker;
        const next = new Worker(workerPath);
        next.unref();
        next.on('message', (message = {}) => {
            const pending = callbacks.get(message.id);
            if (pending) {
                callbacks.delete(message.id);
                if (message.error && pending.durable) failure ||= new Error('JSON persistence did not complete.');
                try { pending.callback?.(message.error || null, message.error ? undefined : message); }
                catch { failure ||= new Error('JSON persistence acknowledgement failed.'); }
                settled();
            }
            if (message.error) {
                logger.error(`[${message.label || 'Storage'}] Background save failed: ${message.error}`);
            }
        });
        next.on('error', (error) => {
            logger.error('[Storage] JSON writer worker failed:', error.message);
            fail(error.message);
        });
        next.on('exit', (code) => {
            if (!closing) fail(`Writer exited with code ${code}`);
            if (worker === next) worker = null;
        });
        worker = next;
        return next;
    }

    function dispatch(message, callback, durable) {
        if (sealed) throw new Error('JSON writer is shutting down.');
        const id = ++sequence;
        callbacks.set(id, { callback, durable });
        try { ensureWorker().postMessage({ ...message, id }); }
        catch (error) { fail(error.message); throw error; }
        return id;
    }

    function writeJsonOffThread(filePath, value, label = 'Storage', callback = null, { publication = false } = {}) {
        return dispatch({ filePath, value, label, publication }, (error, reply) => {
            if (typeof callback === 'function') callback(error, reply?.publication);
        }, true);
    }

    function writeSessionSnapshot(filePath, snapshot, expectedStamp, callback) {
        dispatch({ filePath, snapshot, expectedStamp, label: 'SessionStore', operation: 'saveSessions' }, (error, reply) => {
            callback(error, reply?.publication, reply?.transientKeys);
        }, true);
    }

    function request(message) {
        return new Promise((resolve, reject) => {
            dispatch(message, (error, reply) => {
                if (error) reject(new Error(error));
                else resolve(reply.result);
            }, false);
        });
    }

    function projectSessionHistory(filePath, snapshot, revision, options) {
        return request({ filePath, snapshot, revision, options, label: 'SessionHistory', operation: 'projectSessions' });
    }

    function readSessionBatch(filePath, source, cursor) {
        return request({ filePath, source, cursor, label: 'SessionHistory', operation: 'readSessions' });
    }

    function drain() {
        if (draining) return draining;
        sealed = true;
        worker?.ref();
        draining = (async () => {
            if (callbacks.size) await new Promise(resolve => waiters.add(resolve));
            if (failure) throw failure;
        })();
        return draining;
    }
    async function close() {
        await drain();
        if (failure) throw failure;
        closing = true;
        if (worker) await worker.terminate();
    }
    return { writeJsonOffThread, writeSessionSnapshot, projectSessionHistory, readSessionBatch, ensureJsonWriterWorker: ensureWorker, drain, close };
}

module.exports = { createJsonWriter };
