import { API_URL } from '../../config';

// Only attach share keys to Galleria media, even when an old album response
// contains an unexpected path. Preserve any existing version query.
export function mediaUrl(path: string, secretKey?: string): string | undefined {
  if (typeof path !== 'string') return;
  const prefix = path.match(/^\/(?:optimized\/(?:thumbnail|modal|download)|api\/(?:video|videos|photos))\//)?.[0];
  if (!prefix) return;
  const base = new URL(API_URL || '/', window.location.origin);
  const apiRoot = base.pathname.replace(/\/$/, '');
  const url = new URL(apiRoot + path, base.origin);
  if (url.origin !== base.origin || !url.pathname.startsWith(apiRoot + prefix)) return;
  if (secretKey) url.searchParams.set('key', secretKey);
  return url.href;
}
