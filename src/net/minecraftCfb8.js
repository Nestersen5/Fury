'use strict';

// The AES round code is adapted from aes-js 3.1.2, Copyright (c) 2015 Richard Moore.
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

const { createCipheriv } = require('node:crypto');
const { Transform } = require('node:stream');

const BLOCK_BYTES = 16;
const DECRYPT_BATCH_BYTES = 4096;
const ENCRYPT_BYTES_PER_TURN = 32 * 1024;

const SBOX = Buffer.from(
    '637c777bf26b6fc53001672bfed7ab76ca82c97dfa5947f0add4a2af9ca472c0' +
    'b7fd9326363ff7cc34a5e5f171d8311504c723c31896059a071280e2eb27b275' +
    '09832c1a1b6e5aa0523bd6b329e32f8453d100ed20fcb15b6acbbe394a4c58cf' +
    'd0efaafb434d338545f9027f503c9fa851a3408f929d38f5bcb6da2110fff3d2' +
    'cd0c13ec5f974417c4a77e3d645d197360814fdc222a908846eeb814de5e0bdb' +
    'e0323a0a4906245cc2d3ac629195e479e7c8376d8dd54ea96c56f4ea657aae08' +
    'ba78252e1ca6b4c6e8dd741f4bbd8b8a703eb5664803f60e613557b986c11d9e' +
    'e1f8981169d98e949b1e87e9ce5528df8ca1890dbfe6426841992d0fb054bb16', 'hex'
);

function doubleByte(value) {
    return (value << 1) ^ (value & 0x80 ? 0x11b : 0);
}

