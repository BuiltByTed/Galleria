/**
 * Refresh the authenticated user's privileges from the database on each
 * request. Never use a login-time role or attach secrets from the DB row.
 */
import type { Request, Response, NextFunction } from 'express';
import { getUserByEmail, getUserById, type User } from '../database-users.js';

export function sessionProfile(user: User) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    picture: user.picture,
    role: user.role,
    is_active: user.is_active,
    mfa_enabled: user.mfa_enabled,
    passkey_enabled: !!user.passkeys?.length,
    passkey_count: user.passkeys?.length ?? 0,
    auth_methods: user.auth_methods,
  };
}

export function currentSessionUser(req: Request) {
  const { userId } = req.session as { userId?: number };
  let user: User | null = null;
  if (userId && Number.isSafeInteger(userId)) {
    user = getUserById(userId);
  } else if (req.isAuthenticated?.()) {
    // Passport has validated the subject and email during deserialization.
    const profile = req.user as { email?: string };
    if (profile?.email) user = getUserByEmail(profile.email);
  }
  return user?.is_active && user.status === 'active' ? sessionProfile(user) : null;
}

function authorize(roles?: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = currentSessionUser(req);
    if (!user) {
      if ((req.session as { userId?: number }).userId || req.isAuthenticated?.()) {
        req.session.destroy(() => {});
      }
      return res.status(401).json({ error: 'Not authenticated' });
    }
    if (roles && !roles.includes(user.role)) {
      return res.status(403).json({ error: 'Access denied - insufficient privileges' });
    }
    // Handlers expect the numeric account ID for both Passport and local users.
    req.user = user;
    next();
  };
}

export const requireAuth = authorize();
export const isAuthenticated = requireAuth;
export const requireAdmin = authorize(['admin']);
export const requireManager = authorize(['admin', 'manager']);
