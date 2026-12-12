import type { Request } from 'express';
import { getAlbumState, getImageMetadataById, getImagesInAlbum, getShareLinkBySecret,
  isShareLinkExpired, type ShareLink } from '../database.js';
import { currentSessionUser } from '../auth/middleware.js';

type AlbumState = NonNullable<ReturnType<typeof getAlbumState>>;

export interface AlbumAccessResult {
  allowed: boolean;
  exists: boolean;
  albumState?: AlbumState;
  reason: 'not_found' | 'published' | 'authenticated' | 'share_link' | 'denied';
}

/**
 * True if the request has a live, active user session.
 * Re-validates against the DB (same rules as requireAuth) so deleted or
 * deactivated accounts do not retain access to unpublished content.
 */
export function isRequestAuthenticated(req: Request): boolean {
  return Boolean(req.session && currentSessionUser(req));
}

export function getShareKeyFromRequest(req: Request): string | null {
  const shareKeyParam = req.query.key;
  const shareKey = Array.isArray(shareKeyParam) ? shareKeyParam[0] : shareKeyParam;

  if (typeof shareKey !== 'string' || !/^[a-f0-9]{64}$/i.test(shareKey)) {
    return null;
  }

  return shareKey;
}

type MediaRequest = { video: string } | { poster: string };

// A video link never falls back to an album link, even if the video was moved or deleted.
export function getSharedVideo(link: ShareLink) {
  if (link.video_id === null) return undefined;
  const video = getImageMetadataById(link.video_id);
  return video?.album === link.album && video.media_type === 'video' ? video : undefined;
}

export function videoPosterName(filename: string): string {
  return filename.replace(/\.[^.]+$/, '.jpg');
}

// Legacy uploads can share a poster path with a JPG or another video's thumbnail.
// Never reveal that ambiguous file to a visitor with only a single-video key.
export function hasUniquePoster(video: { album: string; filename: string; id: number }): boolean {
  const poster = videoPosterName(video.filename).toLowerCase();
  return !getImagesInAlbum(video.album).some(other =>
    other.id !== video.id &&
    (other.media_type === 'video' ? videoPosterName(other.filename) : other.filename).toLowerCase() === poster
  );
}

export function getValidShareLinkAlbum(req: Request, media?: MediaRequest): string | null {
  const key = getShareKeyFromRequest(req);
  const link = key && getShareLinkBySecret(key);
  if (!link || isShareLinkExpired(link)) return null;
  if (link.video_id === null) return link.album;
  if (!media) return null;
  const video = getSharedVideo(link);
  if (!video) return null;
  if ('video' in media) return video.filename === media.video ? link.album : null;
  return media.poster === videoPosterName(video.filename) && hasUniquePoster(video) ? link.album : null;
}

export function hasValidShareLinkForAlbum(req: Request, albumName: string, media?: MediaRequest): boolean {
  return getValidShareLinkAlbum(req, media) === albumName;
}

export function getAlbumAccess(req: Request, albumName: string, media?: MediaRequest): AlbumAccessResult {
  const albumState = getAlbumState(albumName);

  if (!albumState) {
    return {
      allowed: false,
      exists: false,
      reason: 'not_found',
    };
  }

  if (albumState.published) {
    return {
      allowed: true,
      exists: true,
      albumState,
      reason: 'published',
    };
  }

  if (isRequestAuthenticated(req)) {
    return {
      allowed: true,
      exists: true,
      albumState,
      reason: 'authenticated',
    };
  }

  if (hasValidShareLinkForAlbum(req, albumName, media)) {
    return {
      allowed: true,
      exists: true,
      albumState,
      reason: 'share_link',
    };
  }

  return {
    allowed: false,
    exists: true,
    albumState,
    reason: 'denied',
  };
}

export function canAccessAlbum(req: Request, albumName: string): boolean {
  return getAlbumAccess(req, albumName).allowed;
}
