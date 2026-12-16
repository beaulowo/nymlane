// Local integration only. Deploy the relay and gateway under separate operators.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { once } from 'node:events';

const host = '127.0.0.1';
const dir = resolve('dist/fast-local');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const key = dir + '/gateway.key';
const config = { NYMLANE_RELAY_URL: 'http://' + host + ':8811/ohttp', NYMLANE_PUBLIC_CONFIG: key + '.public' };
const children = new Set();
let closing = false;
let started = false;
let restart;
function stop(code) {
  if (closing) return;
  closing = true;
  clearTimeout(restart);
  process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
}
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));

function run(path, env, mode) {
  const child = spawn(process.execPath, ['--import', 'tsx', path], {
    env: { ...process.env, HOST: host, ...env },
    stdio: mode === 'gateway' ? ['ignore', 'inherit', 'inherit', 'ipc'] : 'inherit',
  });
  children.add(child);
  child.once('exit', code => {
    children.delete(child);
    if (closing) return;
    if (mode === 'gateway' && code === 75) {
      restart = setTimeout(startGateway, 3000);
    } else if (mode === 'web' && code === 75) {
      run(path, env, mode);
    } else if (mode || code !== 0) stop(code || 1);
  });
  return child;
}

function startGateway() {
  const gateway = run('scripts/fast-gateway.ts', { KEY_FILE: key, PORT: '8812' }, 'gateway');
  gateway.once('message', async message => {
    if (closing || started || message !== 'ready') return;
    started = true;
    await Promise.all(['browser', 'extension'].map(name => once(run('scripts/build-' + name + '.ts', config), 'exit')));
    if (!closing) run('src/server.ts', { ...config, PORT: '8810' }, 'web');
  });
}
run('scripts/fast-relay.ts', { GATEWAY_URL: 'http://' + host + ':8812/ohttp', PORT: '8811' }, 'relay');
startGateway();
