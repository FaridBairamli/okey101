'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Lightweight, zero-dependency RFC 6455 WebSocket client wrapper
 * with Socket.IO-style .emit(event, data) and .on(event, handler) API.
 */
class WSClient extends EventEmitter {
  constructor(socket, id) {
    super();
    this.socket = socket;
    this.id = id;
    this.closed = false;
    this._buffer = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];

    socket.on('data', chunk => this._onData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('error', () => this._handleClose());
  }

  sendRaw(opcode, payloadBuf) {
    if (this.closed || this.socket.destroyed) return;
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payloadBuf]));
    } catch (_) {
      this._handleClose();
    }
  }

  emitEvent(event, data) {
    const json = JSON.stringify({ event, data });
    this.sendRaw(0x1, Buffer.from(json, 'utf8'));
  }

  ping() {
    this.sendRaw(0x9, Buffer.alloc(0));
  }

  close() {
    if (this.closed) return;
    this.sendRaw(0x8, Buffer.alloc(0));
    this.socket.end();
    this._handleClose();
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    super.emit('disconnect');
  }

  _onData(chunk) {
    this._buffer = Buffer.concat([this._buffer, chunk]);

    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(10 * 1024 * 1024)) {
          this.close();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this._buffer.length < offset + maskLen + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this._buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this._buffer.subarray(offset, offset + payloadLen));
      this._buffer = this._buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      // Control frames
      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        this.sendRaw(0xa, payload);
        continue;
      }
      if (opcode === 0xa) {
        // Pong
        continue;
      }

      // Data frames (support fragmentation)
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this._handleMessage(payload);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
        }
      } else if (opcode === 0x0 && this._fragOpcode !== null) {
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks);
          this._fragOpcode = null;
          this._fragChunks = [];
          this._handleMessage(full);
        }
      }
    }
  }

  _handleMessage(buf) {
    try {
      const parsed = JSON.parse(buf.toString('utf8'));
      if (parsed && typeof parsed.event === 'string') {
        super.emit(parsed.event, parsed.data);
      }
    } catch (_) {
      // Ignore malformed JSON frames
    }
  }
}

/**
 * Lightweight WebSocket Server attached to an existing Node http.Server.
 */
class WSServer extends EventEmitter {
  constructor(httpServer) {
    super();
    this.clients = new Map();
    this._nextId = 1;

    httpServer.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = crypto
        .createHash('sha1')
        .update(key + WS_GUID)
        .digest('base64');

      const headers = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n'
      ].join('\r\n');

      socket.write(headers);
      socket.setNoDelay(true);

      const id = `ws_${this._nextId++}`;
      const client = new WSClient(socket, id);
      this.clients.set(id, client);

      client.on('disconnect', () => {
        this.clients.delete(id);
      });

      this.emit('connection', client);
    });

    // Periodic keepalive ping every 25s
    this._pingInterval = setInterval(() => {
      for (const client of this.clients.values()) {
        client.ping();
      }
    }, 25000);
    if (this._pingInterval.unref) this._pingInterval.unref();
  }

  broadcast(event, data) {
    for (const client of this.clients.values()) {
      client.emitEvent(event, data);
    }
  }

  close() {
    clearInterval(this._pingInterval);
    for (const client of this.clients.values()) {
      client.close();
    }
  }
}

module.exports = { WSServer, WSClient };
