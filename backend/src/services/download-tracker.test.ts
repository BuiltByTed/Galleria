import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mock, test } from 'node:test';
import type { Request, Response } from 'express';

const deliveries: unknown[] = [];
mock.module('../push-notifications.js', {
  namedExports: {
    sendNotificationToUser: async (id: number, payload: { data: unknown }) => {
      deliveries.push([id, payload.data]);
    }
  }
});
mock.module('../database-users.js', {
  namedExports: {
    getActiveAdminIds: () => [1]
  }
});
mock.module('../i18n-backend.js', { namedExports: { translateNotification: async () => 'message' } });
mock.module('../utils/logger.js', { namedExports: { error: assert.fail } });

const { downloadTrackingMiddleware } = await import('./download-tracker.js');

test('only full completed downloads notify active admins, with decoded filenames', async () => {
  const path = '/download/Summer%20Trip/A%20photo.jpg';
  for (const [method, statusCode, url, event] of [
    ['HEAD', 200, path, 'finish'],
    ['GET', 404, path, 'finish'],
    ['GET', 206, path, 'finish'],
    ['GET', 304, path, 'finish'],
    ['GET', 200, path, 'close'],
    ['GET', 200, '/download/Bad/%', 'finish'],
    ['GET', 200, '/thumbnail/Album/File.jpg', 'finish'],
    ['GET', 200, path, 'finish']
  ] as const) {
    const res = Object.assign(new EventEmitter(), { statusCode });
    let proceeded = false;
    downloadTrackingMiddleware(
      { method, path: url } as Request, res as Response, () => { proceeded = true; }
    );
    assert.ok(proceeded);
    assert.deepEqual(deliveries, []);
    res.emit(event);
    await new Promise(resolve => setImmediate(resolve));
  }

  assert.deepEqual(deliveries, [[1, {
    type: 'photo-download', album: 'Summer Trip', filename: 'A photo.jpg'
  }]]);
});
