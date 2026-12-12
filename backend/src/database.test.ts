import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import Database from 'better-sqlite3';

const root = mkdtempSync(path.join(tmpdir(), 'galleria-db-'));
process.env.DATA_DIR = path.join(root, 'data');
const gallery = await import('./database.js');
const accounts = await import('./database-users.js');
const db = gallery.getDatabase();

after(() => {
  gallery.closeDatabase();
  rmSync(root, { recursive: true, force: true });
});

test('fresh installs support MFA and push subscriptions with account-scoped cleanup', () => {
  const { id } = accounts.createUser({ email: 'one' });
  const other = accounts.createUser({ email: 'two' });
  db.prepare(`INSERT INTO push_subscriptions(user_id, endpoint, p256dh, auth)
    VALUES (?, 'device', 'key', 'auth')`).run(id);
  accounts.recordMFAAttempt(id, 'localhost', false);
  accounts.recordMFAAttempt(id, 'localhost', true);
  accounts.recordMFAAttempt(other.id, 'localhost', false);
  assert.equal(accounts.getRecentMFAAttempts(id), 1);
  db.prepare("UPDATE mfa_attempts SET created_at = datetime('now', '-1 hour') WHERE user_id = ?").run(id);
  assert.equal(accounts.getRecentMFAAttempts(id), 0);
  assert.equal(accounts.getRecentMFAAttempts(id, 90), 1);
  assert.throws(() => accounts.getRecentMFAAttempts(id, -1), RangeError);
  assert.equal(accounts.deleteUser(id), true);
  assert.equal(accounts.getRecentMFAAttempts(id, 90), 0);
  assert.equal(accounts.getRecentMFAAttempts(other.id), 1);
  assert.deepEqual(db.prepare('SELECT * FROM push_subscriptions').all(), []);
});

test('notification recipients include only enabled, active admins', () => {
  const owner = accounts.createUser({ email: 'owner', role: 'admin' });
  const inactive = accounts.createUser({ email: 'inactive', role: 'admin' });
  accounts.updateUser(inactive.id, { is_active: false });
  accounts.createInvitedUser({
    email: 'invited', role: 'admin', invite_token: 'pending',
    invite_expires_at: new Date(Date.now() + 60000).toISOString()
  });
  assert.deepEqual(accounts.getActiveAdminIds(), [owner.id]);
});

test('a reset link is hashed, single-use, bound to its owner, and revoked on password change', () => {
  const { id } = accounts.createUser({ email: 'reset', password: 'starting password' });
  const token = 'a'.repeat(64);
  const expiry = new Date(Date.now() + 60000).toISOString();
  assert.ok(accounts.setPasswordResetToken(id, token, expiry));
  const digest = accounts.getUserById(id)!.password_reset_token!;
  assert.notEqual(digest, token);
  assert.equal(accounts.getUserByPasswordResetToken(digest), null);
  assert.equal(accounts.getUserByPasswordResetToken(token)?.id, id);
  assert.equal(accounts.updatePassword(id, 'unwanted change', 'wrong'), false);
  assert.equal(accounts.updatePassword(id, 'new password', token), true);
  assert.equal(accounts.getUserByPasswordResetToken(token), null);
  assert.equal(accounts.updatePassword(id, 'unwanted change', token), false);

  accounts.setPasswordResetToken(id, token, new Date(Date.now() - 1000).toISOString());
  assert.equal(accounts.updatePassword(id, 'expired', token), false);
  accounts.setPasswordResetToken(id, token, expiry);
  assert.ok(accounts.updatePassword(id, 'changed password'));
  assert.equal(accounts.getUserByPasswordResetToken(token), null);
});

test('only the current invitation can be consumed, and active users cannot be re-invited', () => {
  const expiry = new Date(Date.now() + 60000).toISOString();
  const { id } = accounts.createInvitedUser({
    email: 'new', invite_token: 'first', invite_expires_at: expiry
  });
  const data = { name: 'User', password: 'invited password' };
  assert.ok(accounts.resendInvitation(id, 'second', expiry));
  assert.equal(accounts.completeInvitation(id, { ...data, token: 'first' }), false);
  assert.ok(accounts.completeInvitation(id, { ...data, token: 'second' }));
  assert.equal(accounts.resendInvitation(id, 'third', expiry), false);
  assert.equal(accounts.completeInvitation(id, { ...data, token: 'second' }), false);
});

