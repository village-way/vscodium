// zhanlu_change - new file
/*
 * Exercise credential isolation, authenticated archives and workflow publication boundaries.
 */

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterEach, test } from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const roots = [];
const temporary = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-security-')); roots.push(dir); return dir; };
afterEach(() => roots.splice(0).forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));
const canary = 'fake-security-canary-token-never-a-real-secret';
// The platform workflows live only in the public build entry; this repository owns the scripts they call.
const publicEntry = fs.existsSync(path.join(root, 'fetch_source.sh'));
function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', ...options, env: { ...process.env, ...options.env } });
}
function cryptoFixture() {
  const cwd = temporary();
  fs.writeFileSync(path.join(cwd, 'source'), `private source ${canary}\n`.repeat(10000));
  const env = { SOURCE_ARTIFACT_KEY: randomBytes(32).toString('hex'), GITHUB_REPOSITORY: 'example/build', GITHUB_RUN_ID: '123' };
  const invoke = (mode, input = 'source', output = 'encrypted', overrides = {}) => run(process.execPath,
    [path.join(root, 'scripts/source-artifact.mjs'), mode, input, output], { cwd, env: { ...env, ...overrides } });
  return { cwd, env, invoke };
}
test('round trips a source archive without exposing plaintext in ciphertext', () => {
  const { cwd, invoke } = cryptoFixture();
  assert.equal(invoke('encrypt').status, 0);
  assert.equal(fs.readFileSync(path.join(cwd, 'encrypted')).includes(Buffer.from(canary)), false);
  assert.equal(invoke('decrypt', 'encrypted', 'restored').status, 0);
  assert.deepEqual(fs.readFileSync(path.join(cwd, 'restored')), fs.readFileSync(path.join(cwd, 'source')));
});
for (const scenario of ['missing key', 'wrong key', 'different run', 'tampering', 'plaintext']) {
  test(`fails closed for ${scenario} without leaving decrypted output`, () => {
    const { cwd, invoke } = cryptoFixture();
    assert.equal(invoke('encrypt').status, 0);
    const overrides = scenario === 'missing key' ? { SOURCE_ARTIFACT_KEY: '' }
      : scenario === 'wrong key' ? { SOURCE_ARTIFACT_KEY: randomBytes(32).toString('hex') }
      : scenario === 'different run' ? { GITHUB_RUN_ID: '456' } : {};
    if (scenario === 'tampering') {
      const bytes = fs.readFileSync(path.join(cwd, 'encrypted')); bytes[45] ^= 1;
      fs.writeFileSync(path.join(cwd, 'encrypted'), bytes);
    }
    const result = invoke('decrypt', scenario === 'plaintext' ? 'source' : 'encrypted', 'restored', overrides);
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(path.join(cwd, 'restored')), false);
    assert.equal(fs.readdirSync(cwd).some(name => name.endsWith('.partial')), false);
    assert.equal((result.stdout + result.stderr).includes(canary), false);
  });
}
test('Git receives ephemeral credentials only for the exact HTTPS host', () => {
  const cwd = temporary();
  const script = path.join(root, 'scripts/secure-git.sh').replaceAll('\\', '/');
  const env = { HOME: cwd, XDG_CONFIG_HOME: cwd, ZHANLU_GITHUB_TOKEN: canary };
  for (const [protocol, host, allowed] of [['https', 'github.com', true], ['http', 'github.com', false], ['https', 'github.com.evil.test', false]]) {
    const result = run('bash', ['-c', 'source "$1"; secure_git credential fill', 'test', script],
      { cwd, env, input: `protocol=${protocol}\nhost=${host}\n\n` });
    assert.equal(result.status === 0, allowed);
    assert.equal(result.stdout.includes(canary), allowed);
    assert.equal(result.stderr.includes(canary), false);
  }
});
test('Git does not persist credentials through a configured store helper', () => {
  const cwd = temporary();
  const env = { HOME: cwd, XDG_CONFIG_HOME: cwd, ZHANLU_GITHUB_TOKEN: canary };
  run('git', ['config', '--global', 'credential.helper', 'store'], { cwd, env });
  const result = run('bash', ['-c', 'source "$1"; secure_git credential approve', 'test', path.join(root, 'scripts/secure-git.sh').replaceAll('\\', '/')],
    { cwd, env, input: `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${canary}\n\n` });
  assert.equal(result.status, 0);
  assert.equal(fs.existsSync(path.join(cwd, '.git-credentials')), false);
  assert.equal(fs.readFileSync(path.join(cwd, '.gitconfig'), 'utf8').includes(canary), false);
});
test('Git runs without inherited trace switches that would log HTTP traffic', { skip: process.platform === 'win32' }, () => {
  const cwd = temporary();
  const bin = path.join(cwd, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), '#!/usr/bin/env bash\nenv | grep -E "^GIT_(TRACE|CURL)" || true\n', { mode: 0o755 });
  const traced = Object.fromEntries(['GIT_TRACE', 'GIT_TRACE_CURL', 'GIT_CURL_VERBOSE', 'GIT_TRACE_PACKET', 'GIT_TRACE2_EVENT'].map(name => [name, '1']));
  const result = run('bash', ['-c', 'source "$1"; secure_git version', 'test', path.join(root, 'scripts/secure-git.sh')],
    { cwd, env: { ...traced, GIT_TRACE_REDACT: '0', PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '');
});
test('rejects credential-bearing and ambiguous repository URLs without echoing them', () => {
  for (const url of [`https://${canary}@github.com/example/repo.git`, `https://github.com/example/repo?token=${canary}`, `https://github.com/example/repo\n${canary}`]) {
    const result = run('bash', ['-c', 'source "$1"; validate_source_url "$SOURCE_URL_FIXTURE"', 'test', path.join(root, 'scripts/secure-git.sh').replaceAll('\\', '/')], { env: { SOURCE_URL_FIXTURE: url } });
    assert.notEqual(result.status, 0);
    assert.equal((result.stdout + result.stderr).includes(canary), false);
  }
});
test('every source artifact upload is ciphertext and every consumer authenticates before use', { skip: !publicEntry }, () => {
  let producers = 0, consumers = 0;
  for (const file of fs.readdirSync(path.join(root, '.github/workflows')).filter(name => name.endsWith('.yml'))) {
    const source = fs.readFileSync(path.join(root, '.github/workflows', file), 'utf8').replaceAll('\r\n', '\n');
    const steps = source.split(/\n      - /);
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index];
      if (/uses: actions\/upload-artifact@/.test(step) && /\n          name: vscode\s*\n/.test(step)) {
        producers++;
        assert.match(step, /path: \.\/vscode\.tar\.gz\.enc\b/);
        assert.match(steps[index - 1], /source-artifact\.mjs encrypt/);
        assert.doesNotMatch(steps[index - 1], /echo "vscode\/\.git"/);
      }
      if (/uses: actions\/download-artifact@/.test(step) && /\n          name: vscode\s*\n/.test(step)) {
        consumers++;
        assert.match(steps[index + 1], /source-artifact\.mjs decrypt/);
        const downloadCondition = step.match(/\n        if: (.+)/)?.[1];
        const decryptCondition = steps[index + 1].match(/\n        if: (.+)/)?.[1];
        if (downloadCondition?.includes("env.PRIVATE_SOURCE_REPOSITORY == ''")) {
          assert.equal(downloadCondition, `(${decryptCondition}) && env.PRIVATE_SOURCE_REPOSITORY == ''`);
          assert.match(steps[index - 1], /name: Download private compile intermediate/);
          assert.equal(steps[index - 1].match(/\n        if: (.+)/)?.[1], `(${decryptCondition}) && env.PRIVATE_SOURCE_REPOSITORY != ''`);
        } else {
          assert.equal(downloadCondition, decryptCondition);
        }
      }
      if (/uses: actions\/checkout@/.test(step)) assert.match(step, /persist-credentials: false/);
      if (/uses: actions-rust-lang\/setup-rust-toolchain@/.test(step)) assert.match(step, /cache: false/);
    }
    assert.doesNotMatch(source, /run: \.\/(?:prepare_src|upload_sourcemaps)\.sh/);
  }
  // Stable builds use private storage only; legacy insider transport remains authenticated.
  assert.equal(producers, 2);
  assert.equal(consumers, 4);
});
test('real archive recipe excludes nested credentials and Git metadata', { skip: !publicEntry }, () => {
  const cwd = temporary();
  for (const name of ['vscode/src/source.ts', 'vscode/.env', 'vscode/.git/config', 'vscode/.build/extensions/node_modules/pkg/.env', 'vscode/.build/extensions/node_modules/pkg/index.js']) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), name.endsWith('.js') || name.endsWith('.ts') ? 'source' : canary);
  }
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/stable-linux.yml'), 'utf8').replaceAll('\r\n', '\n');
  const block = workflow.split('      - name: Compress vscode artifact\n')[1].split('\n      - name:')[0];
  const script = block.split('        run: |\n')[1].split('\n        if:')[0].replace(/^          /gm, '').replaceAll('scripts/source-artifact.mjs', JSON.stringify(path.join(root, 'scripts/source-artifact.mjs').replaceAll('\\', '/')));
  fs.writeFileSync(path.join(cwd, 'vscode/.npmrc'), 'target=42.4.1\nruntime=electron\n');
  fs.mkdirSync(path.join(cwd, 'vscode/remote'));
  fs.writeFileSync(path.join(cwd, 'vscode/remote/.npmrc'), 'target=24.15.0\nruntime=node\n');
  fs.writeFileSync(path.join(cwd, 'vscode/public-ca.pem'), rootCertificates[0]);
  fs.writeFileSync(path.join(cwd, 'vscode/private.pem'), `-----BEGIN PRIVATE KEY-----\n${canary}\n-----END PRIVATE KEY-----`);
  fs.writeFileSync(path.join(cwd, 'vscode/mixed.pem'), rootCertificates[0] + canary);
  fs.writeFileSync(path.join(cwd, 'vscode/.build/extensions/node_modules/pkg/cert.pem'), rootCertificates[0]);
  const env = { SOURCE_ARTIFACT_KEY: randomBytes(32).toString('hex') };
  const result = run('bash', ['-ec', script], { cwd, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(cwd, 'vscode.tar.gz')), false);
  assert.equal(run(process.execPath, [path.join(root, 'scripts/source-artifact.mjs'), 'decrypt', 'vscode.tar.gz.enc', 'restored.tar.gz'], { cwd, env }).status, 0);
  const listing = run('tar', ['-tzf', 'restored.tar.gz'], { cwd });
  assert.equal(listing.status, 0);
  assert.match(listing.stdout, /src\/source.ts/);
  assert.doesNotMatch(listing.stdout, /\.git\/|\.env/);
  assert.match(listing.stdout, /vscode\/\.npmrc/);
  assert.match(listing.stdout, /vscode\/remote\/\.npmrc/);
  assert.match(listing.stdout, /vscode\/public-ca\.pem/);
  assert.match(listing.stdout, /node_modules\/pkg\/cert\.pem/);
  assert.doesNotMatch(listing.stdout, /private\.pem|mixed\.pem/);
  assert.equal(run('tar', ['-xOzf', 'restored.tar.gz', 'vscode/public-ca.pem'], { cwd }).stdout, rootCertificates[0]);
  assert.equal(run('tar', ['-xOzf', 'restored.tar.gz', 'vscode/remote/.npmrc'], { cwd }).stdout, 'target=24.15.0\nruntime=node\n');
});

