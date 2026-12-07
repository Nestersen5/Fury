'use strict';

const { getCiphers } = require('node:crypto');

const available = getCiphers();
if (!available.includes('aes-128-cfb8') && available.includes('aes-128-ecb')) {
    // Client captures these factories on its first load. Keep the protocol
    // library in charge of the handshake and stream wiring on both connections.
    const encryption = require('minecraft-protocol/src/transforms/encryption');
    const { createCipher, createDecipher } = require('./minecraftCfb8');
    encryption.createCipher = createCipher;
    encryption.createDecipher = createDecipher;
}

module.exports = require('minecraft-protocol');
