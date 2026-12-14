#!/usr/bin/env bash
# zhanlu_change - new file
set -e

if [[ "${ZL_MANUAL_BRAND_DRAFT:-}" != true ]]; then
    exit 0
fi

if [[ "$(gh release view "$RELEASE_VERSION" --repo "$ASSETS_REPOSITORY" --json isDraft --jq .isDraft)" != true ]] ||
    ! metadata="$(gh release download "$RELEASE_VERSION" --repo "$ASSETS_REPOSITORY" --pattern zhanlu-delivery.json --output -)" ||
    ! jq -en --argjson metadata "$metadata" --argjson brand "$ZL_BRAND_REQUEST" \
        --arg version "$RELEASE_VERSION" --arg repository "$ASSETS_REPOSITORY" \
        '($brand.fingerprint | test("^[0-9a-f]{64}$")) and
         $metadata.brandFingerprint == $brand.fingerprint and $metadata.sourceCommit == $brand.source and
         $metadata.releaseVersion == $version and $metadata.assetsRepository == $repository and $metadata.deliveryProfile == "default"' >/dev/null; then
    echo 'Manual brand assets require a matching pinned draft Release' >&2
    exit 1
fi
