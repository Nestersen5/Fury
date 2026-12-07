'use strict';

const net = require('net');
const { getCiphers } = require('node:crypto');
const { ownListener } = require('../bootstrap/shutdownResources');

// Electron can lack native CFB8. On those runtimes, keep the protocol's
// default compression so its JavaScript cipher processes fewer bytes.
const hasNativeCfb8 = getCiphers().includes('aes-128-cfb8');
// With native encryption, ordinary chunks can skip redundant compression.
const LOCAL_COMPRESSION_THRESHOLD = 256 * 1024;

function configureLocalCompression(client) {
    if (!hasNativeCfb8) return;
    const write = client.write;
    const setThreshold = client.setCompressionThreshold;
    if (typeof setThreshold !== 'function') return;
    client.write = function (name, data) {
        if (name !== 'compress') return write.call(this, name, data);
        client.write = write;
        // minecraft-protocol installs its default immediately after writing
        // this packet. Use the negotiated value for that first installation.
        client.setCompressionThreshold = function () {
            client.setCompressionThreshold = setThreshold;
            return setThreshold.call(this, LOCAL_COMPRESSION_THRESHOLD);
        };
        return write.call(this, name, { ...data, threshold: LOCAL_COMPRESSION_THRESHOLD });
    };
}

// The primary listener binds 127.0.0.1. Deliver IPv6 loopback sockets to its
// existing protocol handler, retaining one Minecraft/HTTP application owner.
// No wildcard bind, TCP relay or separate protocol/authentication implementation.
function ownIpv6Loopback(primary, logger = console) {
    let stopping = false;
    const abort = new AbortController();
    const server = net.createServer(socket => {
        if (stopping) socket.destroy();
        else primary.emit('connection', socket);
    });
    const owner = ownListener(server);
    server.on('error', error => {
        if (stopping) return;
        if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) {
            logger.warn('[Network] IPv6 loopback is unavailable; IPv4 loopback remains active.');
        } else {
            // A port conflict must not silently send ::1 clients to another app.
            primary.emit('error', error);
        }
    });
    const start = () => {
        if (stopping) return;
        const address = primary.address();
        if (address && typeof address === 'object') {
            server.listen({ port: address.port, host: '::1', ipv6Only: true, signal: abort.signal });
        }
    };
    function quiesce() {
        stopping = true;
        primary.removeListener('listening', start);
        abort.abort();
        owner.quiesce();
    }
    primary.once('close', quiesce);
    if (primary.listening) start();
    else primary.once('listening', start);
    return {
        quiesce,
        async close() {
            quiesce();
            await owner.close();
            primary.removeListener('close', quiesce);
        }
    };
}

module.exports = { ownIpv6Loopback, configureLocalCompression };
