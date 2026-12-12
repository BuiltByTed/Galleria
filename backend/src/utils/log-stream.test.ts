import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { logTail } from './log-stream.js';
import { formatMessage } from '../../../shared/log-message.js';

test('log tails preserve partial text across reads and handle replacement or truncation', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'galleria-log-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const file = path.join(dir, 'backend.log');
  const read = logTail(file, '[BE]');
  const other = logTail(file, '[BE]');
  assert.deepEqual(await read(), []);
  const content = Buffer.from('First\nNext 🚂\n');
  await writeFile(file, content.subarray(0, -2));
  assert.deepEqual(await read(), [{ time: 0, line: '[BE] First' }]);
  await appendFile(file, content.subarray(-2));
  assert.deepEqual(await read(), [{ time: 0, line: '[BE] Next 🚂' }]);
  assert.equal((await other()).length, 2);
  assert.deepEqual(await read(), []);
  await writeFile(file, 'New\n');
  assert.deepEqual(await read(), [{ time: 0, line: '[BE] New' }]);
  await rename(file, file + '.old');
  await writeFile(file, 'Rotated\n');
  assert.deepEqual(await read(), [{ time: 0, line: '[BE] Rotated' }]);
  await appendFile(file, 'Cookies: connect.sid=private\n{"password":"private"}\n');
  assert.doesNotMatch(JSON.stringify(await read()), /private/);
  await appendFile(file, 'entry\n'.repeat(20000));
  assert.equal((await read()).length, 100);
});

test('logging tolerates cycles, bigint, broken serializers, and redacts credentials', () => {
  const value: Record<string, unknown> = { token: 'sensitive', pass: 'sensitive', clientSecret: 'sensitive', count: 3n };
  value.self = value;
  const message = formatMessage('INFO',
    value, 'Bearer sensitive', 'https://user:sensitive@local.test/', 'password=sensitive', 'https://example.test/shared/sensitive?key=sensitive',
    new Error('/invite/sensitive'), '/password-reset/sensitive', '/api/share-links/validate/sensitive', { toJSON() { throw new Error('sensitive'); } },
  );
  assert.doesNotMatch(message, /sensitive/);
  assert.match(message, /circular/);
  assert.match(message, /"count":"3"/);
  assert.match(message, /unprintable/);
});