test('failed fetch scrubs legacy remotes without writing or logging the canary token', () => {
  const publicEntry = fs.existsSync(path.join(root, 'fetch_source.sh'));
  const cwd = temporary(), home = path.join(cwd, 'home'), bin = path.join(cwd, 'bin');
  fs.mkdirSync(home); fs.mkdirSync(bin);
  fs.cpSync(path.join(root, 'scripts'), path.join(cwd, 'scripts'), { recursive: true });
  const entry = publicEntry ? 'fetch_source.sh' : 'get_repo.sh';
  fs.copyFileSync(path.join(root, entry), path.join(cwd, entry));
  if (!publicEntry) fs.cpSync(path.join(root, 'upstream'), path.join(cwd, 'upstream'), { recursive: true });
  const realGit = run('bash', ['-c', 'command -v git']).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), '#!/usr/bin/env bash\ncase " $* " in *" fetch "*) exit 23 ;; esac\nexec "$REAL_GIT" "$@"\n', { mode: 0o755 });
  const checkout = path.join(cwd, publicEntry ? '.source-repo' : 'vscode');
  fs.mkdirSync(checkout);
  const env = { HOME: home, XDG_CONFIG_HOME: home, CI_BUILD: 'yes', GITHUB_ACTIONS: 'true',
    GITHUB_ENV: '', GITHUB_REPOSITORY: 'example/build', VSCODE_REPO: 'origin', VSCODE_QUALITY: 'stable',
    SOURCE_REPO_URL: 'https://github.com/example/private.git', ZHANLU_GITHUB_TOKEN: canary,
    REAL_GIT: realGit, PATH: `${bin}${path.delimiter}${process.env.PATH}`, SOURCE_FETCH_RETRY_DELAY: '0' };
  assert.equal(run('bash', ['-c', '"$REAL_GIT" init -q', 'test'], { cwd: checkout, env }).status, 0);
  assert.equal(run('bash', ['-c', '"$REAL_GIT" remote add origin "$1"', 'test', `https://${canary}@github.com/example/private.git`], { cwd: checkout, env }).status, 0);
  const result = run('bash', ['-x', entry], { cwd, env });
  assert.notEqual(result.status, 0);
  assert.equal((result.stdout + result.stderr).includes(canary), false);
  assert.equal(fs.readFileSync(path.join(checkout, '.git/config'), 'utf8').includes(canary), false);
  assert.equal(fs.existsSync(path.join(home, '.git-credentials')), false);
});

