// Verify a pinned release batch before allowing its package publication.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { releaseKind } from './release-kind.mjs';

const workflows = new Set(['stable-macos.yml', 'stable-linux.yml', 'stable-windows.yml', 'build-companion.yml']);
export function validateBatch(context) {
  if (!/^[0-9a-f]{40}$/.test(context.sourceCommit) || !/^[0-9a-f]{40}$/.test(context.workflowCommit) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(context.requestId)) throw new Error('Invalid release identity');
  releaseKind(context.version, context.kind);
  if (context.tag && !((context.tag === 'latest' && releaseKind(context.version, context.kind) === 'formal') ||
      (context.tag === 'ci1232' && /^1\.7\.0-ci1232\.[1-9]\d*$/.test(context.version)))) throw new Error('Invalid joint npm channel');
  const joint = Boolean(context.companionCommit);
  if (joint && !/^[a-f0-9]{40}$/.test(context.companionCommit)) throw new Error('Invalid companion identity');
  if (context.companionVersion) {
    if (!joint || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-ci1232\.[1-9]\d*)?$/.test(context.companionVersion)) {
      throw new Error('Invalid companion package version');
    }
    if ((context.tag === 'latest' && context.companionVersion.includes('-')) ||
        (context.tag === 'ci1232' && !context.companionVersion.includes('-ci1232.'))) {
      throw new Error('Companion version does not match the joint npm channel');
    }
  }
  if (!Array.isArray(context.runs) || !context.runs.length || context.runs.length > (joint ? 4 : 3)) throw new Error('Missing selected platform runs');
  if (joint && (context.runs.length !== 4 || ![...workflows].every(name => context.runs.some(run => run.workflow === name)))) throw new Error('Joint publication requires all platform runs');
  if (new Set(context.runs.map(run => run.workflow)).size !== context.runs.length || new Set(context.runs.map(run => run.runId)).size !== context.runs.length) throw new Error('Duplicate platform runs');
  for (const run of context.runs) if (!workflows.has(run.workflow) || !Number.isSafeInteger(run.runId) || run.runId <= 0) throw new Error('Invalid platform run');
}

export function batchStatus(context, details) {
  for (let index = 0; index < context.runs.length; index++) {
    const expected = context.runs[index];
    const run = details[index];
    const title = `${expected.workflow.replace('.yml', '')} · ${context.version} · ${context.requestId}`;
    if (run.id !== expected.runId || run.repository?.full_name !== context.repository || run.path !== `.github/workflows/${expected.workflow}` || run.event !== 'workflow_dispatch' || run.head_sha !== context.workflowCommit || run.display_title !== title) throw new Error('Platform run does not belong to this release batch');
    if (run.status === 'completed' && run.conclusion !== 'success') throw new Error(`Platform publication failed: ${expected.workflow} (${run.conclusion})`);
  }
  return details.every(run => run.status === 'completed');
}

export function verifyMetadata(context, metadata) {
  if (metadata.releaseVersion !== context.version || metadata.sourceCommit !== context.sourceCommit || metadata.deliveryProfile !== 'default' || metadata.assetsRepository !== context.repository) throw new Error('Release metadata does not match the pinned package source');
}

export async function findRelease(context, api) {
  for (let page = 1; ; page++) {
    const releases = await api(`/releases?per_page=100&page=${page}`);
    const matches = releases.filter(release => release.tag_name === context.version);
    if (matches.length > 1) throw new Error('Ambiguous release version');
    if (matches.length === 1) return matches[0];
    if (releases.length < 100) throw new Error('Release version is missing or inaccessible');
  }
}

// A retry must use the same profile as the selected platform runs, including when the input is omitted.
export async function verifyPlatformProfiles(context, raw, api) {
  const profile = raw ? JSON.parse(raw) : undefined;
  if (raw && (profile?.request?.mode !== 'approved' || profile.request.v !== 1 ||
      profile.source !== context.sourceCommit || !/^[a-f0-9]{64}$/.test(profile.fingerprint))) {
    throw new Error('Invalid publication profile');
  }
  const expected = profile ? ['x64', 'arm64'].map(arch => `profile-${arch}-${profile.fingerprint}`) : [];
  for (const run of context.runs.filter(item => item.workflow.startsWith('stable-'))) {
    const names = new Set();
    for (let page = 1; ; page++) {
      const { artifacts } = await api(`/actions/runs/${run.runId}/artifacts?per_page=100&page=${page}`);
      for (const artifact of artifacts) {
        if (!artifact.name.startsWith('profile-')) continue;
        if (artifact.expired || !artifact.size_in_bytes || !expected.includes(artifact.name)) {
          throw new Error('Platform profile differs from publication request');
        }
        names.add(artifact.name);
      }
      if (artifacts.length < 100) break;
    }
    if (names.size !== expected.length) throw new Error('Platform profile receipts are incomplete');
  }
}

