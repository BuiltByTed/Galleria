#!/usr/bin/env node
// Vite reads branding and public environment settings. A fresh checkout has
// neither a config nor a database until the first-run wizard is complete.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const root = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(root, '.env'), quiet: true });
const dataDir = resolve(root, process.env.DATA_DIR || 'data');
const options = {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, DATA_DIR: dataDir },
};

function run(script) {
  execFileSync(process.execPath, [join(root, 'scripts', script)], options);
}

function build(workspace) {
  const args = ['run', 'build', '--workspace', workspace];
  if (process.env.npm_execpath) execFileSync(process.execPath, [process.env.npm_execpath, ...args], options);
  else execFileSync('npm', args, options);
}

build('backend');
run('generate-favicons.js');
build('frontend');

// Vite empties dist, so generated album data must follow the frontend build.
if (existsSync(join(dataDir, 'config.json')) && existsSync(join(dataDir, 'gallery.db'))) {
  try {
    run('generate-static-json.js');
  } catch {
    console.warn('Static album data unavailable. The gallery will use the API.');
  }
}
