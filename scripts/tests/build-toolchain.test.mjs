import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('build jobs use the shared Bun pin or the version supplied by a staged artifact', () => {
  assert.match(fs.readFileSync(path.join(root, '.build-entry/.bun-version'), 'utf8').trim(), /^\d+\.\d+\.\d+$/);
  const workflows = fs.readdirSync(path.join(root, '.github/workflows')).map(name => '.github/workflows/' + name);
  const actions = fs.readdirSync(path.join(root, '.build-entry'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => '.build-entry/' + entry.name + '/action.yml');
  let installs = 0;
  for (const file of [...workflows, ...actions]) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const step of source.split(/\n\s*- (?=name:|uses:)/).filter(step => step.includes('oven-sh/setup-bun@'))) {
      installs++;
      assert.match(step, /bun-version-file: (?:\.build-entry\/|\$\{\{ github\.action_path \}\}\/\.\.\/)\.bun-version|bun-version: \$\{\{ steps\.runtime\.outputs\.bun-version \}\}|bun-download-url: [^\n]*steps\.setup_bun\.outputs\.bun-version/, file);
    }
  }
  assert.ok(installs > 0);
});
