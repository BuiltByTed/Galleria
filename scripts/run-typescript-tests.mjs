// Node 20's test runner doesn't expand recursive globs. Discover tests in the
// current workspace without asking a shell to expand filenames. Vitest owns TSX.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const directories = process.argv.slice(2);
const tests = directories.flatMap(directory =>
  readdirSync(directory, { recursive: true })
    .filter(name => name.endsWith('.test.ts'))
    .map(name => join(directory, name))
).sort();
if (!tests.length) throw new Error('No TypeScript tests found');

const result = spawnSync(process.execPath, [
  '--experimental-test-module-mocks',
  '--test',
  '--import', 'tsx',
  ...tests,
], {
  stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