export async function waitForRelease(context, api, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now, timeout = 340 * 60_000 } = {}) {
  validateBatch(context);
  const deadline = now() + timeout;
  while (true) {
    const details = await Promise.all(context.runs.map(run => api(`/actions/runs/${run.runId}`)));
    if (batchStatus(context, details)) break;
    if (now() >= deadline) throw new Error('Timed out waiting for all selected platforms');
    await sleep(60_000);
  }
  const release = await findRelease(context, api);
  const asset = release.assets?.find(asset => asset.name === context.metadataAsset);
  if (!asset) throw new Error('Release delivery metadata is missing');
  verifyMetadata(context, await api(`/releases/assets/${asset.id}`, true));
  if (context.companionCommit) {
    const manifest = release.assets?.find(asset => asset.name === 'manifest.json');
    const document = manifest ? await api(`/releases/assets/${manifest.id}`, true) : undefined;
    const unified = document && ['sourceCommit', 'workflowCommit', 'complete', 'platforms'].some(key => Object.hasOwn(document, key));
    const companion = unified ? manifest : release.assets?.find(asset => asset.name === 'computer-use-delivery.json');
    if (!companion) throw new Error('Companion delivery metadata is missing');
    const metadata = unified ? document : await api(`/releases/assets/${companion.id}`, true);
    const expected = ['darwin-universal', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64'];
    const artifacts = unified && metadata.artifacts && !Array.isArray(metadata.artifacts) ? metadata.artifacts : undefined;
    if (metadata.version !== (context.companionVersion ?? context.version) || metadata.sourceCommit !== context.companionCommit || metadata.workflowCommit !== context.workflowCommit || metadata.complete !== true ||
        !Array.isArray(metadata.platforms) || metadata.platforms.length !== expected.length || !expected.every(name => metadata.platforms.includes(name)) ||
        (unified ? metadata.schemaVersion !== 1 || !artifacts || Object.keys(artifacts).length !== expected.length || expected.some(name => {
          const item = artifacts[name];
          return !item || typeof item.file !== 'string' || !item.file || !Number.isSafeInteger(item.size) || item.size <= 0 || !/^[a-f0-9]{64}$/.test(item.sha256);
        }) : metadata.artifacts?.length !== 5)) {
      throw new Error('Companion delivery does not match the complete pinned batch');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const context = { sourceCommit: env.SOURCE_COMMIT, companionCommit: env.COMPANION_COMMIT, companionVersion: env.COMPANION_VERSION || undefined, tag: env.NPM_TAG, requestId: env.REQUEST_ID, version: env.RELEASE_VERSION, kind: env.RELEASE_KIND, runs: JSON.parse(env.PLATFORM_RUNS || 'null'), repository: env.GITHUB_REPOSITORY, workflowCommit: env.PLATFORM_WORKFLOW_COMMIT || env.GITHUB_SHA, metadataAsset: env.RELEASE_METADATA_ASSET };
  if (!context.metadataAsset) throw new Error('Configure RELEASE_METADATA_ASSET before publishing packages');
  const api = async (route, asset = false) => {
    const response = await fetch(`https://api.github.com/repos/${context.repository}${route}`, { headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: asset ? 'application/octet-stream' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`GitHub release lookup failed (${response.status})`);
    return response.json();
  };
  await waitForRelease(context, api);
  await verifyPlatformProfiles(context, env.ZL_BRAND_REQUEST, api);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `release-kind=${releaseKind(context.version, context.kind)}\n`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `All selected platform runs succeeded for ${context.version}.\n\n` + context.runs.map(run => `- [${run.workflow}](https://github.com/${context.repository}/actions/runs/${run.runId})`).join('\n') + '\n');
}
