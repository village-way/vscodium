import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

const cwd = process.argv[2];
function git(...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

// The packaging checkout may be sparse. Read the workspace manifest from Git.
const locks = git('ls-files', '-z', '--', ':(top,literal)bun.lock', ':(top,literal)bun.lockb',
  ':(top,glob)*/bun.lock', ':(top,glob)*/bun.lockb').split('\0').filter(Boolean);
const manifests = [...new Set(locks.map(lock => posix.join(posix.dirname(lock), 'package.json')))];
if (manifests.length > 1) throw new Error('Cannot select a unique Bun workspace');

let version;
if (manifests.length) {
  const { packageManager } = JSON.parse(git('show', 'HEAD:' + manifests[0]));
  const pin = /^bun@(\d+\.\d+\.\d+)$/.exec(packageManager);
  if (!pin) throw new Error('Expected an exact Bun version in the source workspace packageManager');
  version = pin[1];
} else {
  // Standalone packaging revisions without a Bun workspace keep the entry default.
  version = readFileSync(new URL('../.bun-version', import.meta.url), 'utf8').trim();
}
console.log('bun-version=' + version);
