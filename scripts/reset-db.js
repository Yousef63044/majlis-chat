/** Delete the local database and start fresh on the next `npm start`. */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

const file = process.env.DATA_FILE || join(process.cwd(), 'data', 'majlis.db');
for (const suffix of ['', '-wal', '-shm']) {
  await rm(`${file}${suffix}`, { force: true });
}
console.log('removed', file);
