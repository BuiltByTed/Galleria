import assert from 'node:assert/strict';
import process from 'node:process';
import test from 'node:test';
import { formatLocalDate } from '../src/utils/metricsHelpers.ts';

const withTimezone = (timezone: string, run: () => void): void => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = timezone;

  try {
    run();
  } finally {
    if (previousTimezone === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = previousTimezone;
    }
  }
};

test('keeps the local calendar date east of UTC', () => {
  withTimezone('Asia/Tokyo', () => {
    const localMidnight = new Date(2026, 6, 29);

    assert.equal(localMidnight.toISOString().split('T')[0], '2026-07-28');
    assert.equal(formatLocalDate(localMidnight), '2026-07-29');
  });
});

test('keeps the local calendar date west of UTC', () => {
  withTimezone('America/New_York', () => {
    const localMidnight = new Date(2026, 6, 29);

    assert.equal(formatLocalDate(localMidnight), '2026-07-29');
  });
});

test('keeps custom album names and legacy metrics usable without inherited object keys', async () => {
  const { normalizeAlbumName, formatDurationDetailed } = await import('../src/utils/metricsHelpers.ts');
  assert.equal(normalizeAlbumName('japan'), 'Japan');
  for (const name of ['JAPAN', 'constructor', '__proto__']) assert.equal(normalizeAlbumName(name), name);
  assert.equal(formatDurationDetailed(-1), '00:00:00');
  assert.equal(formatDurationDetailed(NaN), '00:00:00');
  assert.equal(formatDurationDetailed(3661000), '01:01:01');
});
