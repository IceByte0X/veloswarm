import esbuild from 'esbuild';
import fs from 'node:fs';
import { builtinModules } from 'node:module';

const nodeExternals = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
];

fs.mkdirSync('mcp-server/dist', { recursive: true });

await esbuild.build({
  banner: {
    js: '#!/usr/bin/env node\n/* Synapse Bridge MCP Server — zero-dependency stdio JSON-RPC 2.0 */',
  },
  entryPoints: ['mcp-server/src/index.ts'],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  external: nodeExternals,
  outfile: 'mcp-server/dist/synapse-mcp.mjs',
});

fs.chmodSync('mcp-server/dist/synapse-mcp.mjs', 0o755);
console.log('Built mcp-server/dist/synapse-mcp.mjs');
