// zhanlu_change - new file
/*
 * Keeps mobile builds explicit, pinned to one source commit and free of plaintext public outputs.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../../.github/workflows/build-mobile.yml', import.meta.url), 'utf8');
const [validate, rest] = workflow.split('  validate:\n')[1].split('\n  plan:\n');
const [plan, jobs] = rest.split('\n  build:\n');
const [build, publish] = jobs.split('\n  publish:\n');

test('pull requests only run validation without credentials', () => {
  assert.match(workflow, /pull_request:/);
  assert.doesNotMatch(workflow, /pull_request_target:|id-token:/);
  assert.doesNotMatch(validate, /secrets\./);
  assert.match(plan, /if: github.event_name == 'workflow_dispatch'/);
  assert.match(plan, /needs: validate/);
  assert.match(build, /needs: plan/);
});

test('both platforms build the same immutable commit', () => {
  assert.match(plan, /\^\[a-f0-9\]\{40\}\$/);
  assert.match(plan, /target: 'ios'/);
  assert.match(plan, /target: 'android'/);
  assert.match(build, /source-ref: \$\{\{ inputs\.source_commit \}\}/);
  assert.match(build, /scripts\/build-mobile-app\.sh/);
});

test('each platform only receives its own signing secrets', () => {
  const secrets = build.split('\n').filter(line => /secrets\.(?:ANDROID|IOS)_/.test(line));
  assert.equal(secrets.length, 7);
  for (const line of secrets) {
    const target = line.includes('secrets.ANDROID_') ? 'android' : 'ios';
    assert.ok(line.includes(`matrix.target == '${target}' &&`), line);
  }
});

test('only the encrypted archive is uploaded', () => {
  assert.equal((workflow.match(/upload-artifact@/g) ?? []).length, 1);
  assert.match(build, /path: delivery-assets\.tar\.enc/);
  assert.ok(build.indexOf('protect-delivery-artifact.sh') < build.indexOf('upload-artifact@'));
});

test('only the release step can write, and only for a requested release', () => {
  assert.equal((workflow.match(/contents: write/g) ?? []).length, 1);
  assert.match(publish, /contents: write/);
  assert.match(publish, /inputs\.release_version != ''/);
  assert.match(publish, /needs: \[plan, build\]/);
  assert.match(publish, /scripts\/publish-mobile-release\.sh/);
  assert.doesNotMatch(publish, /secrets\.(?:ANDROID|IOS)_/);
});

test('a missing service host stops the run before any app is built', () => {
  assert.match(plan, /MOBILE_RELAY_HOST/);
  assert.match(plan, /-n "\$SERVICE_HOST"/);
});
