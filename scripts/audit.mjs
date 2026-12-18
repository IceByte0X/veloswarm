#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const forbidden = [
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
  'eval(',
  'BEGIN PRIVATE KEY',
  'BEGIN OPENSSH PRIVATE KEY',
];
const personalPathRe = /\/Users\/[a-zA-Z0-9._-]+\/|\/Volumes\/APFS\/vibe-coding\b/;
const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;
const checkExts = new Set(['.ts', '.js', '.mjs', '.css', '.md', '.json', '.yml', '.yaml']);
const skipDirs = new Set([
  'node_modules',
  '.git',
  '.cache',
  'dist',
  'assets',
  '仓库测试',
  '_synapse_bridge',
  '_antigravity_bridge',
  'reports',
]);
const skipFileSuffixes = ['_草案.md'];
const eeStaticImportRe = /(?:from\s+['"]|import\s*\(\s*['"]|require\s*\(\s*['"])(?:\.\.\/)+ee(?:\/|['"])/;

const issues = [];

function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walk(full);
      continue;
    }
    if (skipFileSuffixes.some((suf) => ent.name.endsWith(suf))) continue;
    const ext = path.extname(ent.name);
    if (!checkExts.has(ext)) continue;
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (rel === 'scripts/audit.mjs') continue;

    const text = fs.readFileSync(full, 'utf-8');
    const allowSyntheticPrivateKeyFixture =
      rel === 'docs/OPEN_SOURCE_LAUNCH.md' ||
      rel.startsWith('tests/') ||
      rel.endsWith('.test.mjs');
    for (const kw of forbidden) {
      if (allowSyntheticPrivateKeyFixture && (kw === 'BEGIN PRIVATE KEY' || kw === 'BEGIN OPENSSH PRIVATE KEY')) {
        continue;
      }
      if (text.includes(kw)) {
        issues.push(`FORBIDDEN "${kw}" in ${rel}`);
      }
    }
    if (!rel.startsWith('tests/') && !rel.endsWith('.test.mjs') && personalPathRe.test(text)) {
      issues.push(`PERSONAL_LOCAL_PATH in ${rel}`);
    }
    if (
      (rel.startsWith('packages/') || rel.startsWith('mcp-server/')) &&
      (ext === '.ts' || ext === '.js' || ext === '.mjs') &&
      eeStaticImportRe.test(text)
    ) {
      issues.push(`EE_BOUNDARY_VIOLATION static import of ee/ in ${rel}`);
    }
    if (ext === '.ts' || ext === '.js' || ext === '.css') {
      const lines = text.split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (line.includes('1F300')) return;
        if (emojiRe.test(line)) {
          issues.push(`EMOJI in ${rel}:${idx + 1}: ${line.trim().slice(0, 70)}`);
        }
      });
    }
  }
}

walk(root);

if (issues.length > 0) {
  console.error('Security & Open-Source Compliance Audit FAILED:\n' + issues.join('\n'));
  process.exit(1);
}
console.log('AUDIT CLEAN: 0 leaks, 0 private keys, 0 ee/ boundary violations, 0 innerHTML/eval, 0 UI emojis.');
