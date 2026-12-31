// Only a content digest crosses the public workflow_dispatch boundary.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { RUNNER_TEMP, GITHUB_ENV, PRIVATE_SOURCE_REPOSITORY: repo, ZL_PRIVATE_BRAND_DIGEST: digest } = process.env;
if (!/^[a-f0-9]{64}$/.test(digest ?? '') || process.env.GENERATE_ASSETS !== 'true' ||
    process.env.ZL_BRAND_REQUEST || process.env.ZL_BRAND_ASSET_PREFIX ||
    process.env.PRIVATE_SOURCE_TRANSPORT_VERIFIED !== repo || !repo) {
  throw Error('Missing private artifact inputs');
}
const work = mkdtempSync(join(RUNNER_TEMP, 'brand-'));
const input = join(RUNNER_TEMP, 'desktop-brand.json');
try {
  const git = (...args) => execFileSync('git', args, { cwd: work, maxBuffer: 24 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '--bare', '--quiet');
  git('fetch', '--quiet', '--depth=1', '--no-tags', 'ssh://git@ssh.github.com:443/' + repo + '.git', 'refs/heads/portal-brand/' + digest);
  const bytes = git('show', 'FETCH_HEAD:brand.json');
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error('Private input digest mismatch');
  const { name, prefix, server } = JSON.parse(bytes);
  for (const value of [name, prefix, server]) {
    if (typeof value !== 'string' || /[\x00-\x1f\r\n]/.test(value)) throw Error('Invalid private build value');
  }
  const compactName = name.replaceAll(' ', '');
  for (const value of new Set([name, prefix, server, compactName, compactName.toLowerCase(), server && new URL(server).hostname])) {
    if (value) console.log('::add-mask::' + value.replaceAll('%', '%25'));
  }
  writeFileSync(input, bytes, { mode: 0o600 });
  const env = {
    ZL_PRIVATE_BRAND_FILE: input, ZL_PRIVATE_PRODUCT_NAME: name, ZL_PRIVATE_DEFAULT_SERVER: server,
    ZL_BRAND_REQUEST: name, ZL_BRAND_ASSET_PREFIX: prefix, ZL_BRAND_SUFFIX: '-' + digest,
  };
  appendFileSync(GITHUB_ENV, Object.entries(env).map(([key, value]) => key + '=' + value + '\n').join(''));
} finally {
  rmSync(work, { recursive: true, force: true });
}
