# React Portal Forge (desktop)

React Portal Forge is the desktop app for [Forge](https://github.com/Quixomatic/rpf-forge), the local agent
workspace for React Portal projects. React Portal is a ServiceNow application for building portals with React. The
application is a paid product, sold separately; the rpf tools that work with it, this app included, are free and
MIT-licensed.

The app is an Electron shell around the same Forge you get with `rpf forge`. It runs rpf's Forge server as a child
process (the app's own binary in Node mode, `ELECTRON_RUN_AS_NODE`) and shows it in a window, so you don't need Node,
npm or a browser tab. It is not published to npm: installers and the auto-update feed are this repository's
[GitHub Releases](https://github.com/Quixomatic/rpf-desktop/releases).

## Requirements

- Windows (x64) or macOS (Apple silicon).
- A ServiceNow instance with React Portal installed and Forge enabled, and a user with a React Portal Studio role.
- For chats with Claude: [Claude Code](https://docs.anthropic.com/en/docs/claude-code) installed and signed in. The
  app runs your `claude`; it doesn't bundle its own. Other providers (Anthropic, OpenAI, Google, z.ai,
  OpenAI-compatible) only need an API key.
- Chrome or Edge, for the agent's browser.

## Install

Download the installer for your system from the
[latest release](https://github.com/Quixomatic/rpf-desktop/releases/latest):

- Windows: `React-Portal-Forge-<version>-x64.exe` (an NSIS installer, signed by James Freund).
- macOS: `React-Portal-Forge-<version>-arm64.dmg`, once macOS signing and notarization are set up. Until then
  releases carry no macOS build (an unsigned Mac app can't update itself); build one from source with `pnpm dist`.

## Usage

Start React Portal Forge and add a project: create a new draft portal, pull an existing one, or open a workspace
folder. Everything Forge does in a browser tab works the same here (chats, preview, plans, references, diffs and
pushes; see [rpf-forge](https://github.com/Quixomatic/rpf-forge)). What the app adds:

- **One Forge per machine user.** The app and `rpf forge` from npm share the rpf home (`~/.rpforge`: profiles,
  credentials, projects, chats) and one lock. Whichever starts second hands off to the one already running.
- **Deep links.** `rpforge://open?dir=<absolute folder>` opens (and registers) a project; `rpforge://focus` brings
  the window forward.
- **Updates.** The app checks its feed 15 seconds after start and every 4 hours. Nothing downloads or installs on its
  own: the update button in Forge, Settings › About or the menu's Check for Updates downloads it and restarts into
  the new version.
- **Your shell's environment.** Started from the Start menu, Finder or the Dock, the app asks your shell for `PATH`
  once, so `claude`, `git` and `node` from Homebrew, nvm, npm or `~/.local/bin` are found.
- **Voice input.** Dictate into the chat composer: Settings › Voice, off by default. The speech engine runs on your
  computer. Turning it on downloads a speech model from Hugging Face into `speech/models` in the app's data folder.
- **Logs.** One file a day in the rpf home, `logs/desktop-<date>.log`, kept for 14 days. If the server fails to start
  repeatedly, the window shows a page with Retry, Copy log and Open logs.

## How it fits

| Repository | npm | What |
|---|---|---|
| [rpf-core](https://github.com/Quixomatic/rpf-core) | `@quixomatic/rpf-core` | The shared core, TypeScript source |
| [rpf-dev-host](https://github.com/Quixomatic/rpf-dev-host) | `@quixomatic/rpf-dev-host` | The browser host behind `rpf dev` |
| [rpf-mcp](https://github.com/Quixomatic/rpf-mcp) | bundled in `@quixomatic/rpf` (not on npm) | The Forge MCP server |
| [rpf-cli](https://github.com/Quixomatic/rpf-cli) | `@quixomatic/rpf` | The `rpf` command |
| [rpf-forge](https://github.com/Quixomatic/rpf-forge) | `@quixomatic/rpf-forge` | `rpf forge`, the local agent workspace (add-on) |
| [rpf-desktop](https://github.com/Quixomatic/rpf-desktop) (this one) | not on npm | React Portal Forge, the desktop app |

The CLI bundles rpf-core, rpf-mcp and the rpf-dev-host build, so `@quixomatic/rpf` is the one package most people
install. Forge is an add-on installed next to it. This app bundles rpf and rpf-forge, and starts the server with
rpf's own `rpf forge` startup, so the app and npm `rpf forge` share one code path. All public packages are released
in lockstep with the same version (1.x).

## Contributing / development

The rpf repositories are developed side by side in one folder, linked by a pnpm workspace:

```yaml
# pnpm-workspace.yaml, in the folder that holds the checkouts
packages:
  - rpf-core
  - rpf-dev-host
  - rpf-mcp
  - rpf-cli
  - rpf-forge
  - rpf-desktop
nodeLinker: hoisted
```

`pnpm install` at the workspace root links them; dependencies between the packages are `workspace:*`. Development
needs Node 24+ and Bun 1.4+. An unpackaged run uses the rpf-cli build next to this repository, so build rpf first
(`pnpm build` in rpf-cli). `RPFORGE_HOME` points the app at another rpf home, as everywhere in rpf.

### The dev copy: test without touching the installed app

Local builds and unpackaged runs are **React Portal Forge Dev**, a separate app that installs and runs beside the
official one without sharing anything with it (`src/identity.ts`):

| | Official (CI releases) | Dev (local builds, `pnpm dev` / `pnpm start`) |
|---|---|---|
| Name (window, Start menu, uninstall entry) | React Portal Forge | React Portal Forge Dev, with a `DEV` badge on every page and "(dev)" after the version in About |
| App id | `com.turboforge.rpf` | `com.turboforge.rpf.dev` |
| Install folder (Windows) | `%LOCALAPPDATA%\Programs\react-portal-forge` | `%LOCALAPPDATA%\Programs\rpforge-dev` |
| Deep links | `rpforge://` | `rpforge-dev://` (its uninstaller removes only that key) |
| Electron profile | `%APPDATA%\React Portal Forge` | `%APPDATA%\React Portal Forge Dev` |
| rpf home | `~/.rpforge` | `~/.rpforge-dev` (its own Forge lock, port, chats, profiles; `RPFORGE_HOME` still overrides) |
| Updates | GitHub releases of this repo | none: no feed is built in, and the updater is off |

So you can install a local build, try it on your instances and uninstall it, all while the official app keeps
running. To give the dev copy your instance profiles and credentials once, run `pnpm rpf-dev:seed` at the workspace
root: it copies `config.json` and `credentials.enc` from `~/.rpforge` into `~/.rpforge-dev`, reading the official home
only (the credential key is in the OS keyring, shared by both homes, so the copy decrypts as is).

- `pnpm dist` (or `pnpm desktop:dist-dev` at the workspace root) builds the dev installer:
  `release/React-Portal-Forge-Dev-<version>-x64.exe`. Install it like any installer; uninstall it from Settings ›
  Apps or with `Uninstall React Portal Forge Dev.exe`.
- `pnpm dev` / `pnpm start` run the unpacked app as the dev copy too (`FORGE_DESKTOP_IDENTITY=release` runs it as the
  official one, against `~/.rpforge`: only when you mean it).
- `--release-identity` (or `--identity release`) builds the official app locally; CI builds (`CI` set) default to it.
  `--signed` refuses anything but the official identity, and the release workflow checks the result with
  `scripts/check-identity.ts --expect release` before uploading anything.

- **Imports.** This repository's own code is imported through the `#src/*` alias (package.json
  `"imports": { "#src/*": "./src/*" }` plus the matching tsconfig `paths`), never through `../` chains. Other packages
  are imported by name, e.g. `@quixomatic/rpf-core/forge-lock.ts`.
- **Style.** Prettier with the shared `.prettierrc.json`: semicolons, single quotes, 4 spaces, 120 columns. JSDoc on
  every function.
- **Changelog.** Every change gets a `CHANGELOG.md` entry.

Scripts:

| Script | What |
|---|---|
| `pnpm build` | Builds the main process and preload into `dist-electron/` |
| `pnpm dev` | Builds, then starts the unpacked app |
| `pnpm start` | Starts the unpacked app from `dist-electron/` |
| `pnpm dist` | This OS's installer (Windows: NSIS `.exe`; macOS: DMG and zip) in `release/`: the dev copy unless `CI` is set or `--release-identity` is passed. Never publishes |
| `pnpm test` | Backend, unit, updater and startup tests |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm mock-update-server` | A local update feed for testing updates |
| `pnpm notices` | Writes `THIRD_PARTY_NOTICES.txt` from the installed speech engine packages |
| `pnpm icons` | Renders the app icons |

`bun run scripts/build-desktop-artifact.ts` takes `--platform win|mac|linux`, `--arch`, `--target` (`nsis`, `dmg`,
`AppImage`, `dir`), `--skip-build`, `--version <x.y.z>`, `--output-dir <dir>`, `--identity release|dev|test` (default:
`dev` locally, `release` in CI; `--release-identity` and `--test-identity` are shorthands; the test identity is the
updater tests' side-by-side "React Portal Forge Test" build), and `--signed` (CI only: see below). Every build writes
`build-identity.json` beside its artifacts; `bun run scripts/check-identity.ts --expect <identity> [--dir <dir>]`
checks it.

Releases come from CI (`.github/workflows/release.yml`). Pushing a version tag (`v1.2.3`, matching `package.json`)
builds the Windows and macOS installers, signs them, merges the update feed (`latest*.yml`, checked against the signed
files by `scripts/update-manifests.ts`) and uploads it all to a **draft** GitHub release; publishing the draft makes
it the release the app updates from. Windows is signed with Azure Artifact Signing through GitHub OIDC (the `release`
environment, repository variables `AZURE_*`); macOS is signed and notarized once the `APPLE_*` secrets exist. A manual
run of the workflow on main builds and signs the same way, as workflow artifacts or a draft test prerelease.

The release's notes come from the `CHANGELOG.md` of every package the app ships (`pnpm release-notes <x.y.z>` prints
them): the version's own changes and those of the four versions before it. The build stops when one of the packages has
no `## <x.y.z>` section. The app shows the published release's notes in its update offer.

## License

MIT © TurboForge LLC (see [LICENSE](./LICENSE)). React Portal itself, the ServiceNow application, is a separate
proprietary product. The bundled libraries keep their own licenses ([THIRD_PARTY_NOTICES.txt](./THIRD_PARTY_NOTICES.txt)
covers the speech engine).
