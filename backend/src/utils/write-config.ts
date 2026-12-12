import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

/**
 * Frontend, backend and media workers read config independently. Replace the
 * file only once all bytes are on disk; a failed save leaves the last good
 * file in place. Keep the temporary file on the same volume and private too.
 */
export function writeConfig(configPath: string, config: unknown): void {
  const text = JSON.stringify(config, null, 2);
  const temporary = `${configPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(temporary, configPath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
