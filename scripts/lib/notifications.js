import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './files.js';

// The backend ships as TypeScript in the combined container. Register the
// loader only when these standalone Node scripts need backend modules.
export async function loadBackend() {
  const { register } = await import('tsx/esm/api');
  register();
}

export async function notifyAdmins(event, tag, variables, requireInteraction = false) {
  try {
    const configPath = path.join(dataDir, 'config.json');
    if (!fs.existsSync(configPath) || !fs.existsSync(path.join(dataDir, 'gallery.db'))) return;
    if (JSON.parse(fs.readFileSync(configPath, 'utf8')).pushNotifications?.enabled !== true) return;
    await loadBackend();
    const { initializePushNotifications, sendNotificationToUser } = await import('../../backend/src/push-notifications.ts');
    if (!initializePushNotifications()) return;
    const { getAllUsers } = await import('../../backend/src/database-users.ts');
    const { translateNotification } = await import('../../backend/src/i18n-backend.ts');
    const prefix = 'notifications.backend.' + event;
    const title = await translateNotification(prefix + 'Title', variables);
    const body = await translateNotification(prefix + 'Body', variables);
    for (const admin of getAllUsers().filter(user => user.role === 'admin')) {
      await sendNotificationToUser(admin.id, { title, body, tag, requireInteraction }, event);
    }
  } catch {
    console.error('[Notifications] Failed to send', event);
  }
}
