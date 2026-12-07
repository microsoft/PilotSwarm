# Install release packages

PilotSwarm is an open-source project distributed through public
[GitHub Releases](https://github.com/microsoft/PilotSwarm/releases). The three
npm-format tarballs are `pilotswarm-sdk`, `pilotswarm-horizon-store` and
`pilotswarm` (portal, portal and MCP). Microsoft does not publish these releases to
the npm registry. Node.js 24.22.1+ within 24.x, or 26.12.1+, is required.
Use the patched 24.22.1 LTS runtime to match the repository's CI and images.

## Download and verify

Choose a published version. The following example downloads v0.6.0 without a
GitHub account or token:

```bash
VERSION=0.6.0
mkdir -p dist-tarballs
for file in "pilotswarm-sdk-$VERSION.tgz" \
            "pilotswarm-horizon-store-$VERSION.tgz" \
            "pilotswarm-$VERSION.tgz" SHA256SUMS LICENSE; do
  curl --fail --location \
    "https://github.com/microsoft/PilotSwarm/releases/download/v$VERSION/$file" \
    --output "dist-tarballs/$file" || exit 1
done
(cd dist-tarballs && shasum -a 256 -c SHA256SUMS)
```

Stop if a download or checksum check fails. On systems without `shasum`, use
`sha256sum -c SHA256SUMS`. The release also provides `LICENSE`, containing both
the copyright and permission notices. Preserve it when redistributing packages.
Releases produced by the current packaging tooling embed that same file in
each tarball; v0.6.0 has a supplemental release notice without repacked tarballs.

An authenticated GitHub CLI is another download option:
`gh release download v0.6.0 --repo microsoft/PilotSwarm --pattern '*.tgz' --pattern SHA256SUMS --dir dist-tarballs`.
Authentication is a CLI choice, not a requirement to read the public release.

## Install into an application

Install the matching files together so internal PilotSwarm dependencies resolve
locally rather than against an unrelated registry publication:

```bash
npm install --save-exact ./dist-tarballs/pilotswarm-sdk-0.6.0.tgz \
  ./dist-tarballs/pilotswarm-horizon-store-0.6.0.tgz \
  ./dist-tarballs/pilotswarm-0.6.0.tgz
```

SDK-only applications can install just the SDK tarball. Add the matching
Horizon-store tarball when using its optional providers. npm still resolves
third-party dependencies through the application's configured registry.

Commit the application manifest and lockfile. If `dist-tarballs/` is ignored,
restore and verify the same release files at those relative paths before
`npm ci`, including in CI and Docker build contexts. Do not silently replace
bytes under an existing version or substitute a sibling source checkout.

Use the installed binaries without triggering registry downloads:

```bash
./node_modules/.bin/pilotswarm auth login --api-url https://portal.example.com
./node_modules/.bin/pilotswarm-mcp --api-url https://portal.example.com
```

## Global CLI installation

Add `-g` to the three-file install command above, then use `pilotswarm`,
`pilotswarm-web` and `pilotswarm-mcp` from your PATH. For a checkout-based helper:

```bash
scripts/install-from-release.sh 0.6.0
```

The helper supports anonymous public downloads, `--prefix`, `--registry`,
`--keep` and `--dry-run`. A GitHub/model credential may still be needed to run
agents, and a deployed portal may require sign-in; neither is source-download
authorization.

## Development snapshots

Development releases are opt-in
[GitHub prereleases](https://github.com/microsoft/PilotSwarm/releases).
They use the same full provider qualification and packaging checks as stable
releases, but are explicitly prereleases and do not trigger an Azure deployment.
Select an exact dev version from the release page, for example:

```bash
scripts/install-from-release.sh 0.0.0-dev.1 --prefix ~/.local
```

That version is illustrative; use a version that actually exists. The helper's
default/latest selection remains stable-only. For applications, use the same
download, checksum verification, and three-file installation steps above with
the exact dev version in `VERSION` and each tarball filename. The Git tag
identifies the tested, automatically version-stamped snapshot commit. Release
notes also identify the original selected branch commit; the source branch is
not modified. Dev versions increment independently of stable versions.

Do not mix stable and dev tarballs or reuse a lockfile with different bytes.
Install dev snapshots by exact version/tarball: `0.0.0-dev.N` does not satisfy
ordinary stable `^0.x` dependency ranges. These are unreviewed development
snapshots, not stable releases.
