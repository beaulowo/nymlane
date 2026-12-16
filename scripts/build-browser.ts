/**
 * Bundles src/browser/sdk.ts into web/browser/nymlane-browser.js, plus a Brotli copy
 * the server sends when the browser accepts it (the Nym client WASM makes it ~18 MB raw).
 */
import { fast, walletDefine } from './fast-config.js';
import { cpSync, mkdirSync } from 'node:fs';
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';

const root = fast ? 'dist/fast-web' : 'web';
if (fast) {
  mkdirSync(root, { recursive: true });
  cpSync('web', root, { recursive: true, filter: path => path !== 'web/browser' });
}
const outfile = root + '/browser/nymlane-browser.js';
await build({
  entryPoints: ['src/browser/sdk.ts'],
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

await build({
  entryPoints: ['src/browser/wallet.ts', 'src/browser/route.ts', 'src/browser/demo.ts'],
  outdir: root + '/browser',
  define: walletDefine,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'linked',
  plugins: [{
    name: 'shared-browser-sdk',
    setup(builder) {
      builder.onResolve({ filter: /^\.\/sdk\.js$/ }, () => ({ path: './nymlane-browser.js', external: true }));
    },
  }],
});
