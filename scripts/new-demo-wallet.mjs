// Creates the hosted demo's testnet wallet. Prints only the address; the key goes to
// .env.demo-server (mode 600, gitignored) and is never shown.
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const file = new URL('../.env.demo-server', import.meta.url);
const key = generatePrivateKey();
writeFileSync(file, `NYMLANE_TESTNET_PRIVATE_KEY=${key}\n`, { mode: 0o600, flag: 'wx' });
let ignored = false;
try {
  execFileSync('git', ['check-ignore', '-q', '.env.demo-server'], { cwd: new URL('..', import.meta.url) });
  ignored = true;
} catch {}
console.log(`Address: ${privateKeyToAccount(key).address}`);
console.log(ignored ? 'Key file is gitignored.' : 'WARNING: key file is NOT gitignored. Do not commit.');
