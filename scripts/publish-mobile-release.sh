#!/usr/bin/env bash
# zhanlu_change - new file
# Uploads the installable mobile packages of one run to the draft Release that the desktop installers use.
#
#   publish-mobile-release.sh <directory>
#
# The directory holds one encrypted delivery-assets.tar.enc per platform, each in its own folder.
# A platform whose build failed is absent, and the other one is still published.

set -euo pipefail
set +x
umask 077

fail() {
  echo "Error: $*" >&2
  exit 1
}

downloads="${1:-}"
[[ -d "${downloads}" ]] || fail "Select the downloaded artifacts"
: "${RELEASE_VERSION:?}" "${SOURCE_COMMIT:?}" "${GITHUB_REPOSITORY:?}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# Only the draft that was created for the same source commit may receive these packages.
[[ "$(gh release view "${RELEASE_VERSION}" --repo "${GITHUB_REPOSITORY}" --json isDraft --jq .isDraft)" == true ]] ||
  fail "Release ${RELEASE_VERSION} is not a draft"
gh release download "${RELEASE_VERSION}" --repo "${GITHUB_REPOSITORY}" --pattern zhanlu-delivery.json --dir "${work}"
jq -e --arg version "${RELEASE_VERSION}" --arg commit "${SOURCE_COMMIT}" --arg repository "${GITHUB_REPOSITORY}" \
  '.releaseVersion == $version and .sourceCommit == $commit and .assetsRepository == $repository and .deliveryProfile == "default"' \
  "${work}/zhanlu-delivery.json" >/dev/null || fail "Release ${RELEASE_VERSION} belongs to another source or profile"

mkdir "${work}/release"
for archive in "${downloads}"/*/delivery-assets.tar.enc; do
  [[ -f "${archive}" ]] || fail "No mobile packages were built"
  assets="$(mktemp -d "${work}/assets.XXXXXX")"
  node "${here}/source-artifact.mjs" decrypt "${archive}" "${assets}.tar"
  tar -xf "${assets}.tar" -C "${assets}"
  [[ "$(jq -r .commit "${assets}/build-info.json")" == "${SOURCE_COMMIT}" ]] || fail "The packages come from another commit"
  # People install these files, so store bundles and packages without a signature stay out.
  number="$(jq -r .buildNumber "${assets}/build-info.json")"
  found=false
  for package in "${assets}"/*.ipa "${assets}"/*.apk; do
    [[ -f "${package}" && "${package}" != *-unsigned.* ]] || continue
    name="$(basename "${package}")"
    # The Release already names the version, so a rebuild replaces the file instead of adding one.
    cp "${package}" "${work}/release/${name/-${number}/}"
    found=true
  done
  [[ "${found}" == true ]] || echo "::warning::$(jq -r .platform "${assets}/build-info.json") has no installable package. Configure its signing secrets."
done

cd "${work}/release"
[[ -n "$(ls -A)" ]] || fail "No installable package"
# Node writes the checksums, because Git Bash on Windows has no shasum on its PATH.
node --input-type=module - * <<'JS'
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

for (const name of process.argv.slice(2)) {
  const content = readFileSync(name);
  for (const algorithm of ['sha1', 'sha256']) {
    writeFileSync(`${name}.${algorithm}`, `${createHash(algorithm).update(content).digest('hex')}  ${name}\n`);
  }
}
JS
gh release upload "${RELEASE_VERSION}" ./* --repo "${GITHUB_REPOSITORY}" --clobber
ls
