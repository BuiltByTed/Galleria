import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Resolve standalone CLI and cron paths exactly as the backend does.
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
dotenv.config({
  path: [path.join(projectRoot, 'backend/.env'), path.join(projectRoot, '.env')],
  quiet: true
});
export const dataDir = path.resolve(projectRoot, process.env.DATA_DIR || 'data');

// Rename a complete file on the destination filesystem. Do not follow an
// existing symlink or leave a partial config, playlist or cached response.
export function writeAtomic(destination, contents, mode = 0o600) {
  const temporary = path.join(path.dirname(destination), '.' + randomUUID());
  try {
    fs.writeFileSync(temporary, contents, { flag: 'wx', mode });
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// DATA_DIR can itself be a mount or symlink. Reject links below it so
// maintenance jobs cannot leave storage via a stale album directory.
export function mediaPath(...parts) {
  let current = dataDir;
  for (const part of parts) {
    if (typeof part !== 'string' || !part || part === '.' || part === '..' || /[\\/\x00-\x1f]/.test(part)) {
      throw new Error('Invalid media path component');
    }
    current = path.join(current, part);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Refusing to follow symbolic link in gallery storage');
    }
  }
  return current;
}
