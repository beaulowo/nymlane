import { fast, walletDefine } from './fast-config.js';
import { build } from 'esbuild';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { workerShimSource } from '../src/browser/worker-shim.js';

const out = fast ? 'dist/nymlane-fast-extension' : 'dist/nymlane-extension';
await mkdir(out + '/browser', { recursive: true });
for (const name of ['wallet.html', 'wallet-route.html', 'wallet.css', 'favicon.svg', 'fonts']) {
  await cp('web/' + name, out + '/' + name, { recursive: true });
}
for (const size of [16, 32, 48, 128]) await cp('extension/icon' + size + '.png', out + '/icon' + size + '.png');
const manifest = JSON.parse(await readFile('extension/manifest.json', 'utf8'));
if (fast) {
  manifest.name += ' (Relay)';
  const policy = manifest.content_security_policy;
  policy.extension_pages = policy.extension_pages.replace("connect-src 'self'", "connect-src 'self' " + fast.relay);
}
await writeFile(out + '/manifest.json', JSON.stringify(manifest, null, 2));
await cp('LICENSE', out + '/LICENSE');
const wallet = await readFile('web/wallet.html', 'utf8');
for (const [name, style] of [['popup', 'popup'], ['approve', 'approval']]) {
  await writeFile(out + '/' + name + '.html', wallet.replace('<html ', '<html class="' + style + '" ')
    .replace('</head>', '<link rel="stylesheet" href="./popup.css"><script type="module" src="./popup.js"></script></head>'));
}
await cp('extension/popup.css', out + '/popup.css');
await writeFile(out + '/host.html', '<!doctype html><script type="module" src="./browser/host.js"></script>');
const icon = await readFile('web/favicon.svg');
await build({
  entryPoints: ['extension/popup.ts', ...['background', 'provider', 'bridge'].map(name => 'src/browser/extension/' + name + '.ts')], outbase: '.', entryNames: '[name]',
  outdir: out, platform: 'browser', bundle: true, format: 'iife', target: 'chrome111',
  define: { NYMLANE_ICON: JSON.stringify('data:image/svg+xml;base64,' + icon.toString('base64')) },
});

// MV3 loads packaged code only. Extract the dependency's bundled worker at
// build time, keeping the network guard ahead of the unmodified Nym worker.
await build({
  entryPoints: ['src/browser/wallet.ts', 'src/browser/route.ts', 'src/browser/extension/host.ts'], entryNames: '[name]',
  define: walletDefine, outdir: out + '/browser', bundle: true, format: 'esm', platform: 'browser',
  target: 'chrome111', minify: true, legalComments: 'linked',
  plugins: [{
    name: 'packaged-nym-worker',
    setup(builder) {
      builder.onLoad({ filter: /mix-tunnel\/dist\/esm\/index\.js$/ }, async ({ path }) => {
        const source = await readFile(path, 'utf8');
        const match = source.match(/var WorkerFactory = .*?createBase64WorkerFactory\('([A-Za-z0-9+/=]+)'.*?;/);
        if (!match?.[1]) throw new Error('Unexpected Nym worker format');
        const worker = Buffer.from(match[1], 'base64').toString('utf8');
        const shim = workerShimSource('CHANNEL', { prefetch: true, pinGateways: true }).replace('"CHANNEL"', 'self.name');
        await writeFile(out + '/nym-worker.js', shim + '\n' + worker);
        return { contents: source.replace(match[0], `function WorkerFactory() {
          return new Worker('/nym-worker.js', { name: globalThis.nymlaneChannel });
        }`), loader: 'js' };
      });
    },
  }],
});
const zip = resolve(out + '.zip');
execFileSync('zip', ['-q', '-r', '-FS', zip, '.'], { cwd: out });
console.log('Extension:', resolve(out), zip);
