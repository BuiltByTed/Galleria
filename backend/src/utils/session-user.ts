import type { SessionRecord } from '../auth/session-invalidation.js';

/** Match both current credential/Google sessions and legacy serialized IDs. */
export function sessionBelongsToUser(
  session: SessionRecord | null | undefined,
  userId: number,
  email?: string | null
): boolean {
  if (!session || !Number.isSafeInteger(userId) || userId < 1) return false;
  const matchesId = (value: unknown) => value === userId || value === String(userId);
  const matchesEmail = (value: unknown) =>
    !!email && typeof value === 'string' && value.toLowerCase() === email.toLowerCase();

  if (matchesId(session.userId) || matchesId(session.user?.id) || matchesEmail(session.user?.email)) {
    return true;
  }

  const profile = session.passport?.user;
  if (profile == null) return false;
  if (typeof profile !== 'object') return matchesId(profile) || matchesEmail(profile);

  // Google profile IDs can be numeric strings. Prefer the explicit local
  // account ID when available, retaining email matching for older profiles.
  if (profile.accountId != null) return matchesId(profile.accountId);
  return matchesEmail(profile.email) || matchesId(profile.id);
}
