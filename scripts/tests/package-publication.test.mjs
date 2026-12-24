import assert from 'node:assert/strict';
import test from 'node:test';
import { batchStatus, findRelease, validateBatch, verifyMetadata, waitForRelease } from '../wait-release-runs.mjs';
import { releaseKind } from '../release-kind.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const context = { repository: 'example/build', sourceCommit: 'a'.repeat(40), workflowCommit: 'b'.repeat(40), version: '1.6.4', kind: 'formal', requestId: 'request-1', metadataAsset: 'delivery.json', runs: ['macos', 'linux', 'windows'].map((platform, index) => ({ workflow: `stable-${platform}.yml`, runId: index + 1 })) };
const detail = (run, status = 'completed', conclusion = 'success') => ({ id: run.runId, repository: { full_name: context.repository }, path: `.github/workflows/${run.workflow}`, event: 'workflow_dispatch', head_sha: context.workflowCommit, display_title: `${run.workflow.replace('.yml', '')} · ${context.version} · ${context.requestId}`, status, conclusion });
const metadata = { releaseVersion: context.version, sourceCommit: context.sourceCommit, deliveryProfile: 'default', assetsRepository: context.repository };

test('public versions select the channel and conflicting hints fail before platform lookups', async () => {
  for (const [version, expected] of [['1.7.1', 'formal'], ['1.7.9999', 'formal'], ['1.7.10001', 'development'], ['1.7.17192', 'development'], ['1.5.167128', 'development'], ['1.7.1-insider', 'development']]) {
    assert.equal(releaseKind(version), expected);
    assert.doesNotThrow(() => validateBatch({ ...context, version, kind: 'auto' }));
  }
  for (const [version, kind] of [['1.7.1', 'development'], ['1.7.17192', 'formal']]) {
    await assert.rejects(waitForRelease({ ...context, version, kind }, async () => assert.fail('must not contact GitHub on a channel conflict')), /conflicts with public version/);
  }
  for (const version of ['1.7', '1.7.01', '1.7.1;echo', '1.7.1-beta']) assert.throws(() => releaseKind(version), /public release version/);
});

test('draft verification has push access while only publication has OIDC permission', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/publish-package.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const [, wait, publish, receipt] = workflow.split(/\n  (?:wait|publish|receipt):\n/);
  assert.match(wait, /contents: write/);
  assert.match(wait, /actions: read/);
  assert.doesNotMatch(wait, /id-token:/);
  assert.match(wait, /release-kind: \$\{\{ steps\.verify\.outputs\.release-kind \}\}/);
  assert.match(publish, /contents: read/);
  assert.match(publish, /RELEASE_KIND: \$\{\{ needs\.wait\.outputs\.release-kind \}\}/);
  assert.match(publish, /id-token: write/);
  assert.doesNotMatch(publish, /contents: write/);
  assert.match(receipt, /contents: write/);
  assert.doesNotMatch(receipt, /id-token:/);
});

test('waits for every selected platform and then validates the fixed release source', async () => {
  let completed = false;
  let metadataRead = false;
  await waitForRelease(context, async route => {
    if (route.startsWith('/actions/runs/')) return detail(context.runs.find(run => route.endsWith(`/${run.runId}`)), completed ? 'completed' : 'in_progress');
    assert.equal(completed, true);
    if (route.startsWith('/releases?')) return [{ tag_name: context.version, draft: true, assets: [{ name: 'delivery.json', id: 9 }] }];
    metadataRead = true;
    return metadata;
  }, { sleep: async () => { completed = true; } });
  assert.equal(metadataRead, true);
  const single = { ...context, runs: context.runs.slice(0, 1) };
  assert.doesNotThrow(() => validateBatch(single));
  assert.equal(batchStatus(single, [detail(single.runs[0])]), true);
});

