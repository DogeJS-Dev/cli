import { build } from 'esbuild';
import { chmodSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// One standalone file: @dogejs/core and @dogejs/backends are bundled in, so it runs with plain `node dist/cli.mjs`.
await build({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  minify: true,
  legalComments: 'none',
  banner: { js: '#!/usr/bin/env node' },
  define: { __VERSION__: JSON.stringify(pkg.version) },
  outfile: 'dist/cli.mjs',
});
chmodSync('dist/cli.mjs', 0o755);
const code = readFileSync('dist/cli.mjs');
console.log(`dist/cli.mjs: ${code.length} bytes minified, ${gzipSync(code, { level: 9 }).length} bytes gzipped`);