function sharedSecret(value) {
    if (!(value instanceof Uint8Array) || value.length !== BLOCK_BYTES) {
        throw new TypeError('Minecraft AES-CFB8 requires a 16-byte shared secret');
    }
    return Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

const table0 = new Int32Array(256);
const table1 = new Int32Array(256);
const table2 = new Int32Array(256);
const table3 = new Int32Array(256);
for (let i = 0; i < SBOX.length; i++) {
    const sub = SBOX[i];
    const doubled = doubleByte(sub);
    const word = (doubled << 24) | (sub << 16) | (sub << 8) | (doubled ^ sub);
    table0[i] = word;
    table1[i] = (word >>> 8) | (word << 24);
    table2[i] = (word >>> 16) | (word << 16);
    table3[i] = (word >>> 24) | (word << 8);
}

function expandKey(secret) {
    const keys = new Int32Array(44);
    for (let i = 0; i < 4; i++) keys[i] = secret.readInt32BE(i * 4);
    let roundConstant = 1;
    for (let i = 4; i < keys.length; i += 4) {
        const last = keys[i - 1];
        const rotated = (SBOX[(last >>> 16) & 255] << 24) | (SBOX[(last >>> 8) & 255] << 16)
            | (SBOX[last & 255] << 8) | SBOX[last >>> 24];
        keys[i] = keys[i - 4] ^ rotated ^ (roundConstant << 24);
        keys[i + 1] = keys[i - 3] ^ keys[i];
        keys[i + 2] = keys[i - 2] ^ keys[i + 1];
        keys[i + 3] = keys[i - 1] ^ keys[i + 2];
        roundConstant = doubleByte(roundConstant);
    }
    return keys;
}

function encryptFirstByte(keys, a, b, c, d) {
    a ^= keys[0];
    b ^= keys[1];
    c ^= keys[2];
    d ^= keys[3];
    for (let i = 4; i < 40; i += 4) {
        const nextA = table0[a >>> 24] ^ table1[(b >>> 16) & 255] ^ table2[(c >>> 8) & 255] ^ table3[d & 255] ^ keys[i];
        const nextB = table0[b >>> 24] ^ table1[(c >>> 16) & 255] ^ table2[(d >>> 8) & 255] ^ table3[a & 255] ^ keys[i + 1];
        const nextC = table0[c >>> 24] ^ table1[(d >>> 16) & 255] ^ table2[(a >>> 8) & 255] ^ table3[b & 255] ^ keys[i + 2];
        d = table0[d >>> 24] ^ table1[(a >>> 16) & 255] ^ table2[(b >>> 8) & 255] ^ table3[c & 255] ^ keys[i + 3];
        a = nextA;
        b = nextB;
        c = nextC;
    }
    // CFB8 uses only the first byte of the encrypted feedback register.
    return SBOX[a >>> 24] ^ (keys[40] >>> 24);
}

function createCipher(secret) {
    const keys = expandKey(sharedSecret(secret));
    let a = keys[0], b = keys[1], c = keys[2], d = keys[3];
    let bytesThisTurn = 0;
    return new Transform({
        transform(input, _encoding, callback) {
            const output = Buffer.allocUnsafe(input.length);
            let offset = 0;
            const encryptSlice = () => {
                if (this.destroyed) return callback();
                const end = Math.min(input.length, offset + ENCRYPT_BYTES_PER_TURN - bytesThisTurn);
                bytesThisTurn += end - offset;
                for (; offset < end; offset++) {
                    const ciphertext = input[offset] ^ encryptFirstByte(keys, a, b, c, d);
                    output[offset] = ciphertext;
                    a = (a << 8) | (b >>> 24);
                    b = (b << 8) | (c >>> 24);
                    c = (c << 8) | (d >>> 24);
                    d = (d << 8) | ciphertext;
                }
                if (bytesThisTurn === ENCRYPT_BYTES_PER_TURN) {
                    // Let inbound traffic run without letting another write
                    // overtake this one or advance its feedback register.
                    setImmediate(() => {
                        bytesThisTurn = 0;
                        if (offset === input.length) callback(null, this.destroyed ? undefined : output);
                        else encryptSlice();
                    });
                } else {
                    callback(null, output);
                }
            };
            encryptSlice();
        },
        destroy(error, callback) {
            keys.fill(0);
            a = b = c = d = 0;
            callback(error);
        }
    });
}

function createDecipher(secret) {
    // On the wire this is still CFB8. Each decrypt byte's feedback register
    // is already known from the ciphertext, so AES can encrypt many registers
    // in one native call. ECB here is only the raw AES block primitive.
    const key = sharedSecret(secret);
    const aes = createCipheriv('aes-128-ecb', key, null).setAutoPadding(false);
    const ciphertext = Buffer.allocUnsafe(BLOCK_BYTES + DECRYPT_BATCH_BYTES);
    const registers = Buffer.allocUnsafe(BLOCK_BYTES * DECRYPT_BATCH_BYTES);
    const source = new DataView(ciphertext.buffer, ciphertext.byteOffset, ciphertext.length);
    const target = new DataView(registers.buffer, registers.byteOffset, registers.length);
    key.copy(ciphertext, 0);
    return new Transform({
        transform(input, _encoding, callback) {
            try {
                const output = Buffer.allocUnsafe(input.length);
                for (let offset = 0; offset < input.length; offset += DECRYPT_BATCH_BYTES) {
                    const count = Math.min(input.length - offset, DECRYPT_BATCH_BYTES);
                    input.copy(ciphertext, BLOCK_BYTES, offset, offset + count);
                    for (let i = 0; i < count; i++) {
                        const destination = i * BLOCK_BYTES;
                        for (let word = 0; word < BLOCK_BYTES; word += 4) {
                            target.setUint32(destination + word, source.getUint32(i + word, true), true);
                        }
                    }
                    const masks = aes.update(registers.subarray(0, count * BLOCK_BYTES));
                    for (let i = 0; i < count; i++) output[offset + i] = input[offset + i] ^ masks[i * BLOCK_BYTES];
                    ciphertext.copyWithin(0, count, count + BLOCK_BYTES);
                }
                callback(null, output);
            } catch (error) {
                callback(error);
            }
        },
        destroy(error, callback) {
            ciphertext.fill(0);
            registers.fill(0);
            aes.destroy();
            callback(error);
        }
    });
}

module.exports = { createCipher, createDecipher };