test('finds an exact draft release across pages instead of the published-only tag endpoint', async () => {
  const routes = [];
  const release = { tag_name: context.version, draft: true, id: 42 };
  const found = await findRelease(context, async route => {
    routes.push(route);
    if (route.endsWith('page=1')) return Array.from({ length: 100 }, (_, index) => ({ tag_name: `unrelated-${index}` }));
    return [release];
  });
  assert.equal(found, release);
  assert.deepEqual(routes, ['/releases?per_page=100&page=1', '/releases?per_page=100&page=2']);
  await assert.rejects(findRelease(context, async () => []), /missing or inaccessible/);
  await assert.rejects(findRelease(context, async () => [release, release]), /Ambiguous/);
});

test('recovery pins the original platform commit even when the publication workflow has changed', () => {
  const recovered = { ...context, workflowCommit: 'c'.repeat(40) };
  assert.doesNotThrow(() => validateBatch(recovered));
  assert.equal(batchStatus(recovered, context.runs.map(run => ({ ...detail(run), head_sha: recovered.workflowCommit }))), true);
  assert.throws(() => batchStatus(recovered, context.runs.map(run => detail(run))), /does not belong/);
  assert.throws(() => validateBatch({ ...context, workflowCommit: 'develop' }), /Invalid release identity/);
});

test('joint publication requires four exact runs and complete companion provenance before publication', async () => {
  const joint = { ...context, companionCommit: 'c'.repeat(40), tag: 'ci1232', version: '1.7.0-ci1232.20261103120000', kind: 'development', runs: [...context.runs, { workflow: 'build-companion.yml', runId: 4 }] };
  const companion = { version: joint.version, sourceCommit: joint.companionCommit, workflowCommit: joint.workflowCommit, complete: true,
    platforms: ['darwin-universal', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64'], artifacts: Array(5).fill({}) };
  const manifest = { ...companion, schemaVersion: 1, artifacts: Object.fromEntries(companion.platforms.map(target => [target,
    { file: `companion-${target}.zip`, size: 42, sha256: 'd'.repeat(64) }])) };
  const details = joint.runs.map(run => ({ ...detail(run), display_title: `${run.workflow.replace('.yml', '')} · ${joint.version} · ${joint.requestId}` }));
  const api = async route => {
    if (route.startsWith('/actions/runs/')) return details.find(run => route.endsWith(`/${run.id}`));
    if (route.startsWith('/releases?')) return [{ tag_name: joint.version, draft: true, assets: [{ name: 'delivery.json', id: 9 }, { name: 'manifest.json', id: 10 }] }];
    return route.endsWith('/10') ? manifest : { ...metadata, releaseVersion: joint.version };
  };
  await waitForRelease(joint, api);
  const independent = { ...joint, companionVersion: '0.4.0-ci1232.17' };
  await waitForRelease(independent, route => route.endsWith('/10') ? { ...manifest, version: independent.companionVersion } : api(route));
  await assert.rejects(waitForRelease(independent, api), /Companion delivery/);
  assert.throws(() => validateBatch({ ...independent, companionVersion: '0.4.0' }), /joint npm channel/);
  assert.throws(() => validateBatch({ ...joint, runs: joint.runs.slice(0, 3) }), /all platform/);
  assert.throws(() => validateBatch({ ...joint, tag: 'latest' }), /npm channel/);
  for (const change of [{ complete: false }, { sourceCommit: 'd'.repeat(40) }, { workflowCommit: 'e'.repeat(40) }, { artifacts: [] },
    { artifacts: { ...manifest.artifacts, 'linux-x64': { file: 'fixture.zip', size: 0, sha256: 'd'.repeat(64) } } },
    { sourceCommit: undefined }, { platforms: companion.platforms.slice(1) }]) {
    await assert.rejects(waitForRelease(joint, route => route.endsWith('/10') ? { ...manifest, ...change } : api(route)), /Companion delivery/);
  }
  const legacyApi = async route => {
    if (route.startsWith('/releases?')) return [{ tag_name: joint.version, draft: true, assets: [{ name: 'delivery.json', id: 9 }, { name: 'manifest.json', id: 10 }, { name: 'computer-use-delivery.json', id: 11 }] }];
    if (route.endsWith('/10')) return { version: joint.version, artifacts: manifest.artifacts };
    return route.endsWith('/11') ? companion : api(route);
  };
  await waitForRelease(joint, legacyApi);
  await assert.rejects(waitForRelease(joint, route => route.endsWith('/10') ? { ...manifest, sourceCommit: 'invalid' } : legacyApi(route)), /Companion delivery/);
});

test('failed, cancelled and timed-out platforms block package publication', () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped']) {
    assert.throws(() => batchStatus(context, context.runs.map(run => detail(run, 'completed', conclusion))), /Platform publication failed/);
  }
});

