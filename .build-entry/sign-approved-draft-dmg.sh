#!/usr/bin/env bash
# zhanlu_change - new file
# Sign the approved draft desktop bundle and notarize its final disk image.

set +x
set -euo pipefail

: "${CERTIFICATE_OSX_P12_DATA:?Missing Developer ID certificate}"
: "${CERTIFICATE_OSX_P12_PASSWORD:?Missing certificate password}"
: "${CERTIFICATE_OSX_APP_PASSWORD:?Missing notarization password}"
: "${CERTIFICATE_OSX_ID:?Missing notarization account}"
: "${CERTIFICATE_OSX_TEAM_ID:?Missing notarization team}"

scratch="$(mktemp -d "${RUNNER_TEMP}/dmg-notary.XXXXXX")"
keychain="$scratch/notary.keychain"
cleanup() {
    rm -f -- "${APP_NAME}.p12"
    security delete-keychain "$keychain" >/dev/null 2>&1 || true
    rmdir "$scratch" 2>/dev/null || true
}
trap cleanup EXIT

# The unsigned pass already produced ZIP, CLI and remote assets.
SHOULD_BUILD_ZIP=no SHOULD_BUILD_REH=no SHOULD_BUILD_REH_WEB=no SHOULD_BUILD_CLI=no \
    SHOULD_BUILD_ZHANLU_CLI=no SHOULD_BUILD_ZHANLU_ZLX=no SHOULD_BUILD_SRC=no SHOULD_BUILD_DMG=yes \
    bash ./prepare_assets.sh
rm -f -- "${APP_NAME}.p12"
unset CERTIFICATE_OSX_P12_DATA CERTIFICATE_OSX_P12_PASSWORD

primary="assets/${APP_NAME}.${VSCODE_ARCH}.${RELEASE_VERSION}.dmg"
[[ -f "$primary" ]]
aliases=()
for asset in assets/*.dmg; do
    [[ "$asset" == "$primary" ]] && continue
    [[ "$asset" -ef "$primary" ]] || { echo "Unexpected DMG: $asset" >&2; exit 1; }
    aliases+=("$asset")
done

keychain_password="$(openssl rand -hex 24)"
security create-keychain -p "$keychain_password" "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
xcrun notarytool store-credentials draft-dmg --keychain "$keychain" \
    --apple-id "$CERTIFICATE_OSX_ID" --team-id "$CERTIFICATE_OSX_TEAM_ID" --password "$CERTIFICATE_OSX_APP_PASSWORD"
receipt="$(xcrun notarytool submit "$primary" --keychain "$keychain" \
    --keychain-profile draft-dmg --wait --output-format json)"
jq -e '.status == "Accepted"' <<<"$receipt" >/dev/null
xcrun stapler staple "$primary"
xcrun stapler validate "$primary"
codesign --verify --strict --verbose=2 "$primary"

for alias in "${aliases[@]}"; do
    if [[ ! "$alias" -ef "$primary" ]]; then
        ln -f "$primary" "$alias"
    fi
done
for asset in "$primary" "${aliases[@]}"; do
    checksum -a sha256 "$asset" > "$asset.sha256"
    checksum "$asset" > "$asset.sha1"
done
