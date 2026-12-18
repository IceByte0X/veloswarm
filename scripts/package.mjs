#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf-8'));
const zipName = `synapse-bridge-v${manifest.version}.zip`;

for (const fn of fs.readdirSync(root)) {
  if (/^synapse-bridge-v.*\.zip$/.test(fn)) {
    fs.unlinkSync(path.join(root, fn));
  }
}

const include = [
  'manifest.json',
  'main.js',
  'styles.css',
  'versions.json',
  'LICENSE',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'skills',
  'examples',
  'mcp-server/dist',
  'mcp-server/README.md',
].filter((p) => fs.existsSync(path.join(root, p)));

execFileSync('zip', ['-r', zipName, ...include, '-x', '*.DS_Store', '*/__pycache__/*', '*.pyc'], {
  cwd: root,
  stdio: 'inherit',
});
console.log(`Packaged ${zipName}`);