test('rejects an unrelated run, duplicate platforms, source mismatch and customer profile', () => {
  assert.throws(() => batchStatus(context, context.runs.map(run => ({ ...detail(run), head_sha: 'c'.repeat(40) }))), /does not belong/);
  assert.throws(() => validateBatch({ ...context, runs: [context.runs[0], context.runs[0]] }), /Duplicate/);
  for (const changed of [{ sourceCommit: 'c'.repeat(40) }, { deliveryProfile: 'customer' }, { releaseVersion: '1.6.5' }]) assert.throws(() => verifyMetadata(context, { ...metadata, ...changed }), /does not match/);
});

test('a stalled platform times out without reading or publishing the release', async () => {
  await assert.rejects(waitForRelease(context, async route => detail(context.runs.find(run => route.endsWith(`/${run.runId}`)), 'in_progress'), { now: () => 0, timeout: 0 }), /Timed out/);
});

test('release metadata records the desktop brand and asset prefix only when requested', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-metadata-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, prefix, expectedBrand, expectedPrefix] of [
    ['', '', undefined, undefined],
    ['Zhanlu', '', undefined, undefined],
    ['示例 IDE', '', '示例 IDE', undefined],
    ['MoMA Code', 'MoMA', 'MoMA Code', 'MoMA'],
  ]) {
    const result = spawnSync('bash', ['-c', 'source "$1"; write_release_delivery_metadata delivery.json', 'test', fileURLToPath(new URL('../resolve-release-delivery-profile.sh', import.meta.url))], {
      cwd: root, encoding: 'utf8', env: { ...process.env, ASSETS_REPOSITORY: 'example/build', ZHANLU_DELIVERY_EXPECTED_ASSETS: '{}', ZL_BRAND_REQUEST: name, ZL_BRAND_ASSET_PREFIX: prefix },
    });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(fs.readFileSync(path.join(root, 'delivery.json'), 'utf8'));
    assert.equal(parsed.brandName, expectedBrand);
    assert.equal(parsed.brandAssetPrefix, expectedPrefix);
  }
});