test('one-time backup code cannot be reused from stale account state', () => {
  const { id } = accounts.createUser({ email: 'mfa' });
  accounts.enableMFA(id, 'test', ['first']);
  const snapshot = accounts.getUserById(id)!;
  assert.ok(accounts.verifyBackupCode(snapshot, 'first'));
  assert.equal(accounts.verifyBackupCode(snapshot, 'first'), false);
});

test('passkey counters advance monotonically unless unsupported and credentials are unique', () => {
  const { id } = accounts.createUser({ email: 'passkeys' });
  const other = accounts.createUser({ email: 'other' });
  const key = { id: 'one', name: 'device', credentialID: 'credential', credentialPublicKey: 'key', counter: 0 };
  assert.ok(accounts.addPasskey(id, key));
  assert.equal(accounts.addPasskey(other.id, key), false);
  assert.ok(accounts.updatePasskeyCounter(id, key.id, 0));
  assert.ok(accounts.updatePasskeyCounter(id, key.id, 2));
  assert.equal(accounts.updatePasskeyCounter(id, key.id, 2), false);
  assert.equal(accounts.updatePasskeyCounter(id, key.id, 0), false);
  assert.equal(accounts.removePasskey(id, 'unknown'), false);
  assert.ok(accounts.removePasskey(id, key.id));
  assert.equal(accounts.updatePasskeyCounter(id, key.id, 3), false);
});

test('publication requires both the album and its parent folder', () => {
  gallery.saveAlbumFolder('Private folder');
  const folder = gallery.getFolderState('Private folder')!;
  gallery.saveAlbum('Nested', true);
  gallery.setAlbumShowOnHomepage('Nested', true);
  gallery.saveImageMetadata('Nested', 'hidden.jpg', null, null);
  gallery.setAlbumFolder('Nested', folder.id);
  assert.equal(gallery.getAlbumState('Nested')!.published, false);
  assert.equal(gallery.getAllAlbums().find(a => a.name === 'Nested')!.published, false);
  assert.ok(!gallery.getPublishedAlbums().some(a => a.name === 'Nested'));
  assert.ok(!gallery.getImagesFromPublishedAlbums().some(a => a.album === 'Nested'));
  assert.ok(!gallery.getImagesForHomepage().some(a => a.album === 'Nested'));
  gallery.setFolderPublished(folder.name, true);
  assert.equal(gallery.getAlbumState('Nested')!.published, true);
  assert.ok(gallery.getImagesForHomepage().some(a => a.album === 'Nested'));
});

test('video links are media-scoped, follow album renames, and are revoked on move or deletion', () => {
  gallery.saveAlbum('From');
  gallery.saveAlbum('To');
  gallery.saveImageMetadata('From', 'movie.mp4', null, null, 'video');
  gallery.saveImageMetadata('From', 'still.jpg', null, null);
  const id = gallery.getImageMetadata('From', 'movie.mp4')!.id;
  const photoId = gallery.getImageMetadata('From', 'still.jpg')!.id;
  assert.throws(() => gallery.createShareLink('From', null, photoId));
  assert.throws(() => gallery.createShareLink('To', null, id));
  const link = gallery.createShareLink('From', null, id);
  const full = gallery.createShareLink('From', null);
  assert.equal(link.video_id, id);
  assert.equal(full.video_id, null);

  gallery.saveImageMetadata('From', 'movie.mp4', 'New title', null);
  assert.equal(gallery.getImageMetadataById(id)!.media_type, 'video');
  assert.ok(gallery.renameAlbum('From', 'Renamed'));
  assert.equal(gallery.getShareLinkBySecret(link.secret_key)!.album, 'Renamed');
  assert.ok(gallery.moveImageMetadata('Renamed', 'To', 'movie.mp4'));
  assert.equal(gallery.getShareLinkBySecret(link.secret_key), undefined);
  assert.equal(gallery.getShareLinkBySecret(full.secret_key)!.album, 'Renamed');
  const moved = gallery.createShareLink('To', null, id);
  gallery.deleteImageMetadata('To', 'movie.mp4');
  assert.equal(gallery.getShareLinkBySecret(moved.secret_key), undefined);
});

