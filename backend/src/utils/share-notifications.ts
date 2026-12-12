import { getAllUsers } from '../database-users.js';
import { translateNotification } from '../i18n-backend.js';
import { isNotificationEnabled } from '../notification-preferences.js';
import { isPushNotificationsEnabled, sendNotificationToUser } from '../push-notifications.js';
import { error } from './logger.js';

const tags = {
  shareLinkCreated: 'share-link-created',
  shareLinkShared: 'share-link-shared',
  shareLinkAccessed: 'share-link-accessed',
  shareLinkExpiredAccessed: 'share-link-expired-accessed',
};

// Notification delivery must not delay media access or change the result of a write.
export async function notifyShareEvent(event: keyof typeof tags, albumName: string, createdBy?: string) {
  try {
    if (!isPushNotificationsEnabled() || !isNotificationEnabled(event)) return;
    const variables = { albumName, createdBy };
    const title = await translateNotification(`notifications.backend.${event}Title`, variables);
    const body = await translateNotification(`notifications.backend.${event}Body`, variables);
    const admins = getAllUsers().filter(user => user.role === 'admin' && user.is_active);
    await Promise.all(admins.map(admin =>
      sendNotificationToUser(admin.id, { title, body, tag: tags[event] }, event)
    ));
  } catch (err) {
    error('[ShareLinks] Failed to send admin notification:', err);
  }
}
