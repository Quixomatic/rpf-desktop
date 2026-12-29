# Changelog

All notable changes to React Portal Forge (desktop). The public rpf packages are released in lockstep:
every release round gives all of them the same version.

## 1.0.16 (2026-12-29)

- Forge 1.0.16 inside: approval modes per chat (Ask, Workspace, Full access) with "Allow for this chat" by rule and
  a security fix to remembered approvals, decline with your words, honest Claude API errors, the images the agent
  looks at in the chat, a fresh Claude session when rpf's tools change, and finished plans that send nothing. Also:
  project scripts ask once per chat in Workspace mode while checks run, stricter path rules for shell commands on
  every OS, a revised plan shows what changed, the terminal drawer no longer stays on its spinner, and a browser
  sign-in that another page can't cancel or crash.

## 1.0.15 (2026-12-15)

- Forge 1.0.15 inside: the app's page has a Content-Security-Policy, and git and Prettier run nothing a project's own
  settings name.

## 1.0.14 (2026-12-15)

- **Links that open a folder ask first.** An `rpforge://open` link to a folder Forge doesn't have yet shows the folder
  and opens it only when you say so; Cancel is the default. Projects you already have open as before. Network folders and
  device paths are never opened from a link, and are refused before anything looks at them. To work in a network folder,
  open it yourself with Open folder or `rpf forge`.
- **The window grants only the permissions Forge uses**: the clipboard for the Copy buttons and the microphone for voice
  input, for Forge's own page. Everything else, and everything a previewed portal asks for, is refused (the desktop log
  names what was). On macOS the microphone question appears only for voice input.
- **The app checks its own archives at start** (Windows and macOS): if `app.asar` or `rpf.asar` was damaged or changed,
  it stops instead of running it. The app loads only from its archive, and `file:` pages get no extra rights.

## 1.0.13 (2026-12-12)

- Lockstep release with the other rpf packages: the bundled CLI, MCP server and Forge pick applications by id, with
  global applications and plain Global supported.

## 1.0.12 (2026-12-11)

- Tests: the server manager's waits end with their event, so a slow machine no longer fails them.

## 1.0.11 (2026-12-11)

- **Voice input.** The app now carries the speech engine behind Forge's new voice input (Settings › Voice, off by
  default): dictate into the chat composer, and your speech is turned into text on this computer. The installed app
  grows by about 55 MB of native libraries, signed like its other files. Speech models are downloaded only when you turn
  voice input on, into the app's own data folder. Windows x64.
- `THIRD_PARTY_NOTICES.txt` in the app's `resources` folder has the licenses of the speech engine's libraries.
  `pnpm notices` writes it from the installed packages.
- The build fails when a native file of the speech engine is missing beside its archive, and macOS builds ask for the
  microphone permission.
- **Release notes cover everything in the app.** A release on GitHub, and the app's update offer, list the changes of
  Forge, the CLI and MCP server, the preview and the app itself, with the four versions before; until now they had only
  this package's own lines. The release build stops when a package has no changelog section for the version.

## 1.0.10 (2026-12-09)

- **Updates no longer run an unknown "old-uninstaller.exe" from your temp folder.** Every update runs the previous
  version's own signed uninstaller first. The installer used to copy it to `%TEMP%\ns….tmp\old-uninstaller.exe` and
  start it there, and antivirus tools (AVG's CyberCapture) held it for analysis on every update. It is now copied to
  the app's updater folder as "React Portal Forge Uninstaller (previous version).exe", run from there and deleted
  once the update is in place, so one antivirus exclusion for `%LOCALAPPDATA%\react-portal-forge-updater` covers it
  (and the downloaded update beside it). The new place applies from the first update made by this version's
  installer. The installer template has no setting for it: `patches/app-builder-lib@26.16.1.patch` adds a
  `customOldUninstallerPath` hook, set in `resources/installer.nsh`.
- Tests: the updater folder staged into the installer for each copy (official, test, dev). Checked by hand with two
  test-copy builds: installing 0.0.1, then updating to 0.0.2 silently as the updater does, ran the old uninstaller
  from the test copy's updater folder under its new name, and left only the installer copy there.

## 1.0.9 (2026-12-08)

- Lockstep release with the other rpf packages. Forge 1.0.9 inside (rpf-core's "how to use it" lookups and
  synonym-ranked catalog search). No changes in this package.

## 1.0.8 (2026-12-06)

- Lockstep release with the other rpf packages. Forge 1.0.8 inside: the agent mini player drags and resizes like T3 Code's, and `rpf dev`'s proxy guards (security audit T2 to T4). No changes in this package.

## 1.0.7 (2026-12-05)

- Lockstep release with the other rpf packages (rpf-forge 1.0.7: the Build plan tab). No changes in this package.

## 1.0.6 (2026-12-05)

- The startup page is Forge's centered loader (its tokens, light and dark): the step and a detail line ("Reading
  your shell's environment", "Starting the Forge server"), and "Restarting the Forge server… Attempt N" when the
  server exits before Forge first showed. It waits 150 ms before it shows and honors reduced motion. Test:
  `test/units.ts`.

## 1.0.5 (2026-12-05)

- Tests: `test/backend.ts` waits until the killed server tree is gone (10 s) instead of a fixed 500 ms.

## 1.0.4 (2026-12-04)

- Lockstep release with the other rpf packages (rpf-core 1.0.4: workspace editor types, `rpf types`). No changes in this package.

## 1.0.3 (2026-12-04)

- Lockstep release with the other rpf packages (rpf-core 1.0.3: the update-set capture check follows React Portal 1.80.0–1.86.0 table merges). No changes in this package.

## 1.0.2 (2026-12-02)

- **A forced stop waits for the server's exit after the kill.** The exit wait used to start before the process-table
  read, so a slow read (PowerShell's CIM query on a cold machine) could use up the whole budget and the stop returned
  right after the kill with the server's exit still on its way (the v1.0.1 CI flake in
  `stop: a server that ignores fd 3 is killed after the grace period`). Now: grace, table read, kill, then up to
  `killWaitMs` for the exit. The table read is injectable (`snapshot`), and a test reproduces the slow read.

## 1.0.1 (2026-12-01)

- **Quitting ends all of Forge.** Closing the window, File › Exit and every other quit now take everything Forge
  started with them (with rpf's new process-tree teardown), as the reference app's quit does: the window goes at once
  (its size is saved first), the server stops in order, then the app exits. A stuck stop is killed with its whole
  process tree, grandchildren whose parent already exited included, and never holds the quit more than a few seconds;
  a second quit after 10 s exits without waiting. An exit that skips all this kills the server tree synchronously.
- **A crashed or killed app still stops Forge in order (Windows).** The server child is started outside the job
  object Node puts children in, which used to cut it off the moment the app died: now it sees the bootstrap pipe close,
  ends what it started and releases `forge.lock` (before, the lock stayed behind and detached grandchildren kept
  running).
- **The hand-off waits for the browser Forge to be gone.** "Move it into the app" now waits for the `rpf forge`
  process to exit, not only for its lock (up to 30 s), and ends it with its tree if it is still there.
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
