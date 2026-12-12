/**
 * Security utilities and configuration management
 * Handles sensitive data and security-related functions
 */

import type { NextFunction, Request, Response } from 'express';
import { normalizeOrigin, publicApiUrl, publicSiteUrl, requestOrigin } from '../../shared/deployment.js';
import { getCurrentConfig, isOriginAllowed, isEnvSet } from './config.js';
import { SECRET_MASK } from './utils/config-secrets.js';
import { warn } from './utils/logger.js';

export function getSessionSecret(): string {
  const secret = process.env.SESSION_SECRET || getCurrentConfig().auth?.sessionSecret;
  if (typeof secret !== 'string' || !isEnvSet(secret) ||
      ['your-session-secret-here', 'CHANGE_ME_IN_PRODUCTION_OR_SETUP_WILL_GENERATE_ONE', SECRET_MASK].includes(secret.trim())) {
    throw new Error('Set a unique SESSION_SECRET or environment.auth.sessionSecret before starting Galleria.');
  }
  return secret;
}

/** Validate configured installations, including HTTPS deployments using one origin. */
export function validateProductionSecurity() {
  const config = getCurrentConfig();
  getSessionSecret();
  if (!(publicApiUrl(config) || publicSiteUrl(config)).startsWith('https://')) return;

  const google = config.auth?.google;
  if (google?.enabled && !google.clientSecret) {
    throw new Error('Google sign-in is enabled but GOOGLE_CLIENT_SECRET is missing.');
  }
  const analytics = config.analytics?.openobserve;
  if (analytics?.enabled && !analytics.serviceToken && (!analytics.username || !analytics.password)) {
    warn('[Config] Analytics disabled until OpenObserve credentials are configured.');
  }
}

/**
 * CORS only controls browser access to responses. Reject cross-origin writes
 * before parsing bodies, including unauthenticated setup and sign-in requests.
 */
export function checkRequestOrigin(req: Request, res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

  const origin = req.get('Origin');
  const referer = req.get('Referer');
  if (origin === undefined && referer === undefined) {
    // CLI clients may omit both headers. Browsers reporting a cross-origin
    // fetch without either header cannot demonstrate a trusted sender.
    const site = req.get('Sec-Fetch-Site');
    if (!site || site === 'same-origin' || site === 'none') return next();
  } else {
    try {
      const source = origin ?? new URL(referer!).origin;
      if (isOriginAllowed(source) ||
          (/^https?:\/\//i.test(source) && normalizeOrigin(source) === requestOrigin(req))) {
        return next();
      }
    } catch {
      // Malformed Referer or forwarded host. Reject below.
    }
  }
  res.status(403).json({ error: 'Request origin not allowed' });
}

/** Protected routers also require a session for writes. */
export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!req.isAuthenticated?.() && !(req.session as any)?.userId) {
    res.status(401).json({ error: 'Authentication required for this operation' });
    return;
  }
  checkRequestOrigin(req, res, next);
}
