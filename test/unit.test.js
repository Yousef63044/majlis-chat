import test from 'node:test';
import assert from 'node:assert/strict';

import { encodeFrame } from '../lib/ws.js';
import { cleanText } from '../lib/hub.js';
import { colorFor, openDatabase } from '../lib/db.js';

test('encodeFrame writes short, medium and long payload headers', () => {
  const small = encodeFrame(0x1, Buffer.from('hi'));
  assert.equal(small[0], 0x81);
  assert.equal(small[1], 2);

  const medium = encodeFrame(0x1, Buffer.alloc(300));
  assert.equal(medium[1], 126);
  assert.equal(medium.readUInt16BE(2), 300);

  const large = encodeFrame(0x1, Buffer.alloc(70_000));
  assert.equal(large[1], 127);
  assert.equal(Number(large.readBigUInt64BE(2)), 70_000);
});

test('cleanText trims, strips control characters and caps length', () => {
  assert.equal(cleanText('  أهلاً  ', 100), 'أهلاً');
  assert.equal(cleanText('a\u0000b', 100), 'ab');
  assert.equal(cleanText('x'.repeat(20), 5), 'xxxxx');
  assert.equal(cleanText(null, 10), '');
});

test('colorFor is stable per seed', () => {
  assert.equal(colorFor('guest-1'), colorFor('guest-1'));
  assert.match(colorFor('guest-1'), /^#[0-9a-f]{6}$/i);
});

test('messages are idempotent per (room, clientId) and pages work both ways', () => {
  const store = openDatabase(':memory:');
  store.seed({ demoMessages: false });
  const guest = store.upsertGuest({ name: 'يوسف' });

  const first = store.insertMessage({ roomId: 'general', guestId: guest.id, body: 'مرحبا', clientId: 'c-1' });
  const again = store.insertMessage({ roomId: 'general', guestId: guest.id, body: 'مرحبا', clientId: 'c-1' });
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  assert.equal(again.message.id, first.message.id);

  for (let i = 0; i < 5; i += 1) {
    store.insertMessage({ roomId: 'general', guestId: guest.id, body: `رسالة ${i}` });
  }

  const latest = store.listMessages({ roomId: 'general', limit: 3 });
  assert.equal(latest.length, 3);
  assert.equal(latest.at(-1).body, 'رسالة 4');

  const older = store.listMessages({ roomId: 'general', before: latest[0].id, limit: 10 });
  assert.ok(older.length >= 3);
  assert.ok(older.at(-1).id < latest[0].id);

  const after = store.listMessages({ roomId: 'general', after: older.at(-1).id, limit: 100 });
  assert.equal(after.at(-1).body, 'رسالة 4');
  store.close();
});
