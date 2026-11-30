# Changelog

All notable changes to React Portal Forge (desktop). The public rpf packages are released in lockstep:
every release round gives all of them the same version.

## Unreleased

- **A dev copy for local builds.** Local builds and unpackaged runs are now "React Portal Forge Dev"
  (`src/identity.ts`): app id `com.turboforge.rpf.dev`, install folder `rpforge-dev`, its own Start menu and uninstall
  entries, Electron profile (`React Portal Forge Dev`), deep-link scheme `rpforge-dev://` and rpf home `~/.rpforge-dev`,
  with no update feed and the updater off, a `DEV` badge on every page and "(dev)" after the version in About. It
  installs, runs and uninstalls beside the official app without touching it: the uninstaller removes only its own
  scheme's registration (the NSIS include now gets the scheme from the build).
- **Choosing the identity.** `scripts/build-desktop-artifact.ts` takes `--identity release|dev|test`
  (`--release-identity`, `--test-identity`); without one, CI builds are the official app and local builds the dev
  copy. `--signed` refuses anything but the official identity. Each build writes `build-identity.json`, and the
  release workflow builds with `--release-identity` and checks the result with the new `scripts/check-identity.ts`
  before uploading.
- An unpackaged run's Electron profile is set explicitly to the copy's own folder, so `pnpm dev` no longer shares the
  installed app's window state and caches. The build keeps electron-builder's Electron download (`ELECTRON_CACHE`) in
  `stage/cache` with its other caches.

## 1.0.0 (2026-11-30)

- First release as its own repository, split out of the React Portal tooling with its history. Earlier changes are in
  the history of this repository and in [rpf's changelog](https://github.com/Quixomatic/rpf-cli/blob/main/CHANGELOG.md).

- Release CI (D4): the release workflow signs the Windows build with Azure Artifact Signing (publisher "James Freund"),
  logging in to Azure with GitHub OIDC through the `release` environment (main and `v*.*.*` tags only; no stored Azure
  secret). The installer, the app and its DLLs are signed by electron-builder; the rpf sidecar's native files
  (esbuild, the terminal and keyring add-ons), which electron-builder doesn't reach, are signed by the build script
  (`scripts/sign-windows.ps1`), and a signed build fails unless every code file is signed and timestamped.
- The release is a draft: nothing is public until it's published by hand. A version tag must match `package.json`, and
  a tag build fails without the signing setup. A manual run (workflow_dispatch) builds and signs the same way and can
  make a draft test prerelease (`ci-<run id>`).
- One update feed per platform: `scripts/update-manifests.ts` merges same-named `latest*.yml` from several build jobs
  and checks every manifest's sizes and sha512 hashes against the released (signed) files.
- The macOS build no longer fails on its icon: electron-builder's tool cache under `stage/` is marked CommonJS (the
  package is an ES module, so Node loaded the downloaded icon tool as one).
- The macOS build makes the zip again (`--mac dmg` on the command line replaced the config's dmg + zip list), so
  `latest-mac.yml` lists the zip that macOS updates install from.
- macOS signing and notarization run once the Apple secrets exist. Until then the macOS build is made but left off the
  release, since an unsigned Mac app can't install updates.