test('release entry dispatches the selected batch and SDK with the same source and explicit channel', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'package-dispatch-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.mkdirSync(path.join(root, 'bin'));
    const trigger = new URL('../trigger-stable-release.sh', import.meta.url);
    fs.copyFileSync(trigger, path.join(root, 'scripts/trigger-stable-release.sh'));
    fs.copyFileSync(new URL('../release-kind.mjs', import.meta.url), path.join(root, 'scripts/release-kind.mjs'));
    fs.writeFileSync(path.join(root, 'scripts/resolve-release-delivery-profile.sh'), `resolve_release_delivery_profile() { export ZHANLU_DELIVERY_SOURCE_COMMIT=${'a'.repeat(40)} ZHANLU_DELIVERY_PROFILE_DIGEST=${'d'.repeat(64)} ZHANLU_DELIVERY_ASSETS_REPOSITORY=example/build; }\nprepare_release_delivery_profile() { resolve_release_delivery_profile; }\n`);
    fs.writeFileSync(path.join(root, 'create-release.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'bin/gh'), `#!/usr/bin/env bash
case "$*" in
  'auth status') exit 0 ;;
  'repo view --json nameWithOwner -q .nameWithOwner') echo example/build ;;
  release\\ download*) exit 1 ;;
  release\\ view*) echo true ;;
  api\\ repos/example/build/commits/*) printf '%s\\n' "$MOCK_WORKFLOW_SHA" ;;
  api\\ repos/example/build/git/ref/tags/*) echo '{"message":"Not Found","status":"404"}'; exit 1 ;;
  api\\ --method\\ POST\\ repos/example/build/git/refs*) printf '%s\\n' "$*" >> "$MOCK_TAG_LOG"; echo '{}' ;;
  api\\ *dispatches*)
    payload="$(cat)"
    printf '%s\\n' "$payload" >> "$MOCK_DISPATCH_LOG"
    case "$*" in
      *stable-macos.yml*) n=1 ;;
      *stable-linux.yml*) n=2 ;;
      *stable-windows.yml*) n=3 ;;
      *build-companion.yml*) n=4 ;;
      *publish-package.yml*) n=5 ;;
      *build-mobile.yml*) [[ -z "\${MOCK_MOBILE_FAILURE:-}" ]] || exit 1; n=6 ;;
    esac
    printf '{"workflow_run_id":%s,"html_url":"https://example.test/%s"}\\n' "$n" "$n" ;;
  *) echo 'unexpected fixture command' >&2; exit 99 ;;
esac
`, { mode: 0o755 });
    const log = path.join(root, 'dispatch.jsonl');
    const run = (args, success = true, overrides = {}) => {
      fs.writeFileSync(log, '');
      fs.writeFileSync(path.join(root, 'tags.log'), '');
      const result = spawnSync('bash', ['./scripts/trigger-stable-release.sh', '--workflow-ref', 'develop', '--release-version', '1.6.4', '--request-id', 'request-1', '--output', 'json', ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`, MOCK_DISPATCH_LOG: log, MOCK_TAG_LOG: path.join(root, 'tags.log'), MOCK_WORKFLOW_SHA: 'b'.repeat(40), SOURCE_REPOSITORY: 'example/source', SOURCE_SUBDIR: 'packaging', ...overrides } });
      if (success) assert.equal(result.status, 0, result.stderr + result.stdout);
      else assert.notEqual(result.status, 0, result.stderr + result.stdout);
      const calls = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      const document = result.stdout.split('\n').filter(line => line.startsWith('{')).map(JSON.parse).at(-1);
      return { calls, document };
    };
    const formal = run(['--workflow', '--platform', 'all', '--release-kind', 'formal', '--version-time-patch', '7192']);
    assert.equal(formal.calls.length, 3, 'npm defaults off for all installers');
    assert.equal(formal.document.npmRun, undefined);
    assert.ok(formal.calls.every(({ inputs }) => !("office_component_version" in inputs)));
    assert.ok(formal.calls.every(({ inputs }) => !('brand_request' in inputs)));
    assert.ok(formal.calls.every(({ inputs }) => !('brand_asset_prefix' in inputs)));
    const brand = { ZL_BRAND_REQUEST: 'MoMA Code', ZL_BRAND_ASSET_PREFIX: 'MoMA' };
    const branded = run(['--workflow', '--platform', 'all', '--release-kind', 'formal'], true, brand);
    assert.deepEqual(branded.calls.map(({ inputs }) => inputs.brand_request), Array(3).fill(brand.ZL_BRAND_REQUEST));
    assert.deepEqual(branded.calls.map(({ inputs }) => inputs.brand_asset_prefix), Array(3).fill(brand.ZL_BRAND_ASSET_PREFIX));
    const generated = run(['--workflow', '--platform', 'windows', '--generate', '--release-version', '1.7.17192'], true, brand);
    assert.equal(generated.calls[0].inputs.brand_request, brand.ZL_BRAND_REQUEST);
    assert.equal(generated.calls[0].inputs.brand_asset_prefix, brand.ZL_BRAND_ASSET_PREFIX);
    const office = run(['--workflow', '--office-component-version', '1.0.1', '--computer-use-commit', 'c'.repeat(40), '--companion-repository', 'example/private', '--companion-version', '1.0.2']);
    assert.deepEqual(office.calls.map(({ inputs }) => inputs.office_component_version), ['1.0.1', '1.0.1', '1.0.1', undefined]);
    assert.deepEqual(office.calls.map(({ inputs }) => inputs.assemble_office_plugin), [undefined, true, undefined, undefined]);
    assert.equal(office.calls.at(-1).inputs.companion_version, '1.0.2');
    for (const args of [['--workflow', '--generate'], ['--workflow', '--platform', 'linux']]) {
      const partial = run([...args, '--office-component-version', '1.0.1']);
      assert.ok(partial.calls.every(({ inputs }) => inputs.office_component_version === '1.0.1' && !inputs.assemble_office_plugin));
    }
    assert.equal(run(['--workflow', '--office-component-version', '1.00.1'], false).calls.length, 0);
    assert.equal(run(['--workflow', '--office-component-version', '1.0.1'], false, { RELEASE_DRAFT: 'false' }).calls.length, 0);
    const joint = run(['--workflow', '--platform', 'all', '--publish-npm', '--computer-use-commit', 'c'.repeat(40), '--companion-repository', 'example/private']);
    assert.equal(joint.calls.length, 5);
    const packageInputs = joint.calls.at(-1).inputs;
    assert.equal(packageInputs.publish_npm, true);
    assert.equal(packageInputs.release_kind, 'formal');
    assert.equal(packageInputs.source_commit, 'a'.repeat(40));
    assert.equal(packageInputs.companion_commit, 'c'.repeat(40));
    assert.equal(packageInputs.companion_version, undefined);
    assert.equal(packageInputs.npm_tag, 'latest');
    assert.deepEqual(JSON.parse(packageInputs.platform_runs).map(run => run.runId), [1, 2, 3, 4]);
    assert.equal(joint.document.npmRun.runId, 5);
    const single = run(['--workflow', '--platform', 'linux']);
    assert.equal(single.calls.length, 1);
    const development = run(['--workflow', '--platform', 'linux', '--release-version', '1.7.17192']);
    assert.equal(development.calls.length, 1);
    const conflict = run(['--workflow', '--platform', 'all', '--release-kind', 'development'], false);
    assert.equal(conflict.calls.length, 0);
    const invalidJoint = run(['--workflow', '--platform', 'linux', '--publish-npm'], false);
    assert.equal(invalidJoint.calls.length, 0);
    const testing = run(['--workflow', '--release-version', '1.7.0-ci1232.20261103120000', '--publish-npm', '--npm-tag', 'ci1232', '--computer-use-commit', 'c'.repeat(40), '--companion-repository', 'example/private', '--companion-version', '0.4.0-ci1232.17']);
    assert.equal(testing.calls.at(-1).inputs.npm_tag, 'ci1232');
    assert.deepEqual(testing.calls.map(({ inputs }) => inputs.release_version), Array(5).fill('1.7.0-ci1232.20261103120000'));
    assert.deepEqual(testing.calls.map(({ inputs }) => inputs.companion_version), [undefined, undefined, undefined, '0.4.0-ci1232.17', '0.4.0-ci1232.17']);
    assert.equal(run(['--workflow', '--companion-version', '0.4.0'], false).calls.length, 0);
    for (const args of [['--workflow', '--platform', 'linux', '--generate'], ['--workflow', '--platform', 'linux', '--delivery-profile', 'customer']]) {
      const skipped = run(args);
      assert.equal(skipped.calls.length, 1);
      assert.equal(skipped.document.npmRun, undefined);
    }
    const pinned = run(['--workflow', '--platform', 'linux'], true, { RELEASE_WORKFLOW_COMMIT: 'b'.repeat(40) });
    assert.equal(pinned.calls[0].ref, 'build-request-request-1');
    assert.match(fs.readFileSync(path.join(root, 'tags.log'), 'utf8'), /refs\/tags\/build-request-request-1/);
    const moved = run(['--workflow', '--platform', 'linux'], false, { RELEASE_WORKFLOW_COMMIT: 'c'.repeat(40) });
    assert.equal(moved.calls.length, 0);
    const preview = run(['--workflow', '--platform', 'linux', '--dry-run'], true, { RELEASE_WORKFLOW_COMMIT: 'b'.repeat(40) });
    assert.equal(preview.calls.length, 0);
    assert.equal(fs.readFileSync(path.join(root, 'tags.log'), 'utf8'), '');
    const all = run(['--dispatch', '--platform', 'linux', '--bundle-codex-runtime', '1']);
    assert.equal(all.calls.length, 3);
    assert.ok(all.calls.every(call => call.inputs.bundle_codex_runtime === '1'));
    // The phone apps join a full default release, and never decide whether the desktop release starts.
    fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
    fs.writeFileSync(path.join(root, '.github/workflows/build-mobile.yml'), '');
    const withApps = run(['--workflow', '--platform', 'all', '--release-version', '1.7.0-ci1232.20261103120000']);
    assert.equal(withApps.calls.length, 4);
    assert.deepEqual(withApps.calls.at(-1), { ref: 'develop', inputs: {
      source_commit: 'a'.repeat(40), app_version: '1.7.0', platform: 'all', release_version: '1.7.0-ci1232.20261103120000', portal_request_id: 'request-1',
    } });
    assert.deepEqual(withApps.document.runs.map(item => item.runId), [1, 2, 3]);
    assert.equal(withApps.document.mobileRun.runId, 6);
    const offline = run(['--workflow', '--platform', 'all'], true, { MOCK_MOBILE_FAILURE: '1' });
    assert.equal(offline.document.runs.length, 3);
    assert.equal(offline.document.mobileRun, undefined);
    for (const [args, overrides] of [[['--platform', 'macos'], {}], [['--generate'], {}], [['--delivery-profile', 'customer'], {}], [[], brand]]) {
      assert.equal(run(['--workflow', ...args], true, overrides).document.mobileRun, undefined);
    }
    // An explicit choice replaces that default for any platform and brand.
    const wanted = { ...brand, ZL_BUILD_MOBILE: '1' };
    const chosen = run(['--workflow', '--platform', 'macos'], true, wanted);
    assert.equal(chosen.calls.length, 2);
    assert.equal(chosen.calls.at(-1).inputs.platform, 'all');
    assert.equal(chosen.document.mobileRun.runId, 6);
    assert.equal(run(['--workflow', '--platform', 'all'], true, { ZL_BUILD_MOBILE: '0' }).document.mobileRun, undefined);
    // A requested build that did not start is reported, after the desktop installers and packages were dispatched.
    const missing = run(['--workflow', '--platform', 'all', '--publish-npm', '--computer-use-commit', 'c'.repeat(40), '--companion-repository', 'example/private'], false, { ...wanted, MOCK_MOBILE_FAILURE: '1' });
    assert.equal(missing.document.runs.length, 4);
    assert.equal(missing.document.npmRun.runId, 5);
    assert.equal(missing.document.mobileRun, undefined);
    for (const [args, overrides] of [[['--generate'], {}], [['--delivery-profile', 'customer'], {}], [[], { RELEASE_DRAFT: 'false' }], [[], { ZL_BUILD_MOBILE: 'yes' }]]) {
      assert.equal(run(['--workflow', ...args], false, { ...wanted, ...overrides }).calls.length, 0);
    }
    fs.rmSync(path.join(root, '.github'), { recursive: true });
    fs.mkdirSync(path.join(root, '.zhanlu'), { recursive: true });
    fs.writeFileSync(path.join(root, '.zhanlu/release-delivery.json'), JSON.stringify({
      releaseVersion: '1.6.4', sourceRef: 'develop', deliveryProfile: 'default', assetsRepository: 'example/build', brandName: brand.ZL_BRAND_REQUEST, brandAssetPrefix: brand.ZL_BRAND_ASSET_PREFIX,
    }));
    assert.equal(run(['--workflow'], true, brand).calls.length, 3);
    for (const override of [{ ZL_BRAND_REQUEST: '' }, { ZL_BRAND_REQUEST: 'Different' }, { ZL_BRAND_REQUEST: 'MoMA Code', ZL_BRAND_ASSET_PREFIX: 'Other' }]) {
      assert.equal(run(['--workflow'], false, override).calls.length, 0);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