function subdirSourceFixture(withBrand = false) {
  const cwd = temporary(), home = path.join(cwd, 'home'), source = path.join(cwd, 'origin');
  fs.mkdirSync(home);
  fs.cpSync(path.join(root, 'scripts'), path.join(cwd, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(root, 'fetch_source.sh'), path.join(cwd, 'fetch_source.sh'));
  for (const [name, content] of [['product.json', '{}\n'], ['kernel/README.md', 'kernel\n'],
    ['packaging/get_repo.sh', 'echo packaged\n'], ['packaging/.nvmrc', '24\n'], ['packaging/upstream/stable.json', '{"tag":"1.0.0"}\n']]) {
    fs.mkdirSync(path.dirname(path.join(source, name)), { recursive: true });
    fs.writeFileSync(path.join(source, name), content);
  }
  if (withBrand) {
    fs.mkdirSync(path.join(source, 'packaging/scripts'));
    fs.writeFileSync(path.join(source, 'packaging/scripts/desktop-brand.mjs'), 'if (process.argv[2] !== "prefix") process.exit(1);');
  }
  const git = (args, options = {}) => run('git', args, { cwd: source, env: { HOME: home }, ...options });
  git(['init', '-q']); git(['add', '.']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init']);
  git(['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const commit = git(['rev-parse', 'HEAD']).stdout.trim();
  fs.writeFileSync(path.join(home, '.gitconfig'), `[url "${pathToFileURL(source).href}"]\n\tinsteadOf = https://github.com/example/core\n`);
  const githubEnv = path.join(cwd, 'github-env');
  const invoke = (env = {}) => {
    fs.writeFileSync(githubEnv, '');
    return run('bash', ['fetch_source.sh'], { cwd, env: { HOME: home, XDG_CONFIG_HOME: home, CI_BUILD: 'yes',
      GITHUB_ACTIONS: 'true', GITHUB_ENV: githubEnv, GITHUB_REPOSITORY: 'example/build', ASSETS_REPOSITORY: 'example/build',
      SOURCE_REPO_URL: 'https://github.com/example/core', SOURCE_BRANCH: 'main', SOURCE_COMMIT: commit,
      SOURCE_SUBDIR: 'packaging', ZHANLU_CORE_REF: '', ...env } });
  };
  return { cwd, commit, githubEnv, invoke };
}

test('subdirectory source layout copies the build tree and reuses the fetched commit for the kernel', { skip: !publicEntry }, () => {
  const { cwd, commit, githubEnv, invoke } = subdirSourceFixture();
  const result = invoke();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(cwd, 'get_repo.sh'), 'utf8'), 'echo packaged\n');
  assert.equal(fs.readFileSync(path.join(cwd, '.nvmrc'), 'utf8'), '24\n');
  assert.equal(fs.readFileSync(path.join(cwd, 'upstream/stable.json'), 'utf8'), '{"tag":"1.0.0"}\n');
  const checkout = path.join(cwd, '.source-repo');
  assert.equal(fs.existsSync(path.join(checkout, 'kernel')), false, 'sparse checkout must only materialize the build tree');
  assert.equal(run('git', ['-C', checkout, 'cat-file', '-e', `${commit}:kernel/README.md`]).status, 0, 'kernel objects stay available for archiving');
  const exported = fs.readFileSync(githubEnv, 'utf8');
  assert.match(exported, new RegExp(`^ZHANLU_CORE_GIT_DIR=.*\\.source-repo$`, 'm'));
  assert.match(exported, new RegExp(`^ZHANLU_CORE_REF=${commit}$`, 'm'));
});

test('branded artifacts require pinned source support and use the exact UTF-8 name digest', { skip: !publicEntry }, () => {
  const env = { ZL_BRAND_REQUEST: '示例 IDE' };
  assert.notEqual(subdirSourceFixture().invoke(env).status, 0);
  const { invoke, githubEnv } = subdirSourceFixture(true);
  const result = invoke(env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const hash = createHash('sha256').update(env.ZL_BRAND_REQUEST).digest('hex');
  assert.ok(fs.readFileSync(githubEnv, 'utf8').includes('ZL_BRAND_SUFFIX=-' + hash));

  const withPrefix = subdirSourceFixture(true);
  const prefixEnv = { ZL_BRAND_REQUEST: 'MoMA Code', ZL_BRAND_ASSET_PREFIX: 'MoMA' };
  const prefixResult = withPrefix.invoke(prefixEnv);
  assert.equal(prefixResult.status, 0, prefixResult.stdout + prefixResult.stderr);
  const prefixHash = createHash('sha256').update('MoMA Code\0MoMA').digest('hex');
  assert.ok(fs.readFileSync(withPrefix.githubEnv, 'utf8').includes('ZL_BRAND_SUFFIX=-' + prefixHash));
});

test('source fetch retries a transient failure and gives up after four attempts', { skip: !publicEntry }, () => {
  const { cwd, invoke } = subdirSourceFixture();
  const bin = path.join(cwd, 'bin'), attempts = path.join(cwd, 'fetch-attempts');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), '#!/usr/bin/env bash\ncase " $* " in *" fetch "*) echo x >> "$FETCH_ATTEMPTS"; [[ $(wc -l < "$FETCH_ATTEMPTS") -gt $FETCH_FAILURES ]] || exit 128 ;; esac\nexec "$REAL_GIT" "$@"\n', { mode: 0o755 });
  const env = failures => ({ FETCH_ATTEMPTS: attempts, FETCH_FAILURES: String(failures), SOURCE_FETCH_RETRY_DELAY: '0', SOURCE_FORCE_CLONE: 'yes',
    REAL_GIT: run('bash', ['-c', 'command -v git']).stdout.trim(), PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  const recovered = invoke(env(2));
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.match(recovered.stderr, /Fetch attempt 2 failed; retrying/);
  fs.rmSync(attempts);
  assert.notEqual(invoke(env(9)).status, 0);
  assert.equal(fs.readFileSync(attempts, 'utf8').split('\n').filter(Boolean).length, 4);
  assert.notEqual(invoke({ SOURCE_FETCH_RETRY_DELAY: '1; id' }).status, 0);
});

test('subdirectory source layout accepts only kernel refs naming the same source', { skip: !publicEntry }, () => {
  const { commit, invoke } = subdirSourceFixture();
  for (const ref of ['main', commit]) {
    const result = invoke({ ZHANLU_CORE_REF: ref });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  const conflicting = invoke({ ZHANLU_CORE_REF: 'develop' });
  assert.notEqual(conflicting.status, 0);
  assert.match(conflicting.stderr, /builds both from one commit/);
  for (const subdir of ['../packaging', '/packaging', 'packaging/../..', 'missing']) {
    assert.notEqual(invoke({ SOURCE_SUBDIR: subdir }).status, 0, subdir);
  }
});

if (fs.existsSync(path.join(root, 'prepare_src.sh'))) test('source release entrypoints and mixed binary/source publication fail before network access', () => {
  const cwd = temporary();
  for (const entry of ['prepare_src.sh', 'upload_sourcemaps.sh']) {
    assert.notEqual(run('bash', [path.join(root, entry)], { cwd }).status, 0);
  }
  fs.mkdirSync(path.join(cwd, 'assets'));
  fs.writeFileSync(path.join(cwd, 'assets', 'App-1-src.tar.gz'), 'private source');
  fs.writeFileSync(path.join(cwd, 'assets', 'App-1.zip'), 'binary');
  const result = run('bash', ['-x', path.join(root, 'release.sh')], { cwd,
    env: { GITHUB_TOKEN: canary, APP_NAME: 'App', RELEASE_VERSION: '1', ALLOW_SOURCE_ONLY_RELEASE: 'yes' } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /source or credential assets cannot be published/);
  assert.equal((result.stdout + result.stderr).includes(canary), false);
});


test('a failed platform dispatch still dispatches the remaining platforms and fails the trigger', { skip: !publicEntry || process.platform === 'win32' }, () => {
  const cwd = temporary(), bin = path.join(cwd, 'bin'), calls = path.join(cwd, 'dispatches');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), '#!/usr/bin/env bash\ncat >/dev/null\necho "$2" >> "$DISPATCH_LOG"\ncase "$2" in *stable-linux.yml*) exit 1 ;; esac\necho \'{"workflow_run_id":7,"html_url":"https://example.invalid/run/7"}\'\n', { mode: 0o755 });
  const result = run('bash', ['-c', 'source "$1" --workflow --output json --request-id req-1; REPO=example/build; WORKFLOW_REF=develop; trigger_workflow', 'test',
    path.join(root, 'scripts/trigger-stable-release.sh')], { cwd, env: { DISPATCH_LOG: calls, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.notEqual(result.status, 0);
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => line.split('/').at(-2)), ['stable-macos.yml', 'stable-linux.yml', 'stable-windows.yml']);
  const summary = JSON.parse(result.stdout.split('\n').find(line => line.startsWith('{"')));
  assert.deepEqual(summary.runs.map(item => item.workflow), ['stable-macos.yml', 'stable-windows.yml']);
  assert.match(result.stdout, /未确认触发: stable-linux\.yml/);
});
test('source tokens use pinned read-only repository scope without a long-lived fallback', { skip: !publicEntry }, () => {
  let tokenJobs = 0;
  for (const file of fs.readdirSync(path.join(root, '.github/workflows')).filter(name => name.endsWith('.yml'))) {
    const source = fs.readFileSync(path.join(root, '.github/workflows', file), 'utf8').replaceAll('\r\n', '\n');
    assert.doesNotMatch(source, /secrets\.ZHANLU_GITHUB_TOKEN/);
    const sharedInputs = source.match(/with: &source-read-inputs\n((?:          .+\n)+)/)?.[1];
    for (const step of source.split(/\n      - /).filter(step => /id: source-token\n/.test(step))) {
      tokenJobs++;
      assert.match(step, /uses: actions\/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1\b/);
      const inputs = step.includes('with: *source-read-inputs') ? sharedInputs : step;
      assert.ok(inputs);
      assert.match(inputs, /client-id: \$\{\{ vars\.SOURCE_APP_CLIENT_ID \}\}/);
      assert.doesNotMatch(inputs, /\bapp-id:/);
      assert.match(inputs, /permission-contents: read/);
      assert.match(inputs, /repositories: \$\{\{ vars\.SOURCE_APP_REPOSITORIES \|\| '__missing_source_repository_configuration__' \}\}/);
      assert.match(inputs, /private-key: \$\{\{ secrets\.SOURCE_APP_PRIVATE_KEY \}\}/);
      assert.doesNotMatch(inputs, /permission-[\w-]+: write/);
    }
  }
  assert.ok(tokenJobs > 0);
});

test('release Git authentication prefers the portal push token and preserves API credentials', () => {
  for (const portal of [true, false]) {
    const cwd = temporary();
    fs.cpSync(path.join(root, 'scripts'), path.join(cwd, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(root, 'create-release.sh'), path.join(cwd, 'create-release.sh'));
    fs.writeFileSync(path.join(cwd, 'utils.sh'), `
credential="$(printf 'protocol=https\\nhost=github.com\\n\\n' | secure_git credential fill)"
[[ "$credential" == *"password=$EXPECTED_GIT_TOKEN"* ]] || exit 21
[[ "$GH_TOKEN" == "$EXPECTED_API_TOKEN" ]] || exit 22
exit 0
`);
    const apiToken = 'fake-api-token';
    const result = run('bash', ['-x', 'create-release.sh'], { cwd, env: {
      GITHUB_GIT_TOKEN: portal ? canary : '', GH_TOKEN: apiToken, GITHUB_TOKEN: 'fake-workflow-token',
      EXPECTED_GIT_TOKEN: portal ? canary : apiToken, EXPECTED_API_TOKEN: apiToken,
      HOME: cwd, XDG_CONFIG_HOME: cwd,
    } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal((result.stdout + result.stderr).includes(canary), false);
    assert.equal((result.stdout + result.stderr).includes(apiToken), false);
    assert.equal(fs.existsSync(path.join(cwd, '.git-credentials')), false);
  }
});


test('archive preflight rejects nested npm credentials without echoing their values', () => {
  const cwd = temporary();
  const nested = path.join(cwd, 'vscode/.build/extensions/node_modules/pkg');
  fs.mkdirSync(nested, { recursive: true });
  const env = { SOURCE_ARTIFACT_KEY: randomBytes(32).toString('hex') };
  for (const content of [`//registry.npmjs.org/:_authToken=${canary}`, `registry=https://${canary}@example.test/`, `_password=${canary}`]) {
    fs.writeFileSync(path.join(nested, '.npmrc'), content);
    const result = run(process.execPath, [path.join(root, 'scripts/source-artifact.mjs'), 'check', 'vscode'], { cwd, env });
    assert.notEqual(result.status, 0);
    assert.equal((result.stdout + result.stderr).includes(canary), false);
  }
});


test('restored source applies patches locally and restores job configuration without importing history', () => {
  const cwd = temporary();
  fs.mkdirSync(path.join(cwd, 'vscode/build'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'vscode/build/input'), 'before\n');
  fs.writeFileSync(path.join(cwd, 'change.patch'), 'diff --git a/build/input b/build/input\n--- a/build/input\n+++ b/build/input\n@@ -1 +1 @@\n-before\n+after\n');
  assert.equal(run('git', ['init', '-q'], { cwd }).status, 0);
  fs.writeFileSync(path.join(cwd, '.env'), `RUNTIME_SETTING=${canary}\n`);
  for (const relative of ['zhanlu-agent/packages/agent-core', '.build/zhanlu-agent-resources']) {
    const resource = path.join(cwd, 'vscode', relative);
    fs.mkdirSync(resource, { recursive: true });
    fs.writeFileSync(path.join(resource, 'agent-resources-manifest.json'), '{}');
  }
  const result = run('bash', [path.join(root, 'scripts/prepare-restored-source.sh'), 'vscode'], { cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((result.stdout + result.stderr).includes(canary), false);
  const source = path.join(cwd, 'vscode');
  assert.equal(run('git', ['config', '--local', 'pull.rebase', 'merges'], { cwd: source }).status, 0);
  assert.notEqual(run('git', ['config', '--local', '--get', 'pull.rebase'], { cwd }).status, 0);
  assert.equal(run('git', ['apply', '../change.patch'], { cwd: source }).status, 0);
  assert.equal(fs.readFileSync(path.join(source, 'build/input'), 'utf8'), 'after\n');
  assert.equal(run('git', ['remote'], { cwd: source }).stdout, '');
  assert.notEqual(run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: source }).status, 0);
  assert.equal(fs.readFileSync(path.join(source, '.git/config'), 'utf8').includes(canary), false);
  for (const relative of ['zhanlu-agent/packages/agent-core', '.build/zhanlu-agent-resources']) {
    assert.equal(fs.readFileSync(path.join(source, relative, '.env'), 'utf8'), `RUNTIME_SETTING=${canary}\n`);
  }
});


test('Windows toolchain setup waits for installation and rejects unsuccessful or incomplete installs', { skip: process.platform !== 'win32' || !publicEntry }, () => {
  for (const workflow of ['stable-windows.yml', 'insider-windows.yml']) {
    const contents = fs.readFileSync(path.join(root, '.github/workflows', workflow), 'utf8').replaceAll('\r\n', '\n');
    const step = contents.split('      - name: Install Visual Studio 2022 C++ build tools\n')[1].split('      # zhanlu_change end')[0];
    const setup = step.split('        run: |\n')[1].replace(/^          /gm, '');
    for (const [exitCode, complete, success] of [[0, true, true], [3010, true, true], [1, true, false], [0, false, false]]) {
      const cwd = temporary();
      const output = path.join(cwd, 'github-env');
      const fixture = `
$env:GITHUB_ENV = '${output.replaceAll("'", "''")}'
$script:installationCompleted = $false
function Test-Path { param($Path) return ($script:installationCompleted -and $${complete}) }
function Invoke-WebRequest { param($Uri, $OutFile) }
function Start-Process {
  param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
  if (-not $Wait -or -not $PassThru -or '--wait' -notin $ArgumentList) { throw 'Installer was not awaited' }
  $script:installationCompleted = $true
  return [pscustomobject]@{ ExitCode = ${exitCode} }
}
${setup}
`;
      fs.writeFileSync(path.join(cwd, 'setup.ps1'), fixture);
      const result = run('pwsh', ['-NoProfile', '-File', path.join(cwd, 'setup.ps1')], { cwd });
      assert.equal(result.status === 0, success, result.stdout + result.stderr);
      assert.equal(fs.existsSync(output), success);
      if (success) assert.match(fs.readFileSync(output, 'utf8'), /vs2022_install=.*BuildTools/);
    }
  }
});

test('delivery artifact preserves nested runtime configuration only inside authenticated ciphertext', () => {
  const { cwd, env, invoke } = cryptoFixture();
  fs.mkdirSync(path.join(cwd, 'assets/nested'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'assets/nested/.env'), `RUNTIME_TOKEN=${canary}\n`);
  fs.writeFileSync(path.join(cwd, 'assets/Product with spaces.zip'), 'fake-product-archive');
  const result = run('bash', [path.join(root, 'scripts/protect-delivery-artifact.sh')], { cwd, env });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const ciphertext = fs.readFileSync(path.join(cwd, 'delivery-assets.tar.enc'));
  assert.equal(ciphertext.subarray(0, 8).toString(), 'SRCENC01');
  assert.equal(ciphertext.includes(Buffer.from(canary)), false);
  assert.equal(invoke('decrypt', 'delivery-assets.tar.enc', 'assets.tar').status, 0);
  fs.mkdirSync(path.join(cwd, 'restored-assets'));
  assert.equal(run('tar', ['-xf', 'assets.tar', '-C', 'restored-assets'], { cwd }).status, 0);
  assert.equal(fs.readFileSync(path.join(cwd, 'restored-assets/nested/.env'), 'utf8'), `RUNTIME_TOKEN=${canary}\n`);
  assert.equal(fs.readFileSync(path.join(cwd, 'restored-assets/Product with spaces.zip'), 'utf8'), 'fake-product-archive');
  const rejected = run('bash', [path.join(root, 'scripts/protect-delivery-artifact.sh')], { cwd, env: { ...env, SOURCE_ARTIFACT_KEY: '' } });
  assert.notEqual(rejected.status, 0);
  assert.equal(fs.existsSync(path.join(cwd, 'delivery-assets.tar.enc')), false);
  assert.equal((result.stdout + result.stderr + rejected.stdout + rejected.stderr).includes(canary), false);
});

test('draft release delivery never duplicates plaintext assets into workflow artifacts', () => {
  for (const name of fs.readdirSync(path.join(root, '.github/workflows')).filter(name => /^(stable|insider)-(linux|macos|windows)\.yml$/.test(name))) {
    const workflow = fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8').replaceAll('\r\n', '\n');
    const blocks = workflow.split(/(?=      - name: Encrypt delivery artifact)/).slice(1);
    assert.ok(blocks.length > 0, name);
    for (const section of blocks) {
      const block = section.split(/\n(?:  [\w-]+:|      - name: (?!Upload assets))/)[0];
      assert.match(block, /run: bash scripts\/protect-delivery-artifact.sh/);
      assert.match(block, /path: delivery-assets\.tar\.enc/);
      assert.match(block, /if-no-files-found: error/);
      const conditions = [...block.matchAll(/^        if: (.+?)(?: #.*)?$/gm)].map(match => match[1]);
      assert.equal(conditions.length, 2, name);
      assert.equal(conditions[0], conditions[1]);
      const evaluate = (deploy, generate) => Function('env', 'github', `return ${conditions[0]}`)(
        { SHOULD_DEPLOY: deploy, SHOULD_BUILD: 'yes', DISABLED: 'no' }, { event: { inputs: { generate_assets: generate } } });
      assert.equal(evaluate('yes', 'true'), false, 'release files stay in release even if generate is also selected');
      assert.equal(evaluate('no', 'false'), false);
      assert.equal(evaluate('no', 'true'), true);
    }
    assert.doesNotMatch(workflow, /path: assets\//);
    if (name.endsWith('windows.yml')) {
      const guard = workflow.split('      - name: Require private signing artifacts\n')[1].split('      # zhanlu_change end')[0];
      const script = guard.split('        run: |\n')[1].split('        if:')[0].replace(/^          /gm, '');
      assert.notEqual(run('bash', ['-c', script], { env: { REPOSITORY_IS_PRIVATE: 'false' } }).status, 0);
      assert.equal(run('bash', ['-c', script], { env: { REPOSITORY_IS_PRIVATE: 'true' } }).status, 0);
    }
  }
});

// The platform workflows are the only copy of the build entry, so their shape is asserted here
// instead of in the private repository's shell integration tests.
const platformWorkflow = (quality, platform) =>
  fs.readFileSync(path.join(root, '.github/workflows', `${quality}-${platform}.yml`), 'utf8').replaceAll('\r\n', '\n');

test('every platform job builds Agent resources from the current source name', { skip: !publicEntry }, () => {
  for (const quality of ['stable', 'insider']) {
    for (const platform of ['linux', 'macos', 'windows']) {
      const workflow = platformWorkflow(quality, platform);
      const label = `${quality}-${platform}`;
      assert.match(workflow, /build_zhanlu_agent_resources\.sh/, label);
      assert.doesNotMatch(workflow, /get_zhanlu\.sh|get_zhanlu_loc\.sh/, label);
      assert.doesNotMatch(workflow, /legacy extension|zhanlu_vs_ref|ZHANLU_VS_REF|LEGACY_EXT_/, label);
      assert.match(workflow, /get_zhanlu_remote_exts\.sh/, label);
      assert.doesNotMatch(workflow, /npm install -g pnpm/, label);
    }
  }
});

test('stable Linux keeps native Bridge preparation and Bun in the packaging job', { skip: !publicEntry }, () => {
  const workflow = platformWorkflow('stable', 'linux');
  assert.match(workflow, /^  prepare_responses_bridge:$/m);
  assert.match(workflow, /runner: ubuntu-24\.04-arm/);
  assert.match(workflow, /echo "ZHANLU_RESPONSES_BRIDGE_BIN_ROOT=\$GITHUB_WORKSPACE\/zhanlu-responses-bridge" >> "\$GITHUB_ENV"/);
  const desktop = workflow.split(/^  build:$/m)[1].split(/^  [\w-]+:$/m)[0];
  assert.match(desktop, /uses: \.\/\.build-entry\/setup-bun/, 'stable desktop packaging installs Bun');
});

test('Office uploads isolate release credentials from the selected source', { skip: !publicEntry }, () => {
  const components = fs.readFileSync(path.join(root, '.github/workflows/build-platform-components.yml'), 'utf8');
  const [builder, publisher] = components.split(/^  publish:$/m);
  assert.doesNotMatch(builder, /environment:|secrets\.release_token|GH_TOKEN:|contents: write/);
  assert.match(builder, /scripts\/source-artifact\.mjs encrypt/);
  assert.match(publisher, /scripts\/source-artifact\.mjs decrypt/);
  assert.match(publisher, /scripts\/office-release\.py publish/);
  assert.doesNotMatch(publisher, /checkout-build-inputs|build-source|companion-source/);
  const [assembler, pluginPublisher] = platformWorkflow('stable', 'linux').split(/^  office_plugin:$/m)[1].split(/^  publish_office_plugin:$/m);
  assert.doesNotMatch(assembler.split('checkout-build-inputs')[1], /GH_TOKEN:|STRONGER_GITHUB_TOKEN/);
  assert.doesNotMatch(pluginPublisher, /checkout-build-inputs|build-source/);
  for (const platform of ['linux', 'macos', 'windows']) {
    const caller = platformWorkflow('stable', platform).split(/^  platform_components:$/m)[1].split(/^  [\w-]+:$/m)[0];
    assert.match(caller, /source_artifact_key: \$\{\{ secrets\.SOURCE_ARTIFACT_KEY \}\}/);
    assert.match(caller, /release_token: \$\{\{ secrets\.STRONGER_GITHUB_TOKEN \}\}/);
  }
});

test('Office uploads bind both delivery profiles to the selected draft', { skip: !publicEntry }, () => {
  const check = `
import json, os, runpy, sys
draft = runpy.run_path(sys.argv[1])["Draft"]()
metadata = json.loads(sys.argv[2])
def gh(command, *args):
    if command == "view":
        assets = [{"name": "zhanlu-delivery.json"}] if metadata else []
        return json.dumps({"tagName": sys.argv[3], "isDraft": True, "assets": assets})
    assert command == "download" and args == ("--pattern", "zhanlu-delivery.json", "--output", "-")
    return sys.argv[2]
draft.gh = gh
draft.assets()
`;
  for (const profile of ['default', 'guoshu']) {
    const tag = profile === 'guoshu' ? 'guoshu-1.7.2' : '1.7.2';
    const metadata = { releaseVersion: '1.7.2', sourceCommit: 'a'.repeat(40), assetsRepository: 'org/assets', deliveryProfile: profile };
    const verify = (data, ref = 'refs/tags/build-request-req') => spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['-B', '-c', check, path.join(root, 'scripts/office-release.py'), JSON.stringify(data), tag], {
        env: { ...process.env, ZHANLU_DELIVERY_PROFILE: profile, GITHUB_REF: ref, ASSETS_REPOSITORY: 'org/assets',
          RELEASE_VERSION: '1.7.2', SOURCE_COMMIT: metadata.sourceCommit, GITHUB_SHA: 'b'.repeat(40), ZL_OFFICE_COMPONENT_VERSION: '' },
        encoding: 'utf8',
      });
    const accepted = verify(metadata);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(verify(null).stderr, /requires draft delivery metadata/);
    assert.equal(verify(null, 'refs/heads/develop').status, 0);
    assert.match(verify({ ...metadata, sourceCommit: 'b'.repeat(40) }).stderr, /pinned draft Release/);
  }
});

test('stable release inputs expose the optional Codex runtime switch', { skip: !publicEntry }, () => {
  for (const platform of ['linux', 'macos', 'windows']) {
    assert.match(platformWorkflow('stable', platform), /bundle_codex_runtime:/, platform);
  }
  const spearhead = fs.readFileSync(path.join(root, '.github/workflows/stable-spearhead.yml'), 'utf8');
  assert.match(spearhead, /--bundle-codex-runtime "\$\{ZHANLU_BUNDLE_CODEX_RUNTIME\}"/);
});

test('Windows releases ship Inno Setup installers without WiX packages', { skip: !publicEntry }, () => {
  for (const quality of ['stable', 'insider']) {
    const workflow = platformWorkflow(quality, 'windows');
    assert.doesNotMatch(workflow, /\.msi/, quality);
  }
});
