/**
 * On-disk cleanup for album media deleted via the management API.
 * Videos leave HLS under videoDir and .jpg posters under optimized — not
 * the same filename as the original .mp4.
 */

import fs from "fs";
import path from "path";
import { isPhotoName, isVideoName } from "./job-media.js";
import { isMediaPathPart } from "./media-file.js";

const OPTIMIZED_SUBDIRS = ["thumbnail", "modal", "download"] as const;

export function isVideoFilename(filename: string): boolean {
  return isVideoName(filename);
}

export function videoPosterFilename(filename: string): string {
  return filename.replace(/\.[^.]+$/, ".jpg");
}

/** Validate an existing disk name without rewriting it to another photo's name. */
export function isMediaFilename(name: unknown): name is string {
  return isPhotoName(name) || isVideoName(name);
}

/** Video posters share the same namespace as JPEG originals and other posters. */
export function posterKey(filename: string): string | undefined {
  if (isVideoFilename(filename) || /\.jpg$/i.test(filename)) {
    return videoPosterFilename(filename).toLowerCase();
  }
}

export function hasPosterCollision(albumPath: string, filename: string): boolean {
  const poster = posterKey(filename);
  if (!poster || !fs.existsSync(albumPath)) return false;
  return fs.readdirSync(albumPath).some(other => other !== filename && posterKey(other) === poster);
}

export interface MediaDiskCleanupOptions {
  photosDir: string;
  optimizedDir: string;
  /** When set, removes HLS tree videoDir/<album>/<filename>/ for videos */
  videoDir?: string | null;
  album: string;
  filename: string;
}

export interface MediaDiskCleanupResult {
  originalDeleted: boolean;
  optimizedRemoved: string[];
  hlsRemoved: boolean;
  posterRemoved: string[];
}

/** Validate all parent directories before mutating the first file. */
export function assertMediaPaths({
  photosDir, optimizedDir, videoDir, album, filename,
}: MediaDiskCleanupOptions): void {
  if (!isMediaPathPart(album) || !isMediaFilename(filename)) {
    throw new Error("Invalid album or media filename");
  }
  const parents = [path.join(photosDir, album)];
  for (const dir of OPTIMIZED_SUBDIRS) {
    parents.push(path.join(optimizedDir, dir), path.join(optimizedDir, dir, album));
  }
  if (videoDir) parents.push(path.join(videoDir, album));
  for (const parent of parents) {
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("Invalid media directory");
  }
  const original = fs.lstatSync(path.join(photosDir, album, filename), { throwIfNoEntry: false });
  if (original && !original.isFile()) throw new Error("Invalid original file");
}

/**
 * Unlink the original file, same-name optimized variants, and (for videos)
 * the HLS directory tree plus basename.jpg poster files.
 * Missing files are tolerated so interrupted deletions can be retried.
 */
export function removeMediaDiskAssets(
  options: MediaDiskCleanupOptions & { deleteOriginal?: boolean }
): MediaDiskCleanupResult {
  const {
    photosDir,
    optimizedDir,
    videoDir,
    album,
    filename,
    deleteOriginal = true,
  } = options;

  assertMediaPaths(options);
  const sharedPoster = isVideoFilename(filename) && hasPosterCollision(path.join(photosDir, album), filename);
  const result: MediaDiskCleanupResult = {
    originalDeleted: false,
    optimizedRemoved: [],
    hlsRemoved: false,
    posterRemoved: [],
  };

  // Remove derivatives first so a failed cleanup leaves the original recoverable.
  for (const dir of OPTIMIZED_SUBDIRS) {
    const optimizedPath = path.join(optimizedDir, dir, album, filename);
    if (fs.existsSync(optimizedPath)) {
      fs.unlinkSync(optimizedPath);
      result.optimizedRemoved.push(path.join(dir, filename));
    }
  }

  if (isVideoFilename(filename) && videoDir) {
    const hlsPath = path.join(videoDir, album, filename);
    if (fs.existsSync(hlsPath)) {
      fs.rmSync(hlsPath, { recursive: true, force: true });
      result.hlsRemoved = true;
    }
  }

  if (isVideoFilename(filename) && !sharedPoster) {
    const posterName = videoPosterFilename(filename);
    for (const dir of OPTIMIZED_SUBDIRS) {
      const posterPath = path.join(optimizedDir, dir, album, posterName);
      if (fs.existsSync(posterPath)) {
        fs.unlinkSync(posterPath);
        result.posterRemoved.push(path.join(dir, posterName));
      }
    }
  }

  if (deleteOriginal) {
    const photoPath = path.join(photosDir, album, filename);
    if (fs.existsSync(photoPath)) {
      fs.unlinkSync(photoPath);
      result.originalDeleted = true;
    }
  }

  return result;
}
