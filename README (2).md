# مجلس · Majlis

**An Arabic-first, real-time chat application.** Real rooms, messages that appear instantly for everyone in the room, live presence, typing indicators, and message history in a database — front end, API, realtime channel and database, all in one small repository with **zero runtime dependencies**.

Built as a portfolio project by a web development student, for anyone who wants to read the whole stack in an afternoon.

![Majlis on a phone](docs/screenshots/mobile-chat.png)

---

## What is in here

| Layer | What it is |
| --- | --- |
| **Front end** | Vanilla ES modules + CSS. No framework, no build step. Arabic RTL, mobile-first, light and dark. |
| **API** | Node's `http` module: a small JSON API for rooms, history and health. |
| **Realtime channel** | A WebSocket server written from scratch against RFC 6455 (`lib/ws.js`): handshake, frame codec, fragmentation, ping/pong, close handshake. |
| **Database** | SQLite through `node:sqlite`, one file on disk, with a schema small enough to read in a minute. |

No npm packages are installed at runtime, and there is no bundler, no transpiler and no container requirement. `node server.js` is the whole deployment.

## Run it locally

Requires **Node 22.5 or newer** (for `node:sqlite`; Node 24 is a good choice).

```bash
git clone <this-repository> majlis
cd majlis
npm start
# → http://localhost:3000
```

That is it — there is no `npm install` step, because there are no dependencies. The first run creates `data/majlis.db` and fills it with a small Arabic demo conversation so the app is not empty.

```bash
npm run dev     # restart on file changes
npm test        # 10 tests: unit + end-to-end over a real WebSocket
npm run reset   # delete the database and start fresh
```

Two people on the same machine can try it immediately: open two browser windows, pick a different name in each, and join the same room.

Environment variables (all optional):

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_FILE` | `./data/majlis.db` | SQLite file path |
| `DEMO_MESSAGES` | `1` | `0` starts with empty rooms |
| `SEED` | `1` | `0` skips room seeding entirely |
| `LOG_REQUESTS` | `1` | `0` silences the request log |

## Features

- **Rooms** — four seeded rooms, plus creating your own (name + topic), shared live with everyone connected.
- **Live messages** — a message appears for every client in the room immediately, with an optimistic bubble on the sender's side that is replaced by the server's version.
- **Presence** — who is in the room right now, as avatars and an Arabic-correct count («متصل واحد», «متصلان», «٣ متصلون»), plus per-room online counts in the sidebar.
- **Typing indicators** — throttled on the client, rate-limited on the server, expiring on their own.
- **History** — the last 50 messages per room from SQLite, with "load older" pagination and day separators («اليوم», «أمس», then the date).
- **Identity without accounts** — a name, a colour and an id kept in `localStorage`. No email, no password, no signup.
- **Reconnect** — exponential backoff, and the gap is filled from the API when the socket comes back.
- **Unread badges** — messages that arrive in other rooms while you read this one.
- **Mobile-first RTL** — the room list is a drawer under 900px; the desktop layout is two panes with the list on the right.
- **Dark mode** — follows the operating system, no toggle to maintain.
- **Accessibility** — a `role="log"` live region for new messages, labelled controls, visible focus rings, `prefers-reduced-motion` support.

![Desktop, light](docs/screenshots/desktop-chat.png)
![Phone, dark](docs/screenshots/mobile-dark.png)

## Architecture

```
Browser (public/)
  app.js ── fetch() ─────────────► HTTP API ─┐
     │                                       ├── lib/hub.js ── lib/db.js ── data/majlis.db
     └── WebSocket ──► lib/ws.js ────────────┘        │
        (frames)       (RFC 6455)            presence, fan-out, rate limits
