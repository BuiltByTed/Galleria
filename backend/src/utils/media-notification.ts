import { translateNotification } from '../i18n-backend.js';
import { sendNotificationToUser } from '../push-notifications.js';

export async function notifyMediaJob(
  user: Express.User | undefined,
  tag: string,
  key: string,
  code: number,
  variables: Record<string, string | number>
) {
  if (!user || !('id' in user) || typeof user.id !== 'number') return;
  const base = `notifications.backend.${key}${code === 0 ? 'Complete' : 'Failed'}`;
  const values = { ...variables, error: `Exit code ${code}` };
  await sendNotificationToUser(user.id, {
    title: await translateNotification(base, values),
    body: await translateNotification(`${base}Body`, values),
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag,
    requireInteraction: false
  });
}