test('moving media appends after numbered and unnumbered items', () => {
  gallery.saveAlbum('Original');
  gallery.saveAlbum('Destination');
  gallery.saveImageMetadata('Original', 'a.jpg', null, null);
  gallery.saveImageMetadata('Destination', 'c.jpg', null, null);
  gallery.saveImageMetadata('Destination', 'b.jpg', null, null);
  gallery.saveImageMetadata('Destination', 'd.jpg', null, null);
  assert.ok(gallery.updateImageSortOrder('Destination', [{ filename: 'd.jpg', sort_order: 1 }]));
  assert.ok(gallery.moveImageMetadata('Original', 'Destination', 'a.jpg'));
  assert.deepEqual(gallery.getImagesInAlbum('Destination').map(i => i.filename), [
    'd.jpg', 'b.jpg', 'c.jpg', 'a.jpg'
  ]);
});

test('invalid or elapsed expiry fails closed; only null means unlimited', () => {
  gallery.saveAlbum('Links');
  assert.equal(gallery.isShareLinkExpired({ expires_at: null }), false);
  for (const expires_at of ['', 'invalid', new Date(Date.now() - 1).toISOString()]) {
    const link = gallery.createShareLink('Links', expires_at);
    assert.ok(gallery.isShareLinkExpired(link));
  }
  gallery.createShareLink('Links', null);
  assert.equal(gallery.deleteExpiredShareLinks(), 3);
  assert.equal(gallery.getShareLinksForAlbum('Links').length, 1);
});

test('renames require a parent album, and stale orders roll back the whole batch', () => {
  gallery.saveImageMetadata('Missing', 'orphan.jpg', null, null);
  assert.equal(gallery.renameAlbum('Missing', 'Renamed'), false);
  assert.ok(gallery.getImageMetadata('Missing', 'orphan.jpg'));
  gallery.saveAlbum('Ordering');
  gallery.saveImageMetadata('Ordering', 'first.jpg', null, null);
  assert.equal(gallery.updateImageSortOrder('Ordering', [
    { filename: 'first.jpg', sort_order: 0 }, { filename: 'missing.jpg', sort_order: 1 }
  ]), false);
  assert.equal(gallery.getImagesInAlbum('Ordering')[0].sort_order, null);
  assert.equal(gallery.updateAlbumSortOrder([
    { name: 'Ordering', sort_order: 1 }, { name: 'Ordering', sort_order: 2 }
  ]), false);
  assert.equal(gallery.getAlbumState('Ordering')!.sort_order, null);
});

test('upgrading a pre-video share_links table keeps existing links and adds cascading video scope', () => {
  gallery.saveAlbum('Legacy');
  gallery.closeDatabase();
  const legacy = new Database(path.join(process.env.DATA_DIR!, 'gallery.db'));
  legacy.exec(`
    DROP TRIGGER revoke_moved_video_links;
    DROP TABLE share_links;
    CREATE TABLE share_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      album TEXT NOT NULL REFERENCES albums(name) ON DELETE CASCADE ON UPDATE CASCADE,
      secret_key TEXT UNIQUE NOT NULL, expires_at DATETIME, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO share_links (album, secret_key) VALUES ('Legacy', 'legacy');
  `);
  legacy.close();
  gallery.initializeDatabase();
  assert.equal(gallery.getShareLinkBySecret('legacy')!.video_id, null);
  gallery.saveImageMetadata('Legacy', 'legacy.mp4', null, null, 'video');
  const id = gallery.getImageMetadata('Legacy', 'legacy.mp4')!.id;
  const link = gallery.createShareLink('Legacy', null, id);
  gallery.deleteImageMetadata('Legacy', 'legacy.mp4');
  assert.equal(gallery.getShareLinkBySecret(link.secret_key), undefined);
  assert.ok(gallery.getShareLinkBySecret('legacy'));
});
