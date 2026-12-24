// zhanlu_change - new file
/*
 * Checks which mobile packages reach a Release, and that another Release or source is refused.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('..', import.meta.url));
const commit = 'a'.repeat(40);
const env = {
  ...process.env, SOURCE_ARTIFACT_KEY: 'c'.repeat(64), GITHUB_REPOSITORY: 'example/build', GITHUB_RUN_ID: '7',
  RELEASE_VERSION: '1.8.18588', SOURCE_COMMIT: commit,
};
const release = { releaseVersion: '1.8.18588', sourceCommit: commit, assetsRepository: 'example/build', deliveryProfile: 'default' };

function publish(t, builds, { draft = true, metadata = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [platform, { files, source = commit }] of Object.entries(builds)) {
    const folder = path.join(root, 'downloads', `mobile-${platform}`);
    fs.mkdirSync(path.join(folder, 'assets'), { recursive: true });
    for (const file of files) fs.writeFileSync(path.join(folder, 'assets', file), file);
    fs.writeFileSync(path.join(folder, 'assets/build-info.json'), JSON.stringify({ platform, commit: source, buildNumber: '42' }));
    const packed = spawnSync('bash', [path.join(scripts, 'protect-delivery-artifact.sh')], { cwd: folder, env, encoding: 'utf8' });
    assert.equal(packed.status, 0, packed.stderr);
    fs.rmSync(path.join(folder, 'assets'), { recursive: true });
  }
  fs.mkdirSync(path.join(root, 'downloads'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'));
  fs.mkdirSync(path.join(root, 'uploaded'));
  fs.writeFileSync(path.join(root, 'metadata.json'), JSON.stringify({ ...release, ...metadata }));
  fs.writeFileSync(path.join(root, 'bin/gh'), `#!/usr/bin/env bash
case "$2" in
  view) echo ${draft} ;;
  download) while [[ "$1" != --dir ]]; do shift; done; cp "${root}/metadata.json" "$2/zhanlu-delivery.json" ;;
  upload) [[ "$*" == *"--repo example/build --clobber" ]] && cp ./* "${root}/uploaded/" ;;
esac
`, { mode: 0o755 });
  const result = spawnSync('bash', [path.join(scripts, 'publish-mobile-release.sh'), path.join(root, 'downloads')], {
    encoding: 'utf8', env: { ...env, PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}` },
  });
  return { ...result, uploaded: fs.readdirSync(path.join(root, 'uploaded')).filter(name => !/\.sha(1|256)$/.test(name)).sort(), all: fs.readdirSync(path.join(root, 'uploaded')) };
}

const ios = { files: ['MoMACode-iOS-1.8.18588-42.ipa'] };

test('installable packages reach the draft with checksums and without the build number', t => {
  const result = publish(t, { ios, android: { files: ['MoMACode-Android-1.8.18588-42.apk', 'MoMACode-Android-1.8.18588-42.aab'] } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.uploaded, ['MoMACode-Android-1.8.18588.apk', 'MoMACode-iOS-1.8.18588.ipa']);
  assert.equal(result.all.length, 6);
});

test('packages without a signature stay out, and one platform can be missing', t => {
  const android = { files: ['MoMACode-Android-1.8.18588-42-unsigned.apk', 'MoMACode-Android-1.8.18588-42-debug.apk'] };
  assert.deepEqual(publish(t, { android }).uploaded, ['MoMACode-Android-1.8.18588-debug.apk']);
  const unsigned = publish(t, { ios: { files: ['MoMACode-iOS-1.8.18588-42-unsigned.ipa'] }, android });
  assert.match(unsigned.stdout, /::warning::ios has no installable package/);
  assert.deepEqual(unsigned.uploaded, ['MoMACode-Android-1.8.18588-debug.apk']);
});

test('nothing is uploaded for a published Release, another source or an empty build', t => {
  for (const [builds, options] of [
    [{ ios }, { draft: false }],
    [{ ios }, { metadata: { sourceCommit: 'b'.repeat(40) } }],
    [{ ios }, { metadata: { deliveryProfile: 'customer' } }],
    [{ ios: { ...ios, source: 'b'.repeat(40) } }, {}],
    [{}, {}],
  ]) {
    const result = publish(t, builds, options);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.all, []);
  }
});
