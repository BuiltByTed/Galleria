import fs from 'node:fs';
import path from 'node:path';

export function isMediaPathPart(part: unknown): part is string {
  return typeof part === 'string' && part.trim() !== '' && part !== '.' && part !== '..'
    && !/[\\/\x00-\x1f\x7f]/.test(part);
}

/** Trust the configured storage root, but never follow a symlink within an album. */
export function mediaFile(root: string, ...parts: string[]): string | undefined {
  if (!parts.every(isMediaPathPart)) return undefined;
  try {
    const file = path.join(fs.realpathSync.native(root), ...parts);
    if (fs.realpathSync.native(file) === file && fs.statSync(file).isFile()) return file;
  } catch (err) {
    if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
  }
  return undefined;
}
