import { mkdir, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
const output = resolve('dist/agent-vault-extension.zip');
await mkdir('dist', { recursive: true });
await rm(output, { force: true });
execFileSync(
  'zip',
  [
    '-q',
    output,
    'manifest.json',
    'background.js',
    'security.js',
    'popup.html',
    'popup.js',
    'popup.css',
  ],
  { cwd: resolve('extension') },
);
console.log('Created dist/agent-vault-extension.zip');
