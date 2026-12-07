import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const resolver = path.join(root, '.build-entry/setup-bun/version.mjs');

test('the source commit selects Bun even in a sparse packaging checkout', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'build-toolchain-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  function git(...args) {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  function resolve() {
    return spawnSync(process.execPath, [resolver, cwd], { encoding: 'utf8' });
  }
  function pin(packageManager) {
    fs.writeFileSync(path.join(cwd, 'workspace/package.json'), JSON.stringify({ packageManager }));
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'source revision');
  }

  git('init', '-q');
  for (const dir of ['packaging', 'workspace']) fs.mkdirSync(path.join(cwd, dir));
  fs.writeFileSync(path.join(cwd, 'workspace/bun.lock'), '');
  for (const version of ['1.3.14', '1.4.4']) {
    pin('bun@' + version);
    git('sparse-checkout', 'set', '--cone', 'packaging');
    assert.equal(fs.existsSync(path.join(cwd, 'workspace/package.json')), false);
    const result = resolve();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'bun-version=' + version);
    git('sparse-checkout', 'disable');
  }

  pin('bun@latest');
  const invalid = resolve();
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /exact Bun version/);

  git('rm', '-qr', 'workspace');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'standalone packaging');
  const fallback = resolve();
  assert.equal(fallback.status, 0, fallback.stderr);
  const entryDefault = fs.readFileSync(path.join(root, '.build-entry/.bun-version'), 'utf8').trim();
  assert.match(entryDefault, /^\d+\.\d+\.\d+$/);
  assert.equal(fallback.stdout.trim(), 'bun-version=' + entryDefault);
});

test('all Bun installs use the selected source, package runtime or Windows baseline', () => {
  const workflows = fs.readdirSync(path.join(root, '.github/workflows')).map(name => '.github/workflows/' + name);
  const actions = fs.readdirSync(path.join(root, '.build-entry'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => '.build-entry/' + entry.name + '/action.yml');
  for (const file of [...workflows, ...actions]) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const step of source.split(/\n *- /).filter(step => step.includes('oven-sh/setup-bun@'))) {
      if (file === '.build-entry/setup-bun/action.yml') {
        assert.match(step, /bun-version: \$\{\{ steps\.pin\.outputs\.bun-version \}\}/);
      } else if (file.endsWith('/publish-package.yml')) {
        assert.match(step, /bun-version: \$\{\{ steps\.runtime\.outputs\.bun-version \}\}/);
      } else {
        assert.ok(file.endsWith('/stable-windows.yml'), file);
        assert.match(step, /bun-download-url: [^\n]*steps\.setup_bun\.outputs\.bun-version/);
      }
    }
  }
});
