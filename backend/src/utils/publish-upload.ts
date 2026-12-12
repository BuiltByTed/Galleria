import fs from "fs";
import path from "path";
import { isMediaFilename, posterKey } from "./media-disk-cleanup.js";

export interface PublishedUpload {
  filename: string;
  destPath: string;
}

function filenameForAttempt(
  preferredFilename: string,
  attempt: number
): string {
  if (attempt === 0) {
    return preferredFilename;
  }

  const { name, ext } = path.parse(preferredFilename);
  return `${name} ${attempt + 1}${ext}`;
}

/**
 * Publish a completed staging file without replacing existing album media.
 *
 * The staging file must be on the same filesystem as albumPath. link() creates
 * the destination atomically and fails with EEXIST if another upload claimed
 * the same filename first.
 */
export async function publishUploadWithoutOverwrite(
  stagedPath: string,
  albumPath: string,
  preferredFilename: string
): Promise<PublishedUpload> {
  if (!isMediaFilename(preferredFilename)) {
    throw new Error("Invalid upload filename");
  }

  // Keep the snapshot and link together on this server's event loop. Otherwise
  // simultaneous uploads of Trip.mp4 and Trip.jpg can overwrite each other's
  // thumbnail and modal preview even though their original filenames differ.
  const existingPosters = posterKey(preferredFilename)
    ? new Set(fs.readdirSync(albumPath).map(posterKey))
    : null;
  for (let attempt = 0; ; attempt += 1) {
    const filename = filenameForAttempt(preferredFilename, attempt);
    if (existingPosters?.has(posterKey(filename))) continue;
    const destPath = path.join(albumPath, filename);

    try {
      fs.linkSync(stagedPath, destPath);
      return { filename, destPath };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        continue;
      }
      throw err;
    }
  }
}
