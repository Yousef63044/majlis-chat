/**
 * End-to-end: boots the real server on a free port, then talks to it over
 * HTTP and over a real WebSocket handshake (Node's built-in client).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 3400 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

let child;

async function waitForHealth(timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) return await response.json();
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('server did not start');
}

function openSocket() {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(WS_URL);
    socket.events = [];
    socket.addEventListener('message', (event) => socket.events.push(JSON.parse(event.data)));
    socket.addEventListener('open', () => resolve(socket));
    socket.addEventListener('error', reject);
  });
}

/** Wait until `predicate` sees a matching event in the socket's history. */
function waitFor(socket, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const found = socket.events.find(predicate);
      if (found) return resolve(found);
      if (Date.now() - started > timeoutMs) {
        return reject(new Error(`timed out waiting; saw: ${socket.events.map((e) => e.type).join(',')}`));
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

const hello = (socket, id, name) => socket.send(JSON.stringify({ type: 'hello', guestId: id, name }));
const joinRoom = (socket, roomId) => socket.send(JSON.stringify({ type: 'join', roomId }));

test.before(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'majlis-'));
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, PORT: String(PORT), DATA_FILE: join(dir, 'test.db'), LOG_REQUESTS: '0', DEMO_MESSAGES: '0' },
    stdio: 'ignore',
  });
  await waitForHealth();
});

test.after(() => {
  child?.kill('SIGTERM');
});

test('serves the app shell and the seeded rooms over HTTP', async () => {
  const page = await fetch(`${BASE}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(await page.text(), /<html lang="ar" dir="rtl">/);

  const rooms = await (await fetch(`${BASE}/api/rooms`)).json();
  assert.equal(rooms.rooms.length, 4);
  assert.ok(rooms.rooms.some((room) => room.name === 'الدراسة في تركيا'));

  const missing = await fetch(`${BASE}/api/rooms/nope/messages`);
  assert.equal(missing.status, 404);
});

test('creates a room and rejects a duplicate name', async () => {
  const created = await fetch(`${BASE}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'مشروع التخرج', topic: 'خطة العمل' }),
  });
  assert.equal(created.status, 201);
  const { room } = await created.json();
  assert.equal(room.name, 'مشروع التخرج');

  const duplicate = await fetch(`${BASE}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'مشروع التخرج' }),
  });
  assert.equal(duplicate.status, 409);
});

test('a message reaches every client in the room with one shared id', async () => {
  const a = await openSocket();
  const b = await openSocket();
  try {
    hello(a, 'guest-a', 'يوسف');
    hello(b, 'guest-b', 'سلمى');
    await waitFor(a, (event) => event.type === 'hello');
    await waitFor(b, (event) => event.type === 'hello');

    joinRoom(a, 'general');
    joinRoom(b, 'general');
    await waitFor(a, (event) => event.type === 'history');
    await waitFor(b, (event) => event.type === 'history');

    a.send(JSON.stringify({ type: 'message', roomId: 'general', clientId: 'client-1', body: 'السلام عليكم' }));

    const onA = await waitFor(a, (event) => event.type === 'message' && event.message.clientId === 'client-1');
    const onB = await waitFor(b, (event) => event.type === 'message' && event.message.clientId === 'client-1');
    assert.equal(onA.message.id, onB.message.id);
    assert.equal(onB.message.body, 'السلام عليكم');
    assert.equal(onB.message.guest.name, 'يوسف');
  } finally {
    a.close();
    b.close();
  }
});

test('presence counts the people in the room and drops when they leave', async () => {
  const a = await openSocket();
  const b = await openSocket();
  try {
    hello(a, 'guest-a', 'يوسف');
    hello(b, 'guest-b', 'سلمى');
    await waitFor(a, (event) => event.type === 'hello');
    await waitFor(b, (event) => event.type === 'hello');

    joinRoom(a, 'code');
    joinRoom(b, 'code');
    const presence = await waitFor(b, (event) => event.type === 'presence' && event.count === 2);
    assert.deepEqual(presence.online.map((person) => person.name).sort(), ['سلمى', 'يوسف'].sort());

    b.close();
    const after = await waitFor(a, (event) => event.type === 'presence' && event.count === 1);
    assert.equal(after.online.length, 1);
  } finally {
    a.close();
  }
});

test('typing and bad payloads are handled', async () => {
  const a = await openSocket();
  const b = await openSocket();
  try {
    hello(a, 'guest-a', 'يوسف');
    hello(b, 'guest-b', 'سلمى');
    await waitFor(a, (event) => event.type === 'hello');
    await waitFor(b, (event) => event.type === 'hello');
    joinRoom(a, 'design');
    joinRoom(b, 'design');
    await waitFor(b, (event) => event.type === 'history');

    a.send(JSON.stringify({ type: 'typing', roomId: 'design', active: true }));
    const typing = await waitFor(b, (event) => event.type === 'typing');
    assert.equal(typing.name, 'يوسف');
    assert.equal(typing.active, true);

    a.send('not json');
    const error = await waitFor(a, (event) => event.type === 'error');
    assert.equal(error.code, 'bad_json');
  } finally {
    a.close();
    b.close();
  }
});

test('history survives over HTTP after the message was sent', async () => {
  const response = await fetch(`${BASE}/api/rooms/general/messages?limit=10`);
  const data = await response.json();
  assert.ok(data.messages.some((message) => message.body === 'السلام عليكم'));
  assert.equal(data.room.id, 'general');
});
