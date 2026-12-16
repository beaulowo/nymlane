/**
 * Bundles src/browser/runtime.ts into web/browser/nymlane-browser.js, plus a Brotli copy
 * the server sends when the browser accepts it (the Nym client WASM makes it ~18 MB raw).
 */
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';

const outfile = 'web/browser/nymlane-browser.js';
await build({
  entryPoints: ['src/browser/runtime.ts'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'linked',
  outfile,
  logLevel: 'warning',
});
const raw = readFileSync(outfile);
const br = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } });
writeFileSync(`${outfile}.br`, br);
console.log(`${outfile}: ${(raw.length / 1e6).toFixed(1)} MB, brotli ${(br.length / 1e6).toFixed(1)} MB`);
