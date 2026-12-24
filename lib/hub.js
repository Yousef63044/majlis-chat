/**
 * The realtime layer: rooms, presence, typing indicators and fan-out.
 *
 * Presence lives in memory on purpose. It describes who is connected *now*,
 * so it is per-process state, not something to persist. Message history is
 * the durable part and lives in SQLite.
 */
const LIMITS = {
  messageLength: 2000,
  messagesPerWindow: 12,
  windowMs: 10_000,
  typingIntervalMs: 1500,
};

/** Trim, drop control characters, collapse runaway blank lines. */
export function cleanText(input, max) {
  const text = String(input ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
  return text.slice(0, max);
}

export class Hub {
  constructor({ store, log = () => {} }) {
    this.store = store;
    this.log = log;
    /** @type {Map<string, Set<import('./ws.js').WebSocketConnection>>} roomId -> connections viewing it */
    this.rooms = new Map();
    /** @type {Map<import('./ws.js').WebSocketConnection, {guest: object, roomId: string|null, windowStart: number, windowCount: number, lastTypingAt: number}>} */
    this.clients = new Map();
    this.startedAt = Date.now();
  }

  attach(wss) {
    wss.on('connection', (conn) => this.onConnection(conn));
  }

  onConnection(conn) {
    this.clients.set(conn, { guest: null, roomId: null, windowStart: 0, windowCount: 0, lastTypingAt: 0 });
    conn.on('message', (raw) => this.onMessage(conn, raw));
    conn.on('close', () => this.onClose(conn));
    conn.on('error', (err) => this.log('ws error', err.message));
    conn.send({
      type: 'ready',
      serverTime: Date.now(),
      limits: { messageLength: LIMITS.messageLength },
      rooms: this.roomsWithPresence(),
    });
  }

  roomsWithPresence() {
    return this.store.listRooms().map((room) => ({ ...room, online: this.presence(room.id).length }));
  }

  presence(roomId) {
    const set = this.rooms.get(roomId);
    if (!set) return [];
    const seen = new Map();
    for (const conn of set) {
      const state = this.clients.get(conn);
      if (state?.guest) seen.set(state.guest.id, state.guest);
    }
    return [...seen.values()];
  }

  onClose(conn) {
    const state = this.clients.get(conn);
    this.clients.delete(conn);
    if (!state?.roomId) return;
    const set = this.rooms.get(state.roomId);
    if (!set) return;
    set.delete(conn);
    if (set.size === 0) this.rooms.delete(state.roomId);
    this.broadcastPresence(state.roomId);
  }

  join(conn, roomId) {
    const state = this.clients.get(conn);
    if (!state) return;
    if (state.roomId && state.roomId !== roomId) {
      this.rooms.get(state.roomId)?.delete(conn);
      this.broadcastPresence(state.roomId);
    }
    state.roomId = roomId;
    if (!this.rooms.has(roomId)) this.rooms.set(roomId, new Set());
    this.rooms.get(roomId).add(conn);
    this.broadcastPresence(roomId);
  }

  broadcastPresence(roomId) {
    const online = this.presence(roomId);
    const payload = { type: 'presence', roomId, online, count: online.length };
    for (const conn of this.rooms.get(roomId) ?? []) conn.send(payload);
    // Sidebar counters for everyone else.
    const summary = { type: 'presence_summary', roomId, count: online.length };
    for (const conn of this.clients.keys()) {
      if (!this.rooms.get(roomId)?.has(conn)) conn.send(summary);
    }
  }

  onMessage(conn, raw) {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      conn.send({ type: 'error', code: 'bad_json', message: 'صيغة الرسالة غير صحيحة.' });
      return;
    }
    if (!payload || typeof payload !== 'object' || typeof payload.type !== 'string') {
      conn.send({ type: 'error', code: 'bad_payload', message: 'طلب غير مفهوم.' });
      return;
    }
    const state = this.clients.get(conn);
    if (!state) return;

    switch (payload.type) {
      case 'hello': {
        const name = cleanText(payload.name, 40) || 'ضيف';
        const guest = this.store.upsertGuest({ id: payload.guestId, name, color: payload.color });
        state.guest = guest;
        conn.send({
          type: 'hello',
          guest,
          rooms: this.roomsWithPresence(),
          serverTime: Date.now(),
        });
        if (state.roomId) this.broadcastPresence(state.roomId);
        return;
      }
      case 'join': {
        if (!state.guest) {
          conn.send({ type: 'error', code: 'no_guest', message: 'أرسل اسمك أولاً.' });
          return;
        }
        const room = this.store.getRoom(String(payload.roomId || ''));
        if (!room) {
          conn.send({ type: 'error', code: 'unknown_room', message: 'هذه الغرفة غير موجودة.' });
          return;
        }
        this.join(conn, room.id);
        const messages = this.store.listMessages({ roomId: room.id, limit: 50 });
        conn.send({ type: 'history', roomId: room.id, messages, hasMore: messages.length === 50 });
        return;
      }
      case 'message': {
        if (!state.guest || !state.roomId) {
          conn.send({ type: 'error', code: 'not_joined', message: 'اختر غرفة أولاً.' });
          return;
        }
        if (!this.allowMessage(conn, state)) {
          conn.send({ type: 'error', code: 'rate_limited', message: 'تمهّل قليلاً قبل إرسال رسائل أخرى.' });
          return;
        }
        const body = cleanText(payload.body, LIMITS.messageLength);
        if (!body) return;
        const { message } = this.store.insertMessage({
          roomId: state.roomId,
          guestId: state.guest.id,
          body,
          clientId: typeof payload.clientId === 'string' ? payload.clientId.slice(0, 64) : null,
        });
        this.fanoutMessage(message);
        return;
      }
      case 'typing': {
        if (!state.guest || !state.roomId) return;
        const now = Date.now();
        if (now - state.lastTypingAt < LIMITS.typingIntervalMs) return;
        state.lastTypingAt = now;
        const payloadOut = {
          type: 'typing',
          roomId: state.roomId,
          guestId: state.guest.id,
          name: state.guest.name,
          active: Boolean(payload.active),
        };
        for (const peer of this.rooms.get(state.roomId) ?? []) {
          if (peer !== conn) peer.send(payloadOut);
        }
        return;
      }
      case 'ping':
        conn.send({ type: 'pong', serverTime: Date.now() });
        return;
      default:
        conn.send({ type: 'error', code: 'unknown_type', message: 'نوع الحدث غير معروف.' });
    }
  }

  allowMessage(conn, state) {
    const now = Date.now();
    if (now - state.windowStart > LIMITS.windowMs) {
      state.windowStart = now;
      state.windowCount = 0;
    }
    state.windowCount += 1;
    if (state.windowCount > LIMITS.messagesPerWindow) {
      this.log('rate limit hit', conn.id);
      return false;
    }
    return true;
  }

  /** Every client gets the message; clients decide whether to render or badge it. */
  fanoutMessage(message) {
    const payload = { type: 'message', message };
    for (const conn of this.clients.keys()) conn.send(payload);
  }

  broadcastRooms() {
    const rooms = this.roomsWithPresence();
    for (const conn of this.clients.keys()) conn.send({ type: 'rooms', rooms });
  }

  stats() {
    return {
      connections: this.clients.size,
      rooms: this.rooms.size,
      uptimeMs: Date.now() - this.startedAt,
    };
  }
}

export { LIMITS };
