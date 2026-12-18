import esbuild from 'esbuild';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const pkgDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(pkgDir, 'dist');
const tsconfigPath = path.join(pkgDir, 'tsconfig.json');
const daemonOut = path.join(distDir, 'daemon.mjs');
const veloToolOut = path.join(distDir, 'velo-tool.mjs');

const nodeExternals = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
];

fs.mkdirSync(distDir, { recursive: true });

await esbuild.build({
  banner: {
    js: '#!/usr/bin/env node\n/* Synapse Agent Daemon — zero-dependency local 24x7 runtime */',
  },
  entryPoints: [path.join(pkgDir, 'src', 'cli.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  external: nodeExternals,
  tsconfig: tsconfigPath,
  outfile: daemonOut,
});

fs.chmodSync(daemonOut, 0o755);
console.log(`Built ${path.relative(process.cwd(), daemonOut)}`);

await esbuild.build({
  banner: {
    js: '#!/usr/bin/env node\n/* VeloSwarm Universal Agent Tool CLI Shim (velo-tool) */',
  },
  entryPoints: [path.join(pkgDir, 'src', 'velo-tool-cli.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  external: nodeExternals,
  tsconfig: tsconfigPath,
  outfile: veloToolOut,
});

fs.chmodSync(veloToolOut, 0o755);
console.log(`Built ${path.relative(process.cwd(), veloToolOut)}`);
