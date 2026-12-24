/**
 * A small RFC 6455 WebSocket server: handshake, frame codec, fragmentation,
 * ping/pong heartbeat and close handshake. No dependencies.
 *
 * Only what a chat server needs is implemented: text frames in, text frames
 * out, plus the control frames the protocol requires.
 */
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OP = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

const CLOSE_CODES = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED_DATA: 1003,
  NO_STATUS: 1005,
  ABNORMAL: 1006,
  INVALID_PAYLOAD: 1007,
  POLICY_VIOLATION: 1008,
  TOO_LARGE: 1009,
  INTERNAL_ERROR: 1011,
};

/** Build an unmasked server-to-client frame. */
export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([header, payload]);
}

export class WebSocketConnection extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket
   * @param {{maxPayload?: number, heartbeatMs?: number}} options
   */
  constructor(socket, options = {}) {
    super();
    this.socket = socket;
    this.maxPayload = options.maxPayload ?? 64 * 1024;
    this.heartbeatMs = options.heartbeatMs ?? 30000;
    this.id = randomBytes(8).toString('hex');
    this.isAlive = true;
    this.closed = false;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = null;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._onSocketClose());
    socket.on('error', (err) => {
      this.emit('error', err);
      this.terminate();
    });

    if (this.heartbeatMs > 0) {
      this._heartbeat = setInterval(() => {
        if (!this.isAlive) {
          // The peer stopped answering pings: assume a dead connection.
          this.terminate();
          return;
        }
        this.isAlive = false;
        this.ping();
      }, this.heartbeatMs);
      this._heartbeat.unref?.();
    }
  }

  _onData(chunk) {
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;
    try {
      this._parse();
    } catch (err) {
      this.emit('error', err);
      this.close(CLOSE_CODES.PROTOCOL_ERROR, 'protocol error');
    }
  }

  _parse() {
    while (!this.closed) {
      const buf = this._buffer;
      if (buf.length < 2) return;

      const fin = (buf[0] & 0x80) !== 0;
      const rsv = buf[0] & 0x70;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let length = buf[1] & 0x7f;
      let offset = 2;

      if (rsv !== 0) throw new Error('reserved bits set');
      if (!masked) throw new Error('client frame must be masked');

      if (length === 126) {
        if (buf.length < 4) return;
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayload)) {
          this.close(CLOSE_CODES.TOO_LARGE, 'frame too large');
          return;
        }
        length = Number(big);
        offset = 10;
      }
      if (length > this.maxPayload) {
        this.close(CLOSE_CODES.TOO_LARGE, 'frame too large');
        return;
      }
      if (buf.length < offset + 4 + length) return; // wait for the rest

      const mask = buf.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i += 1) {
        payload[i] = buf[offset + i] ^ mask[i & 3];
      }
      this._buffer = buf.subarray(offset + length);

      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    switch (opcode) {
      case OP.PING:
        this._send(OP.PONG, payload);
        return;
      case OP.PONG:
        this.isAlive = true;
        this.emit('pong');
        return;
      case OP.CLOSE: {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : CLOSE_CODES.NO_STATUS;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this._send(OP.CLOSE, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0));
        this._finish(code, reason);
        return;
      }
      case OP.CONTINUATION:
      case OP.TEXT:
      case OP.BINARY: {
        if (opcode === OP.CONTINUATION && this._fragmentOpcode === null) {
          throw new Error('unexpected continuation frame');
        }
        if (opcode !== OP.CONTINUATION) {
          if (this._fragmentOpcode !== null) throw new Error('interleaved fragments');
          this._fragmentOpcode = opcode;
        }
        this._fragments.push(payload);
        const total = this._fragments.reduce((n, p) => n + p.length, 0);
        if (total > this.maxPayload) {
          this.close(CLOSE_CODES.TOO_LARGE, 'message too large');
          return;
        }
        if (!fin) return;

        const message = Buffer.concat(this._fragments);
        const messageOpcode = this._fragmentOpcode;
        this._fragments = [];
        this._fragmentOpcode = null;

        if (messageOpcode === OP.TEXT) {
          this.emit('message', message.toString('utf8'));
        } else {
          this.emit('binary', message);
        }
        return;
      }
      default:
        throw new Error(`unknown opcode ${opcode}`);
    }
  }

  _send(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    const frame = encodeFrame(opcode, payload);
    // Respect backpressure: if the kernel buffer is already deep, drop the
    // client rather than buffering without bound.
    if (this.socket.writableLength > 4 * 1024 * 1024) {
      this.terminate();
      return false;
    }
    return this.socket.write(frame);
  }

  /** Send a text message. Objects are JSON-encoded. */
  send(data) {
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    return this._send(OP.TEXT, Buffer.from(text, 'utf8'));
  }

  ping() {
    this._send(OP.PING, Buffer.alloc(0));
  }

  close(code = CLOSE_CODES.NORMAL, reason = '') {
    if (this.closed) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2, 'utf8');
    this._send(OP.CLOSE, payload);
    this._finish(code, reason);
  }

  terminate() {
    this._finish(CLOSE_CODES.ABNORMAL, 'terminated');
  }

  _finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this._heartbeat);
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1000).unref?.();
    this.emit('close', code, reason);
  }

  _onSocketClose() {
    this._finish(CLOSE_CODES.ABNORMAL, 'socket closed');
  }
}

/**
 * Upgrade HTTP requests on `path` into WebSocket connections.
 * Emits 'connection' with (connection, request).
 */
export function createWebSocketServer(httpServer, options = {}) {
  const path = options.path ?? '/ws';
  const emitter = new EventEmitter();
  emitter.connections = new Set();

  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== path) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (upgrade !== 'websocket' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const conn = new WebSocketConnection(socket, {
      maxPayload: options.maxPayload,
      heartbeatMs: options.heartbeatMs,
    });
    if (head && head.length) conn._onData(head);
    emitter.connections.add(conn);
    conn.on('close', () => emitter.connections.delete(conn));
    emitter.emit('connection', conn, req);
  });

  emitter.close = () => {
    for (const conn of emitter.connections) conn.close(CLOSE_CODES.GOING_AWAY, 'server shutting down');
  };

  return emitter;
}
