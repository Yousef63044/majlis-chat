/**
 * مجلس (Majlis) — a real-time chat server.
 *
 *   HTTP  : static front end + JSON API (history, rooms, health)
 *   WS    : /ws — the realtime channel (messages, presence, typing)
 *   SQLite: message history on disk
 *
 * Node's own http + node:sqlite + a hand-written RFC 6455 layer (lib/ws.js).
 * No npm dependencies, no build step.
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from './lib/db.js';
import { createWebSocketServer } from './lib/ws.js';
import { Hub, cleanText } from './lib/hub.js';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const PUBLIC_DIR = join(ROOT, 'public');

const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  dataFile: process.env.DATA_FILE || join(ROOT, 'data', 'majlis.db'),
  seed: process.env.SEED !== '0',
  logRequests: process.env.LOG_REQUESTS !== '0',
};

const log = (...args) => console.log(new Date().toISOString(), ...args);

const store = openDatabase(config.dataFile);
if (config.seed) store.seed({ demoMessages: process.env.DEMO_MESSAGES !== '0' });

const hub = new Hub({ store, log });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': [
    "default-src 'self'",
    "img-src 'self' data:",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "script-src 'self'",
    "connect-src 'self' ws: wss:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join('; '),
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(payload);
}

async function readJson(req, limit = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('payload too large'), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('invalid json'), { status: 400 });
  }
}

async function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? '/index.html' : pathname;
  const filePath = join(PUBLIC_DIR, normalize(relative).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, SECURITY_HEADERS).end('Forbidden');
    return;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('not a file');
    const body = await readFile(filePath);
    const ext = extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
      ...SECURITY_HEADERS,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    const notFound = await readFile(join(PUBLIC_DIR, '404.html')).catch(() => Buffer.from('404'));
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
    res.end(notFound);
  }
}

async function handleApi(req, res, url) {
  const { pathname } = url;

  if (req.method === 'GET' && pathname === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      time: new Date().toISOString(),
      rooms: store.listRooms().length,
      realtime: hub.stats(),
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/rooms') {
    const rooms = hub.roomsWithPresence();
    sendJson(res, 200, { rooms });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/rooms') {
    const body = await readJson(req);
    const name = cleanText(body.name, 60);
    const topic = cleanText(body.topic, 120);
    if (!name) {
      sendJson(res, 400, { error: 'room_name_required', message: 'اكتب اسماً للغرفة.' });
      return true;
    }
    if (store.listRooms().some((room) => room.name === name)) {
      sendJson(res, 409, { error: 'room_exists', message: 'توجد غرفة بهذا الاسم.' });
      return true;
    }
    const room = store.createRoom({ name, topic });
    hub.broadcastRooms();
    sendJson(res, 201, { room });
    return true;
  }

  const messagesMatch = pathname.match(/^\/api\/rooms\/([\w-]+)\/messages$/);
  if (messagesMatch) {
    const roomId = messagesMatch[1];
    const room = store.getRoom(roomId);
    if (!room) {
      sendJson(res, 404, { error: 'unknown_room', message: 'هذه الغرفة غير موجودة.' });
      return true;
    }
    if (req.method === 'GET') {
      const limit = Number(url.searchParams.get('limit') || 50);
      const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : null;
      const after = url.searchParams.has('after') ? Number(url.searchParams.get('after')) : null;
      const messages = store.listMessages({ roomId, before, after, limit });
      sendJson(res, 200, { room, messages, hasMore: messages.length === Math.min(limit, 100) });
      return true;
    }
    if (req.method === 'POST') {
      const body = await readJson(req);
      const guestName = cleanText(body.name, 40) || 'ضيف';
      const text = cleanText(body.body, 2000);
      if (!text) {
        sendJson(res, 400, { error: 'empty_message', message: 'الرسالة فارغة.' });
        return true;
      }
      const guest = store.upsertGuest({ id: body.guestId, name: guestName, color: body.color });
      const { message } = store.insertMessage({
        roomId,
        guestId: guest.id,
        body: text,
        clientId: typeof body.clientId === 'string' ? body.clientId.slice(0, 64) : null,
      });
      hub.fanoutMessage(message);
      sendJson(res, 201, { message });
      return true;
    }
  }

  sendJson(res, 404, { error: 'not_found', message: 'المسار غير موجود.' });
  return true;
}

const server = createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      await serveStatic(req, res, url.pathname);
    } else {
      sendJson(res, 405, { error: 'method_not_allowed' });
    }
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) log('request failed', req.method, url.pathname, err.stack || err.message);
    if (!res.headersSent) sendJson(res, status, { error: 'request_failed', message: err.message });
    else res.end();
  } finally {
    if (config.logRequests) {
      log(req.method, url.pathname, res.statusCode, `${Date.now() - started}ms`);
    }
  }
});

const wss = createWebSocketServer(server, { path: '/ws', maxPayload: 64 * 1024, heartbeatMs: 30_000 });
hub.attach(wss);

server.listen(config.port, config.host, () => {
  log(`مجلس ready on http://localhost:${config.port} (data: ${config.dataFile})`);
});

function shutdown(signal) {
  log(`${signal} received, closing`);
  wss.close();
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export { server, store, hub };