```

One Node process holds four things:

1. **`server.js`** — routing: static files, `/api/*`, and the `/ws` upgrade. Security headers and a CSP are set on every response.
2. **`lib/ws.js`** — the protocol layer. It knows nothing about chat: it turns bytes into text messages and back.
3. **`lib/hub.js`** — the chat semantics: who is in which room, who is typing, who may send how often, and who receives which message.
4. **`lib/db.js`** — persistence and validation of the text that reaches it.

The split matters because each file can be tested alone: the frame codec without a socket, the store without a server, the hub with fake connections.

## Data model

```sql
CREATE TABLE guests (
  id           TEXT PRIMARY KEY,          -- generated on the client, kept in localStorage
  name         TEXT NOT NULL,
  color        TEXT NOT NULL,             -- avatar colour, assigned once
  created_at   INTEGER NOT NULL,          -- epoch milliseconds
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE rooms (
  id         TEXT PRIMARY KEY,            -- 'general', or 'r-<8 hex>' for created rooms
  name       TEXT NOT NULL,
  topic      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id    TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  guest_id   TEXT NOT NULL REFERENCES guests(id),
  client_id  TEXT,                        -- sender-generated, for idempotent retries
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (room_id, client_id)
);

CREATE INDEX idx_messages_room_id    ON messages (room_id, id);
CREATE INDEX idx_messages_created_at ON messages (created_at);
```

Notes on the choices:

- **`messages.id` is the ordering.** It is an `AUTOINCREMENT` integer, so it is monotonic and gap-free enough to use as a cursor: `WHERE id < ?` pages backwards, `WHERE id > ?` resynchronises forwards. No timestamps in the cursor, so clock skew between clients cannot reorder history.
- **`UNIQUE (room_id, client_id)`** makes sending idempotent. Every message carries a `client_id` made on the sender's device; if the socket drops after the server wrote the row but before the client saw the echo, a retry (over WebSocket or over the REST fallback) returns the existing row instead of duplicating it.
- **`client_id` is nullable** so server-side or scripted inserts do not need one.
- **Presence is not a table.** It describes who is connected *now*, so it lives in memory in the hub and disappears with the process. Message history is the durable part; presence is deliberately not.
- **`journal_mode = WAL`** so reads do not block the writer, and `foreign_keys = ON` so a deleted room cannot leave orphan messages.

Pagination, both directions, in one method (`Store.listMessages`): the newest page, `before` a cursor, or `after` a cursor — the last one is what a reconnecting client uses to fill a gap.

## The realtime approach

### 1. The channel

`GET /ws` with `Upgrade: websocket` is handled by `lib/ws.js`:

- the handshake is verified (`Sec-WebSocket-Key` → `SHA-1` + GUID → `Sec-WebSocket-Accept`);
- client frames must be masked and are unmasked in place;
- payload lengths of 7 bits, 16 bits and 64 bits are supported, as are continuation frames;
- text frames become `message` events on the connection object; binary frames are ignored;
- control frames are handled by the layer: `ping` → `pong`, `close` → close handshake and a `close` event;
- the server pings every 30 seconds and terminates a connection that stops answering, so a phone that goes into a tunnel does not stay "online" forever;
- frames over 64 KB close the connection with code `1009`, and a socket with more than 4 MB of unwritten data is dropped instead of buffered without bound.

### 2. The protocol

JSON objects, one per frame, each with a `type`. Client to server:

| Type | Payload | Effect |
| --- | --- | --- |
| `hello` | `guestId, name, color` | Upserts the guest, replies with `hello` + the room list |
| `join` | `roomId` | Moves the connection into a room, replies with `history` |
| `message` | `roomId, clientId, body` | Validates, stores, fans out `message` to everyone |
| `typing` | `roomId, active` | Relays to the other people in the room (throttled) |
| `ping` | — | Application-level keepalive, replies `pong` |

Server to client:

| Type | Payload | Meaning |
| --- | --- | --- |
| `ready` | `rooms, limits, serverTime` | Sent on connect, before the client says anything |
| `hello` | `guest, rooms` | Your identity as the server stored it |
| `history` | `roomId, messages, hasMore` | The newest page when you join |
| `message` | `message` | A new message, with its database id |
| `presence` | `roomId, online[], count` | The people in the room you are in |
| `presence_summary` | `roomId, count` | Counts for the rooms you are not in |
| `typing` | `roomId, guestId, name, active` | Someone is typing |
| `rooms` | `rooms` | A room was created |
| `error` | `code, message` | Arabic message for the UI |

### 3. Sending, ordering, and the optimistic bubble

The client draws the bubble immediately with `pending: true` and a `clientId`, then sends it. The server's echo carries the same `clientId` and the real `id`; the client swaps the pending node for the confirmed one in place. If the socket is closed at that moment, the same message goes over `POST /api/rooms/:id/messages`, and if that fails too the bubble turns into "لم تُرسل · إعادة المحاولة".

Because every client receives messages in the order the server wrote them (`id` order, and one writer per process), the room's history is the same for everyone; a client that reconnects asks for `after=<lastId>` and appends whatever it missed.

### 4. Presence

The hub keeps `Map<roomId, Set<connection>>` and each connection's guest. A `presence` frame is emitted when someone joins, leaves or disconnects — including when a socket dies and the heartbeat notices. Presence is per room and per process, which is exactly the scope of one Node process.

### 5. Abuse limits

- message bodies: control characters stripped, whitespace collapsed, 2000 characters maximum;
- 12 messages per 10 seconds per connection, then an `error` frame instead of a write;
- typing frames: at most one every 1.5 seconds per connection;
- request bodies: 16 KB;
- WebSocket frames: 64 KB;
- room names: 1–60 characters, unique.

### 6. What this design does not do

One process means one presence map and one fan-out loop. Running two instances would need the messages and presence events published through something shared — Redis pub/sub, NATS, or Postgres `LISTEN/NOTIFY` — with the same JSON envelopes, since the protocol is already message-shaped. That is the documented next step, not a hidden assumption.

## HTTP API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Liveness, room count, connection count |
| `GET` | `/api/rooms` | Rooms with message counts and online counts |
| `POST` | `/api/rooms` | Create a room — `{ name, topic }` |
| `GET` | `/api/rooms/:id/messages` | History: `?limit=`, `?before=`, `?after=` |
| `POST` | `/api/rooms/:id/messages` | Send without a socket — `{ guestId, name, clientId, body }` |

Everything is JSON, `Cache-Control: no-store`, and the API is the same code path the socket uses — a message sent over HTTP is fanned out to WebSocket clients too.

## Design notes

- **RTL is the default, not a translation.** `dir="rtl"` on the document; the layout uses logical properties (`inset-inline`, `margin-inline`, `border-start-*`) so "start" means right without a single `left:` override.
- **Arabic typography** — IBM Plex Sans Arabic with a system fallback chain, `line-height: 1.75` because Arabic needs more air than Latin, and `Intl` for everything numeric: Arabic-Indic digits, `١٢:٣٤ ص` times, and the plural rules for presence counts.
- **Mobile-first** — the base stylesheet is a phone layout with `100dvh`, safe-area insets and a drawer; the `min-width: 900px` block adds the second pane.
- **One accent colour** (teal), a warm paper background, and no shadows except where something floats. Own bubbles are the accent, other bubbles are white with a hairline border, so a long conversation still reads as a page.
- **Motion is small**: 220ms bubble entrance, pulsing connection dot, three typing dots. Everything respects `prefers-reduced-motion`.

## Tests

`npm test` runs on `node:test`, with no test framework installed:

- **unit** — frame headers for short/medium/long payloads, text cleaning, colour assignment, idempotent inserts, both pagination directions;
- **end to end** — a real server on a random port and a real WebSocket handshake from Node's built-in client: the app shell and room list over HTTP, room creation and duplicate rejection, one message reaching two clients with the same id, presence rising to two and falling to one when a client disconnects, typing relayed, bad JSON answered with an `error`, and history still there over HTTP afterwards.

## Deploying it

The app is **local-first on purpose**: nothing here needs a paid service, and no account was created in anyone's name to build it.

**Docker**

```bash
docker build -t majlis .
docker run -p 3000:3000 -v majlis-data:/app/data majlis
```

**A free host (you will need your own account — there is no way around that for a public URL)**

- **Render / Railway / Fly.io** — create a service from the repository, build with `npm install --omit=dev` (a no-op), start with `npm start`, and **attach a persistent volume mounted at `/app/data`**. Without the volume the SQLite file is wiped on every deploy, which is the single most common way this app "loses" its history.
- **A small VPS** — clone, `npm start` under `systemd` or `pm2`, put Caddy or nginx in front for TLS. WebSocket needs nothing special beyond `proxy_set_header Upgrade $http_upgrade;`.
- **Behind a proxy**, set `TRUST_PROXY`-style headers yourself if you add rate limiting by IP; the app itself does not need it.

Health check for a platform: `GET /api/health`.

**Why no live link in this README:** a permanent URL means an account with a host, and that account has to be the student's own. The repository is complete and deployable in one command; the deploy step is the only part that needs a person's name on it.

## Project layout

```
.
├── server.js              HTTP routing, static files, /ws upgrade, shutdown
├── lib/
│   ├── ws.js              RFC 6455 server: handshake, frames, heartbeat
│   ├── hub.js             rooms, presence, typing, fan-out, rate limits
│   └── db.js              SQLite schema, queries, demo seed
├── public/
│   ├── index.html         app shell (RTL)
│   ├── styles.css         design system, mobile-first, dark mode
│   ├── app.js             client state, socket, rendering
│   ├── 404.html
│   └── favicon.svg
├── test/
│   ├── unit.test.js
│   └── server.test.js
├── scripts/reset-db.js
├── Dockerfile
└── README.md
```

## Known limitations

- One Node process, one SQLite file: fine for a portfolio, a classroom or a small community; not for horizontal scale without the pub/sub step described above.
- Guest identity is trust-based. Anyone can pick any name; there is no authentication, and the project does not pretend otherwise.
- No message editing, deletion, reactions, uploads or private rooms yet. The schema and the protocol have room for all of them (`messages` rows are immutable, events are typed).
- The client keeps the last page of each room in memory only, and re-fetches on reload.

## License

MIT — see [LICENSE](LICENSE).

---

## بالعربية

**مجلس** تطبيق دردشة عربي في الزمن الحقيقي: غرف، رسائل تظهر فوراً لكل من في الغرفة، حضور مباشر («من متصل الآن»)، مؤشر كتابة، وسجل رسائل محفوظ في قاعدة بيانات SQLite.

- الواجهة عربية بالكامل من اليمين إلى اليسار، مصممة للهاتف أولاً، مع وضع ليلي يتبع النظام.
- الخادم مكتوب بـ Node.js وحده: طبقة WebSocket مكتوبة يدوياً، وطبقة API، وقاعدة بيانات بلا أي مكتبة خارجية.
- لا حسابات ولا بريد ولا كلمة مرور: اسم فقط يُحفظ على جهازك.
- للتشغيل: `npm start` ثم افتح `http://localhost:3000`. لا حاجة إلى `npm install`.
- الاختبارات: `npm test` (١٠ اختبارات، منها اختبار كامل عبر WebSocket حقيقي).
- النشر: ملف `Dockerfile` جاهز، وخطوات النشر على أي استضافة موضّحة أعلاه. الرابط العام يحتاج حساب استضافة باسم صاحب المشروع، ولهذا لم يُرفع التطبيق هنا.
