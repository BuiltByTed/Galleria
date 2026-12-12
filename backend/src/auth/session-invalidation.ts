/**
 * Destroy all express-session store entries that belong to a given user.
 * Used after password change/reset (and user deletion) so stolen cookies die immediately.
 */

import { error, info } from '../utils/logger.js';
import { sessionBelongsToUser } from '../utils/session-user.js';

export { sessionBelongsToUser };

export type SessionRecord = {
  userId?: number | string;
  user?: {
    id?: number | string;
    email?: string;
  };
  passport?: {
    // Google OAuth serializeUser stores full profile fields, not DB id alone
    user?: number | string | {
      id?: number | string;
      accountId?: number;
      email?: string;
      name?: string;
      picture?: string;
    };
  };
};

// better-sqlite3-session-store returns raw rows from all(), unlike get().
type SessionRow = SessionRecord & {
  sid?: string;
  id?: string;
  sess?: string | SessionRecord;
};

export type SessionStoreLike = {
  all?: (
    callback: (err: Error | null, sessions: Record<string, SessionRecord> | SessionRow[] | null) => void
  ) => void;
  destroy: (sid: string, callback?: (err?: Error) => void) => void;
};

function normalizeSessions(
  sessions: Record<string, SessionRecord> | SessionRow[] | null | undefined
): Array<[string, SessionRecord]> {
  if (!sessions) return [];

  if (Array.isArray(sessions)) {
    const entries: Array<[string, SessionRecord]> = [];
    for (const row of sessions) {
      const sid = row?.sid || row?.id;
      if (!sid) continue; // An array index is never a session ID.
      try {
        const session = typeof row.sess === 'string' ? JSON.parse(row.sess) : row.sess ?? row;
        if (session && typeof session === 'object') entries.push([sid, session]);
      } catch {
        // A damaged session must not prevent revoking the rest.
        error('[Session] Ignoring unreadable session during revocation');
      }
    }
    return entries;
  }

  return Object.entries(sessions);
}

/**
 * Destroy every session in the store that matches userId / userEmail.
 * Resolves when all destroy callbacks finish (or immediately if store has no .all).
 */
export function destroySessionsForUser(
  sessionStore: SessionStoreLike | undefined | null,
  userId: number,
  userEmail?: string | null,
  logContext = 'password-change'
): Promise<number> {
  return new Promise((resolve) => {
    if (!sessionStore?.all) {
      resolve(0);
      return;
    }

    sessionStore.all((err, sessions) => {
      if (err) {
        error(`[Session] Failed to list sessions for ${logContext}:`, err);
        resolve(0);
        return;
      }

      const entries = normalizeSessions(sessions).filter(([, session]) =>
        sessionBelongsToUser(session, userId, userEmail)
      );

      if (entries.length === 0) {
        resolve(0);
        return;
      }

      let remaining = entries.length;
      let destroyed = 0;

      for (const [sid] of entries) {
        sessionStore.destroy(sid, (destroyErr) => {
          if (destroyErr) {
            error(`[Session] Failed to destroy session for ${logContext}:`, destroyErr);
          } else {
            destroyed += 1;
          }
          remaining -= 1;
          if (remaining === 0) {
            info(`[Session] Revoked ${destroyed} sessions for user ${userId} (${logContext})`);
            resolve(destroyed);
          }
        });
      }
    });
  });
}
