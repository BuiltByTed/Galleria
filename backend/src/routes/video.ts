/** Serve only indexed videos and their generated HLS assets. */
import { Router, type Request, type Response } from "express";
import fs from "node:fs";
import { getImageMetadata } from '../database.js';
import { requireManager } from '../auth/middleware.js';
import { getAlbumAccess, getShareKeyFromRequest } from '../utils/album-access.js';
import { isMediaPathPart, mediaFile } from '../utils/media-file.js';
import { isOriginAllowed } from '../config.js';
import { streamFileToResponse } from '../utils/stream-file-response.js';
import { error } from '../utils/logger.js';

const router = Router();
const resolutions = ['240p', '360p', '720p', '1080p'];

router.use((req, res, next) => {
  // Recheck publication, link expiry and account status on every request.
  res.set('Cache-Control', 'private, no-store');
  res.vary('Origin');
  const origin = req.headers.origin;
  if (typeof origin === 'string' && isOriginAllowed(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Access-Control-Allow-Credentials', 'true');
  }
  next();
});

function videoFile(req: Request, res: Response, ...parts: string[]): string | undefined {
  const { album, filename } = req.params;
  if (!isMediaPathPart(album) || !isMediaPathPart(filename)) {
    res.status(400).json({ error: 'Invalid path parameters' });
    return;
  }
  const access = getAlbumAccess(req, album, { video: filename });
  if (!access.allowed) {
    res.status(access.exists ? 403 : 404).json({ error: access.exists ? 'Access denied' : 'Video not found' });
    return;
  }

  if (getImageMetadata(album, filename)?.media_type !== 'video') {
    res.status(404).json({ error: 'Video not found' });
    return;
  }
  const root = req.app.get('videoDir');
  if (!root) {
    res.status(500).json({ error: 'Video directory not configured' });
    return;
  }
  const file = mediaFile(root, album, filename, ...parts);
  if (!file) res.status(404).json({ error: 'Video not found' });
  return file;
}

// Safari does not carry query parameters from master to variant to segment.
// Only append a secret to the local filenames produced by the transcoder.
function sendPlaylist(req: Request, res: Response, file: string) {
  res.type('application/vnd.apple.mpegurl');
  const key = getShareKeyFromRequest(req);
  if (!key) return res.sendFile(file);
  const playlist = fs.readFileSync(file, 'utf8').split('\n').map(line => {
    const uri = line.trim();
    return /^(?:\d+p\/playlist\.m3u8|segment\d+\.ts)$/.test(uri) ? `${uri}?key=${key}` : line;
  });
  res.send(playlist.join('\n'));
}

router.get('/:album/:filename/master.m3u8', (req, res) => {
  const file = videoFile(req, res, 'master.m3u8');
  if (file) sendPlaylist(req, res, file);
});

router.get('/:album/:filename/:resolution/playlist.m3u8', (req, res) => {
  const { resolution } = req.params;
  if (!resolutions.includes(resolution)) {
    res.status(400).json({ error: 'Invalid resolution' });
    return;
  }
  const file = videoFile(req, res, resolution, 'playlist.m3u8');
  if (file) sendPlaylist(req, res, file);
});

router.get('/:album/:filename/:resolution/:segment', (req, res) => {
  const { resolution, segment } = req.params;
  if (!resolutions.includes(resolution) || !/^segment\d+\.ts$/.test(segment)) {
    res.status(400).json({ error: 'Invalid video segment' });
    return;
  }
  const file = videoFile(req, res, resolution, segment);
  if (file) res.type('video/mp2t').sendFile(file);
});

router.get('/:album/:filename/resolutions', (req, res) => {
  const { album, filename } = req.params;
  if (!videoFile(req, res, 'master.m3u8')) return;
  const root = req.app.get('videoDir');
  const available = resolutions.filter(resolution =>
    mediaFile(root, album, filename, resolution, 'playlist.m3u8')
  );
  if (!available.length) {
    res.status(404).json({ error: 'No video resolutions available' });
    return;
  }
  res.json({ album, filename, resolutions: available });
});

// The full original is only for users who can edit thumbnails.
router.get('/:album/:filename/original.mp4', requireManager, async (req, res) => {
  const file = videoFile(req, res, 'original.mp4');
  if (!file) return;
  const fileSize = fs.statSync(file).size;
  const header = req.headers.range;
  res.set('Accept-Ranges', 'bytes');
  let range;
  if (header) {
    // Some versions of range-parser reject suffixes longer than the file;
    // RFC 9110 specifies returning all available bytes in this case.
    const suffix = /^bytes=-(\d+)$/i.exec(header);
    const ranges = suffix && fileSize > 0 && Number(suffix[1]) > fileSize
      ? [{ start: 0, end: fileSize - 1 }]
      : req.range(fileSize);
    if (!/^bytes=(?:\d+-\d*|-\d+)$/i.test(header) || !Array.isArray(ranges) || ranges.length !== 1) {
      res.set('Content-Range', `bytes */${fileSize}`);
      res.status(416).end();
      return;
    }
    range = ranges[0];
    res.status(206).set('Content-Range', `bytes ${range.start}-${range.end}/${fileSize}`);
  }
  res.type('video/mp4').set('Content-Length', String(range ? range.end - range.start + 1 : fileSize));
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  try {
    await streamFileToResponse(file, res, range);
  } catch (err) {
    if (!req.aborted) error('[Video] Failed to stream video:', err);
    if (!res.destroyed) res.destroy();
  }
});

export default router;
