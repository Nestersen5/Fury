'use strict';

const assert = require('node:assert/strict');
const { createCipheriv, getCiphers } = require('node:crypto');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const { createCipher, createDecipher } = require('../../src/net/minecraftCfb8');

const protocolRequire = createRequire(require.resolve('minecraft-protocol'));
const hasNativeCfb8 = getCiphers().includes('aes-128-cfb8');

function reference(secret, plaintext) {
    if (hasNativeCfb8) {
        const cipher = createCipheriv('aes-128-cfb8', secret, secret);
        return Buffer.concat([cipher.update(plaintext), cipher.final()]);
    }
    const { ModeOfOperation } = protocolRequire('aes-js');
    return Buffer.from(new ModeOfOperation.cfb(secret, secret, 1).encrypt(plaintext));
}

function split(bytes, lengths) {
    const chunks = [];
    let offset = 0;
    for (let i = 0; offset < bytes.length; i++) {
        const end = offset + lengths[i % lengths.length];
        chunks.push(bytes.subarray(offset, end));
        offset = end;
    }
    return chunks;
}

async function transform(create, secret, chunks) {
    const output = [];
    for await (const chunk of Readable.from(chunks).pipe(create(secret))) output.push(chunk);
    return Buffer.concat(output);
}

test('matches Minecraft AES-CFB8 through differently split writes', async () => {
    const secret = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const bytes = Buffer.from(Array.from({ length: 131091 }, (_, i) => (i ^ (i >>> 4) ^ (i >>> 9)) & 255));
    const expected = reference(secret, bytes);
    const ciphertext = await transform(createCipher, secret, split(bytes, [1, 15, 16, 17, 49153, 4095]));
    assert.deepEqual(ciphertext, expected);
    assert.deepEqual(await transform(createDecipher, secret, split(expected, [4095, 1, 4096, 4097, 8195, 13])), bytes);
});

test('resets feedback for a new connection and leaves callers’ buffers intact', async () => {
    const secret = Buffer.alloc(16);
    const input = Buffer.from('Independent Minecraft connection');
    const before = Buffer.from(input);
    const ciphertext = reference(secret, input);
    const ciphertextBefore = Buffer.from(ciphertext);
    const [first, second, decrypted, empty] = await Promise.all([
        transform(createCipher, secret, split(input, [1])),
        transform(createCipher, secret, [input]),
        transform(createDecipher, secret, split(ciphertext, [1])),
        transform(createDecipher, secret, [Buffer.alloc(0)])
    ]);
    assert.deepEqual(first, ciphertext);
    assert.deepEqual(second, ciphertext);
    assert.deepEqual(decrypted, before);
    assert.deepEqual(empty, Buffer.alloc(0));
    assert.deepEqual(input, before);
    assert.deepEqual(ciphertext, ciphertextBefore);
    assert.deepEqual(secret, Buffer.alloc(16));
});

test('destroying a connection while encryption yields discards the pending output', async () => {
    const stream = createCipher(Buffer.alloc(16));
    const closed = once(stream, 'close');
    let outputBytes = 0;
    stream.on('data', chunk => { outputBytes += chunk.length; });
    const written = new Promise(resolve => stream.write(Buffer.alloc(64 * 1024), resolve));
    stream.destroy();
    await Promise.all([closed, written]);
    assert.equal(outputBytes, 0);
});

test('rejects invalid key lengths before creating either stream', () => {
    for (const create of [createCipher, createDecipher]) {
        assert.throws(() => create(Buffer.alloc(15)), /16-byte shared secret/);
        assert.throws(() => create(Buffer.alloc(32)), /16-byte shared secret/);
    }
});
