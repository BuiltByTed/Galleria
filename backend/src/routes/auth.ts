/**
 * Google OAuth, session status and logout for Passport and credential sessions.
 */
import { Router, type Request, type Response } from 'express';
import passport from 'passport';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import { publicApiUrl, publicSiteUrl } from '../../../shared/deployment.js';
import { getCurrentConfig } from '../config.js';
import { currentSessionUser } from '../auth/middleware.js';
import {
  createUser, getAllUsers, getUserByEmail, getUserByGoogleId, linkGoogleAccount, updateLastLogin,
} from '../database-users.js';
import { openObserveConnection } from '../utils/openobserve.js';
import { error, debug } from '../utils/logger.js';

const router = Router();

async function sendAnalyticsEvent(event_type: 'login_failed' | 'login_succeeded', failure_reason?: string) {
  try {
    const connection = openObserveConnection(getCurrentConfig().analytics?.openobserve);
    if (!connection) return;
    const { baseUrl, stream, headers } = connection;
    await fetch(`${baseUrl}/${stream}/_json`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers,
      body: JSON.stringify([{ event_type, failure_reason, timestamp: new Date().toISOString() }]),
    });
  } catch {
    debug('[Auth] Analytics tracking failed');
  }
}

interface GoogleSession {
  id: string;
  accountId?: number;
  email: string;
  name?: string;
  picture?: string;
}

function googleEnabled(): boolean {
  const google = getCurrentConfig().auth?.google;
  return !!(google?.enabled === true && google.clientId && google.clientSecret);
}

function allowedGoogleEmail(email: string) {
  const addresses = getCurrentConfig().auth?.authorizedEmails;
  return googleEnabled() && Array.isArray(addresses) && addresses.some((entry: unknown) =>
    typeof entry === 'string' && entry.trim().toLowerCase() === email.toLowerCase()
  );
}

// Register these once, even if the Google strategy changes after setup.
// A revoked, deleted or re-created Google account cannot reuse a stale session.
passport.serializeUser((user, done) => done(null, user));
passport.deserializeUser((profile: GoogleSession, done) => {
  try {
    if (!profile?.email || !profile.id || !allowedGoogleEmail(profile.email)) {
      return done(null, false);
    }
    const user = getUserByGoogleId(profile.id);
    if (!user?.is_active || user.status !== 'active' || user.email !== profile.email ||
        (profile.accountId != null && profile.accountId !== user.id)) {
      return done(null, false);
    }
    done(null, profile);
  } catch (err) {
    done(err);
  }
});

// Use the current settings for each login, including changes made in the admin UI.
export function initializeGoogleStrategy(): boolean {
  passport.unuse('google');
  if (!googleEnabled()) return false;
  const config = getCurrentConfig();
  const google = config.auth.google;
  const origin = publicApiUrl(config) || publicSiteUrl(config);
  if (!origin) return false;
  passport.use(new GoogleStrategy(
    {
      clientID: google.clientId,
      clientSecret: google.clientSecret,
      callbackURL: `${origin}/api/auth/google/callback`,
      state: true,
    },
    (_accessToken, _refreshToken, profile, done) => {
      try {
        const address = profile.emails?.[0];
        if (!address?.value) return done(new Error('no_email'));
        const email = address.value;
        if (!profile.id || !address.verified || !allowedGoogleEmail(email)) {
          return done(new Error('unauthorized'));
        }

        // Identity is bound to Google's stable subject. Do not silently switch
        // the linked account on an email mismatch or a reissued email address.
        let user = getUserByGoogleId(profile.id);
        if (user && user.email.toLowerCase() !== email.toLowerCase()) {
          return done(new Error('unauthorized'));
        }
        if (!user) {
          user = getUserByEmail(email) ?? getAllUsers().find(
            candidate => candidate.email.toLowerCase() === email.toLowerCase()
          ) ?? null;
        }
        if (user && (!user.is_active || user.status !== 'active' ||
            (user.google_id && user.google_id !== profile.id))) {
          return done(new Error('unauthorized'));
        }
        const picture = profile.photos?.[0]?.value;
        if (!user) {
          // Setup creates the administrator. Allow-list size is not a role.
          user = createUser({
            email, google_id: profile.id, name: profile.displayName, picture,
            auth_methods: ['google'], email_verified: true, role: 'viewer',
          });
        } else if (!user.google_id &&
            !linkGoogleAccount(user.id, profile.id, profile.displayName, picture)) {
          return done(new Error('unauthorized'));
        }

        updateLastLogin(user.id);
        const sessionUser: GoogleSession = {
          id: profile.id, accountId: user.id, email: user.email, name: profile.displayName, picture,
        };
        return done(null, sessionUser);
      } catch (err) {
        error('[Auth] Google login failed');
        return done(err as Error);
      }
    }
  ));
  return true;
}

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

router.use('/google', (_req, res, next) => {
  if (!initializeGoogleStrategy()) {
    return res.status(404).json({ error: 'Google login is unavailable' });
  }
  next();
});

router.get('/google', passport.authenticate('google', { scope: ['profile', 'email'] }));

router.get('/google/callback', (req, res, next) => {
  const frontendUrl = publicSiteUrl(getCurrentConfig());
  function failed(reason = 'failed') {
    void sendAnalyticsEvent('login_failed', reason);
    return res.redirect(`${frontendUrl}/auth/error?reason=${reason}`);
  }
  passport.authenticate('google', (err: Error | null, user: GoogleSession | false) => {
    if (err || !user) {
      // Never expose provider or internal error text in redirects or telemetry.
      return failed(err?.message === 'no_email' || err?.message === 'unauthorized' ? err.message : 'failed');
    }
    req.logIn(user, loginError => {
      if (loginError) return failed();
      (req.session as any).authenticatedAt = Date.now();
      req.session.save(saveError => {
        if (saveError) return failed();
        void sendAnalyticsEvent('login_succeeded');
        return res.redirect(`${frontendUrl}/admin`);
      });
    });
  })(req, res, next);
});

router.get('/status', (req, res) => {
  const user = currentSessionUser(req);
  if (user) return res.json({ authenticated: true, user });

  if ((req.session as any).userId || req.isAuthenticated?.()) {
    req.session.destroy(() => {});
  }
  let users: ReturnType<typeof getAllUsers> = [];
  try {
    users = getAllUsers().filter(user => user.is_active && user.status === 'active');
  } catch {
    // The users table may not exist until initial setup completes.
    debug('[Auth] Could not determine available login methods');
  }
  const availableAuthMethods = {
    google: googleEnabled(),
    passkey: users.some(user => user.passkeys?.length),
    password: users.some(user => user.password_hash?.trim()),
  };
  res.json({
    authenticated: false,
    googleOAuthEnabled: availableAuthMethods.google,
    availableAuthMethods,
  });
});

// Destroying the full session covers Passport and credential sign-ins.
function logout(req: Request, res: Response) {
  req.session.destroy(err => {
    if (err) {
      error('[Logout] Session destruction failed');
      return res.status(500).json({ error: 'Session destruction failed' });
    }
    res.clearCookie('connect.sid', { path: '/', httpOnly: true });
    if (req.method === 'GET') return res.redirect('/');
    res.json({ success: true });
  });
}

router.get('/logout-redirect', (req, res) => {
  if (req.get('Sec-Fetch-Site') === 'cross-site') return res.sendStatus(403);
  return logout(req, res);
});
router.post('/logout', logout);

export default router;
