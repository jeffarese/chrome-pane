#!/usr/bin/env node
// Packages extension/ into dist/chrome-pane-extension-v<version>.zip for Chrome Web Store upload
// (strips the unpacked-dev "key" field from manifest.json and validates all referenced files).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const srcDir = path.join(root, 'extension');
const distDir = path.join(root, 'dist');

const manifest = JSON.parse(fs.readFileSync(path.join(srcDir, 'manifest.json'), 'utf8'));
const version = manifest.version;
if (!version) throw new Error('extension/manifest.json has no version');
if ((manifest.description || '').length > 132) throw new Error(`manifest description too long (${manifest.description.length} > 132)`);

const files = [
  'background.js',
  'popup.html',
  'popup.js',
  ...Object.values(manifest.icons || {}),
];
for (const rel of new Set(files)) {
  const full = path.join(srcDir, rel);
  if (!fs.existsSync(full)) throw new Error(`missing extension asset: ${rel}`);
}

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-ext-build-'));
try {
  // Strip "key" (Chrome Web Store assigns its own key on first upload and rejects manifests with "key").
  const { key: _ignored, ...storeManifest } = manifest;
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(storeManifest, null, 2) + '\n');
  for (const rel of new Set(files)) {
    const dest = path.join(stage, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(srcDir, rel), dest);
  }
  fs.mkdirSync(distDir, { recursive: true });
  const zipPath = path.join(distDir, `chrome-pane-extension-v${version}.zip`);
  try { fs.unlinkSync(zipPath); } catch {}
  const r = spawnSync('zip', ['-r', '-q', zipPath, '.'], { cwd: stage, encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    throw new Error(`zip failed: ${r.error?.message || r.stderr || r.stdout}`);
  }
  const size = fs.statSync(zipPath).size;
  console.log(`Built ${path.relative(root, zipPath)} (${Math.round(size / 1024)} KB)`);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
