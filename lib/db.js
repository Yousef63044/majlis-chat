/**
 * SQLite persistence. One file, no ORM: the schema is small enough to read.
 * Uses node:sqlite (Node >= 22.5), so the project has zero npm dependencies.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS guests (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  color        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rooms (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  topic      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id    TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  guest_id   TEXT NOT NULL REFERENCES guests(id),
  client_id  TEXT,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (room_id, client_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_room_id ON messages (room_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages (created_at);
`;

const AVATAR_COLORS = ['#0f766e', '#b45309', '#7c3aed', '#be123c', '#1d4ed8', '#4d7c0f', '#a16207', '#0e7490'];

export function colorFor(seed) {
  let hash = 0;
  for (const char of String(seed)) hash = (hash * 31 + char.codePointAt(0)) % 100000;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

const SEED_ROOMS = [
  { id: 'general', name: 'الرئيسية', topic: 'كل ما يخص المجتمع: ترحيب، أسئلة، وأخبار' },
  { id: 'study', name: 'الدراسة في تركيا', topic: 'المنح، الجامعات، الأوراق، والسكن' },
  { id: 'code', name: 'البرمجة', topic: 'جافاسكربت، الويب، والمشاريع الصغيرة' },
  { id: 'design', name: 'التصميم', topic: 'واجهات عربية، طباعة، وألوان' },
];

export function openDatabase(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);
  return new Store(db);
}

export class Store {
  constructor(db) {
    this.db = db;
    this._stmts = new Map();
  }

  _stmt(sql) {
    let stmt = this._stmts.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this._stmts.set(sql, stmt);
    }
    return stmt;
  }

  seed({ rooms = SEED_ROOMS, demoMessages = true } = {}) {
    const now = Date.now();
    const insertRoom = this._stmt('INSERT OR IGNORE INTO rooms (id, name, topic, created_at) VALUES (?, ?, ?, ?)');
    for (const room of rooms) insertRoom.run(room.id, room.name, room.topic, now);

    if (!demoMessages) return;
    const count = this._stmt('SELECT COUNT(*) AS n FROM messages').get().n;
    if (count > 0) return;

    const people = {
      team: this.upsertGuest({ id: 'demo-team', name: 'فريق مجلس', color: '#0f766e' }),
      mariam: this.upsertGuest({ id: 'demo-mariam', name: 'مريم', color: '#7c3aed' }),
      abdullah: this.upsertGuest({ id: 'demo-abdullah', name: 'عبدالله', color: '#1d4ed8' }),
      salma: this.upsertGuest({ id: 'demo-salma', name: 'سلمى', color: '#b45309' }),
      yousef: this.upsertGuest({ id: 'demo-yousef', name: 'يوسف', color: '#0a7d74' }),
    };

    // Yesterday evening, so the history shows more than one day.
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const at = (hours, minutes) => {
      const date = new Date(yesterday);
      date.setHours(hours, minutes, 0, 0);
      return date.getTime();
    };
    const minutesAgo = (minutes) => now - minutes * 60 * 1000;

    const script = [
      ['general', 'team', 'أهلاً بك في مجلس 👋 غرفة واحدة لكل فكرة، والرسائل تظهر عند الجميع لحظياً.', at(20, 40)],
      ['general', 'team', 'لا حساب ولا بريد: اختر اسماً فقط، وسيبقى محفوظاً على جهازك.', at(20, 41)],
      ['general', 'mariam', 'أهلاً بالجميع 👋 هل يمكن تجربة التطبيق من نافذتين؟', minutesAgo(122)],
      ['general', 'yousef', 'نعم، افتح نافذة ثانية وسجّل باسم آخر، وسترى الحضور يتغيّر مباشرة.', minutesAgo(110)],
      ['study', 'mariam', 'بدأت أجهّز أوراق منحة Türkiye Bursları. هل من نصائح لكتابة رسالة الدافع؟', at(21, 12)],
      ['study', 'abdullah', 'اكتب عن مشروع واحد أنجزته بأرقام واضحة، واربطه بما تريد دراسته. هذا ما يميّز الطلب.', at(21, 18)],
      ['study', 'mariam', 'شكراً! سأكتب عن تطبيق دردشة بنيته، وكم شخصاً جرّبه فعلاً.', at(21, 21)],
      ['study', 'salma', 'وهذه الغرفة نفسها مثال جيد 😄 اكتب أنه يعمل على الهاتف والحاسب.', minutesAgo(52)],
      ['study', 'yousef', 'وأضف رابط المستودع في السيرة، عادةً يفتحونه ويلقون نظرة.', minutesAgo(44)],
      ['study', 'abdullah', 'التقديم ينتهي في فبراير، لا تتأخر بالأوراق المترجمة.', minutesAgo(38)],
      ['code', 'abdullah', 'شغّلت المشروع محلياً بلا أي npm install، أعجبني ذلك.', minutesAgo(300)],
      ['code', 'yousef', 'الخادم كامل بـ Node فقط: WebSocket مكتوب يدوياً + SQLite.', minutesAgo(290)],
      ['design', 'mariam', 'الخط العربي مريح للقراءة، خصوصاً في الفقاعات الطويلة.', minutesAgo(420)],
      ['design', 'team', 'الخط IBM Plex Sans Arabic، مع بدائل نظامية عند غياب الشبكة.', minutesAgo(410)],
    ];

    for (const [roomId, who, body, createdAt] of script) {
      this.insertMessage({ roomId, guestId: people[who].id, body, createdAt });
    }
  }

  listRooms() {
    return this._stmt(`
      SELECT r.id, r.name, r.topic, r.created_at AS createdAt,
             (SELECT COUNT(*) FROM messages m WHERE m.room_id = r.id) AS messageCount,
             (SELECT MAX(m.id) FROM messages m WHERE m.room_id = r.id) AS lastMessageId,
             (SELECT m.created_at FROM messages m WHERE m.room_id = r.id ORDER BY m.id DESC LIMIT 1) AS lastMessageAt
      FROM rooms r
      ORDER BY r.created_at ASC
    `).all().map((row) => ({ ...row }));
  }

  getRoom(id) {
    const row = this._stmt('SELECT id, name, topic, created_at AS createdAt FROM rooms WHERE id = ?').get(id);
    return row ? { ...row } : null;
  }

  createRoom({ name, topic = '' }) {
    const id = `r-${randomUUID().slice(0, 8)}`;
    this._stmt('INSERT INTO rooms (id, name, topic, created_at) VALUES (?, ?, ?, ?)').run(id, name, topic, Date.now());
    return this.getRoom(id);
  }

  upsertGuest({ id, name, color }) {
    const guestId = id || randomUUID();
    const now = Date.now();
    const existing = this._stmt('SELECT id, name, color FROM guests WHERE id = ?').get(guestId);
    const finalColor = color || existing?.color || colorFor(guestId);
    if (existing) {
      this._stmt('UPDATE guests SET name = ?, color = ?, last_seen_at = ? WHERE id = ?').run(name, finalColor, now, guestId);
    } else {
      this._stmt('INSERT INTO guests (id, name, color, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run(
        guestId, name, finalColor, now, now,
      );
    }
    return { id: guestId, name, color: finalColor };
  }

  getGuest(id) {
    const row = this._stmt('SELECT id, name, color FROM guests WHERE id = ?').get(id);
    return row ? { ...row } : null;
  }

  /** Insert a message. Returns { message, duplicate } so retries stay idempotent. */
  insertMessage({ roomId, guestId, body, clientId = null, createdAt = Date.now() }) {
    if (clientId) {
      const existing = this._stmt('SELECT * FROM messages WHERE room_id = ? AND client_id = ?').get(roomId, clientId);
      if (existing) return { message: this._rowToMessage(existing), duplicate: true };
    }
    const result = this._stmt(
      'INSERT INTO messages (room_id, guest_id, client_id, body, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(roomId, guestId, clientId, body, createdAt);
    const row = this._stmt('SELECT * FROM messages WHERE id = ?').get(result.lastInsertRowid);
    return { message: this._rowToMessage(row), duplicate: false };
  }

  /**
   * Newest-first page of history. `before` pages backwards, `after` resyncs
   * everything missed while a client was offline.
   */
  listMessages({ roomId, before = null, after = null, limit = 50 }) {
    const capped = Math.min(Math.max(Number(limit) || 50, 1), 100);
    let rows;
    if (after !== null) {
      rows = this._stmt(`
        SELECT * FROM (SELECT * FROM messages WHERE room_id = ? AND id > ? ORDER BY id ASC LIMIT ?) ORDER BY id ASC
      `).all(roomId, after, capped);
    } else if (before !== null) {
      rows = this._stmt(`
        SELECT * FROM (SELECT * FROM messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC
      `).all(roomId, before, capped);
    } else {
      rows = this._stmt(`
        SELECT * FROM (SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC
      `).all(roomId, capped);
    }
    return rows.map((row) => this._rowToMessage(row));
  }

  _rowToMessage(row) {
    return {
      id: row.id,
      roomId: row.room_id,
      guestId: row.guest_id,
      clientId: row.client_id,
      body: row.body,
      createdAt: row.created_at,
      guest: this.getGuest(row.guest_id) || { id: row.guest_id, name: 'ضيف', color: '#6b7280' },
    };
  }

  close() {
    this.db.close();
  }
}
