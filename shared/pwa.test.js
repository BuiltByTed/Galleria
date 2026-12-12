import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findIcon, getManifest } from './pwa.js';

test('manifest icons work before a build and only regular, named icons can override them', t => {
  const data = mkdtempSync(path.join(tmpdir(), 'galleria-icons-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const dist = path.join(data, 'dist');
  const icons = path.join(data, 'icons');
  const name = 'icon-192.png';
  const uploaded = path.join(icons, name);
  const built = path.join(dist, name);
  for (const icon of getManifest('Gallery').icons) assert.ok(findIcon(icon.src.slice(1), data, dist));
  mkdirSync(dist);
  mkdirSync(icons);
  writeFileSync(path.join(data, 'config.json'), '{}');
  writeFileSync(built, 'default');
  assert.equal(findIcon('../config.json', data, dist), undefined);
  symlinkSync('../config.json', uploaded);
  assert.equal(findIcon(name, data, dist), built);
  rmSync(uploaded);
  writeFileSync(uploaded, 'custom');
  assert.equal(findIcon(name, data, dist), uploaded);
});
