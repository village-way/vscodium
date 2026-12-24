# Build Automation

Build automation and release staging for an internal editor distribution.

This repository only contains the CI entry points. The build inputs are fetched
from a private source repository at run time. Releases here are staging drafts.

Not accepting issues or pull requests.

The daily stable build is scheduled for 00:17 Japan Standard Time (15:17 UTC),
targeting completion by 09:00 JST. The off-hour minute avoids the top-of-hour
scheduling peak. GitHub may delay scheduled events, so this is a best-effort
target, not a guaranteed completion time.

The `stable-spearhead` workflow only prepares the draft and dispatches builds.
Check all three platform workflows and `publish-package.yml` for completion of
the daily batch; a successful spearhead run alone does not mean it is complete.

Source-bearing intermediate artifacts are encrypted with AES-256-GCM before
upload. Configure `SOURCE_ARTIFACT_KEY` as a repository Actions secret containing
32 cryptographically random bytes encoded as 64 hexadecimal characters. Do not
reuse an access token as this key. Missing keys and unauthenticated or legacy
plaintext archives fail the build; no plaintext fallback is supported.

Both the entry workflow and private build scripts must include this contract.
Download jobs authenticate the archive in the same repository/run context before
extracting it. Retry jobs from the same run before rotating the key, or start a
fresh run after rotation. Source archives and source maps are not release assets.

Git credentials are supplied per command, without credential-bearing URLs or
persistent helpers. Build-security tests run without production secrets on Linux,
Windows and macOS. These controls protect public artifacts; the CI platform and
trusted build jobs necessarily have access to build inputs and secrets. Existing
artifacts and logs require separate incident cleanup and credential rotation.

Package publication runs in `publish-package.yml` after the exact selected
platform run IDs all succeed. Only the standard delivery profile with Release
output enables publication; workflow-artifact output and customer profiles skip
it. Draft Releases are eligible. The package uses the release's pinned source
commit, with `latest` for formal releases and `next` for development releases.
The wait job needs `contents: write` because GitHub only lists Draft Releases
for callers with push access. It only reads release metadata and has no OIDC
permission; the publication job keeps `contents: read`.

Configure `RELEASE_METADATA_ASSET` with the existing delivery metadata asset
filename. The source supplies `scripts/npm-package-runtime.mjs` and
`scripts/publish-npm-package.sh` under `SOURCE_SUBDIR`. The source read App and
repository variables are shared with the platform builds.
The runtime helper must declare `publication-format=1`; older sources stop
before publication rather than ignoring the prepare/publish phases.

The npm package's Trusted Publisher must authorize this owner/repository and
`publish-package.yml`, allowing direct publication and dist-tag management.
Only the publication job requests `id-token: write`; no npm token is needed.
The job pins npm 11.21.0 and reads Bun's version from the source. Package jobs
queue serially using GitHub's `queue: max` concurrency option.

Retry the package Action against the original platform run IDs after correcting
a failed platform or npm permission. Existing matching package content is reused
and channel promotion is repaired. An immutable version with different content
is rejected, and older releases do not move installation channels backwards.
Before the first npm write, the publication job preserves the complete public
tarball bundle for seven days. Retries of the same Action restore those exact
bytes and verify the pinned source, version, channel and every package digest.
Only prepared public packages are stored; source checkouts are excluded. Expired
or ambiguous publication artifacts stop recovery.
If the workflow was updated after the platform batch started, set
`platform_workflow_commit` to that batch's original workflow SHA while preserving
its request ID and run IDs. The release lookup includes drafts by matching the
exact tag in the paginated releases list; GitHub's tag endpoint returns published
releases only.

## Mobile apps

`build-mobile.yml` builds both mobile apps from one full source commit. A desktop
release for all platforms with the default profile and brand starts it with the
same commit and version. The installable packages then join the installers in the
draft Release as `MoMACode-iOS-<version>.ipa` and `MoMACode-Android-<version>.apk`.
Without Android signing secrets the second one is `MoMACode-Android-<version>-debug.apk`,
which cannot update an installed app. The mobile run is separate: when it fails,
the desktop release continues, and running it again with the same `release_version`
adds the packages later.

Set `ZL_BUILD_MOBILE=1` for `scripts/trigger-stable-release.sh` to request the
apps for any platform and brand, or `0` to leave them out. A requested mobile run
that cannot be started makes the script fail after it has started the others.

To build without a Release, run the workflow by hand and leave `release_version`
empty. Use the same commit and `brand_request` as the desktop build, otherwise
the apps cannot pair with that desktop over a local network. The relay host
comes from the `relay_host` input or the `MOBILE_RELAY_HOST` repository variable;
without either the run stops before it builds anything.

Packages are signed when all secrets for a platform exist, and unsigned when none
do. A partial set fails the build. Binary values are base64 encoded.

| Platform | Secrets |
| --- | --- |
| Android | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` |
| iOS | `IOS_CERTIFICATE_BASE64` (P12), `IOS_CERTIFICATE_PASSWORD`, `IOS_PROFILE_BASE64` |

A development or ad hoc iOS profile installs only on its registered devices, and
the package lists their identifiers. Use a distribution profile before publishing
a Release that contains such a package.

Artifacts are encrypted with `SOURCE_ARTIFACT_KEY` and bound to their run. To read
one, export that key, then run:

```sh
GITHUB_REPOSITORY=<owner/name> GITHUB_RUN_ID=<run id> \
  node scripts/source-artifact.mjs decrypt delivery-assets.tar.enc assets.tar
```

`build-info.json` in the archive records the source commit, the app version and
whether the package is signed. The workflow does not upload to any store.
