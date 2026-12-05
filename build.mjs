// Bundles the MCP server (src/bin.ts + the TypeScript SDK it imports) into one ESM file with no runtime dependencies:
// dist/hadronbox-mcp.js (the npm bin). Same approach as apps/cli/build.mjs (esbuild, already in the lockfile).
import { build } from 'esbuild';
import { chmod, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const outfile = here('./dist/hadronbox-mcp.js');

await rm(here('./dist/'), { recursive: true, force: true });
await build({
  entryPoints: [here('./src/bin.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  minify: false,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
  banner: { js: '#!/usr/bin/env node' },
});
await chmod(outfile, 0o755);
