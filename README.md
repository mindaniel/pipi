# pipi

pipi is a fork of [pi](https://github.com/earendil-works/pi) (the `@earendil-works/pi-coding-agent` CLI) with the web-chat providers and tools from clinemin: DeepSeek, Qwen, Claude, ChatGPT, Gemini, Grok, Kimi and Copilot in the browser, `/manager` teams, `/phone`, local llama.cpp and more. [PIPI.md](PIPI.md) lists everything pipi adds.

pipi is not on npm. You install it by cloning this repo and building it, and you run it with the `pipi` command. It doesn't replace `pi`: both can be installed side by side.

## Install

You need **git**, **Node.js 22.19 or newer** and **bun**. This repo is private, so sign in to GitHub first (`gh auth login`, or a git credential helper).

### With admin rights

Install git, Node.js and bun the usual way (for example `winget install Git.Git OpenJS.NodeJS.LTS Oven-sh.Bun` on Windows, or your package manager on Linux/macOS). Then follow "Build and add the `pipi` command" below.

### Without admin rights

Everything goes into your home folder. Nothing needs sudo or an administrator.

**Linux / macOS:**

```bash
# Node.js, through nvm (installs to ~/.nvm)
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
. ~/.nvm/nvm.sh && nvm install 24

# bun (installs to ~/.bun)
curl -fsSL https://bun.sh/install | bash
. ~/.bashrc
```

If git is missing and you can't install it, ask the server admin. Most servers have it.

**Windows (PowerShell, no administrator):**

```powershell
# Node.js: portable zip into %LOCALAPPDATA%\node, added to your user PATH
$v = "v24.22.3"
$dir = "$env:LOCALAPPDATA\node"
Invoke-WebRequest "https://nodejs.org/dist/$v/node-$v-win-x64.zip" -OutFile "$env:TEMP\node.zip"
Expand-Archive "$env:TEMP\node.zip" "$env:TEMP\node-unzip" -Force
New-Item -ItemType Directory -Force $dir | Out-Null
Copy-Item "$env:TEMP\node-unzip\node-$v-win-x64\*" $dir -Recurse -Force
[Environment]::SetEnvironmentVariable("Path", "$dir;" + [Environment]::GetEnvironmentVariable("Path", "User"), "User")

# bun (installs to %USERPROFILE%\.bun and adds itself to your user PATH)
powershell -c "irm bun.sh/install.ps1 | iex"
```

Close and reopen the terminal so the new PATH is used. For git without admin, use the portable "Git for Windows" (`PortableGit-*.7z.exe` from https://git-scm.com/download/win) and add its `cmd` folder to your user PATH the same way.

### Build and add the `pipi` command

**Linux / macOS:**

```bash
git clone https://github.com/mindaniel/pipi.git ~/pipi
cd ~/pipi
bun install
node scripts/pipi-build.mjs

mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec node "%s/packages/coding-agent/dist/bundle/cli.js" "$@"\n' "$HOME/pipi" > ~/.local/bin/pipi
chmod +x ~/.local/bin/pipi
```

If `pipi` is not found afterwards, add `export PATH="$HOME/.local/bin:$PATH"` to `~/.bashrc`.

**Windows (PowerShell):**

```powershell
git clone https://github.com/mindaniel/pipi.git "$env:USERPROFILE\pipi"
cd "$env:USERPROFILE\pipi"
bun install
node scripts/pipi-build.mjs

$bin = "$env:USERPROFILE\.local\bin"
New-Item -ItemType Directory -Force $bin | Out-Null
"@echo off`r`nnode `"$env:USERPROFILE\pipi\packages\coding-agent\dist\bundle\cli.js`" %*" | Out-File "$bin\pipi.cmd" -Encoding ascii
if (([Environment]::GetEnvironmentVariable("Path", "User")) -notlike "*$bin*") {
  [Environment]::SetEnvironmentVariable("Path", "$bin;" + [Environment]::GetEnvironmentVariable("Path", "User"), "User")
}
```

Never use npm, yarn or pnpm in this repo; `scripts/pipi-build.mjs` runs the build without npm.

### Start

```bash
cd /path/to/project
pipi
```

Pick a model with `/model`, and sign in with `/login`. On a web model `/login` opens pipi's browser so you can sign in to that site; a server without a screen can't show that window, so use an API key or a local model there.

### Update

Run `/update` inside pipi (pull, `bun install` if needed, rebuild), then restart it. `/update pi` merges pi's newest release into pipi.

---

*The rest of this file is pi's own README. Where it says `pi` or `npm install`, that is for the original pi, not pipi.*

## Packages

This monorepo contains the Pi CLI and its supporting libraries.

| Package | Description |
|---------|-------------|
| **[@earendil-works/chord](packages/chord)** | Object runtime for apps across processes: contracts, documents, a store, links, plugins with hot reload, HTTP, workers, web and terminal clients |
| **[@earendil-works/pi-telemetry](packages/telemetry)** | Vendor-neutral telemetry contracts, reference adapter, conformance tests, and typed schemas |
| **[@earendil-works/pi-ai](packages/ai)** | Unified multi-provider LLM API (OpenAI, Anthropic, Google, etc.) |
| **[@earendil-works/pi-durable](packages/durable)** | Durable conversation, task, and document runtime |
| **[@earendil-works/pi-agent-core](packages/agent)** | Agent runtime with tool calling and state management |
| **[@earendil-works/pi-coding-agent](packages/coding-agent)** | Interactive coding agent CLI |
| **[@earendil-works/pi-tui](packages/tui)** | Terminal UI library with differential rendering |

For Slack/chat automation and workflows see [earendil-works/pi-chat](https://github.com/earendil-works/pi-chat).

## Permissions & Containerization

Pi does not include a built-in permission system for restricting filesystem, process, network, or credential access. By default, it runs with the permissions of the user and process that launched it.

If you need stronger boundaries, containerize or sandbox Pi. See [packages/coding-agent/docs/containerization.md](packages/coding-agent/docs/containerization.md) for three patterns:

- **Gondolin extension**: keep `pi` and provider auth on the host while routing built-in tools and `!` commands into a local Linux micro-VM.
- **Plain Docker**: run the whole `pi` process in a local container for simple isolation.
- **OpenShell**: run the whole `pi` process in a policy-controlled sandbox.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](AGENTS.md) for project-specific rules (for both humans and agents).  Longer term plans for Pi can also be found in [RFCs](https://rfc.earendil.com/keyword/pi).

## Development

```bash
npm install --ignore-scripts  # Install all dependencies without running lifecycle scripts
npm run build         # Refresh model data, then build all packages
npm run build:offline # Rebuild using existing model data without network access
npm run check         # Lint, format, and type check
./test.sh            # Run tests (skips LLM-dependent tests without API keys)
./pi-test.sh         # Run pi from sources (can be run from any directory)
```

### Using local packages outside the monorepo

Build every public package into one coherent local artifact set:

```bash
npm run pack:packages -- --out .artifacts/pi-packages
```

This refreshes model data before building `pi-ai`. To avoid network access when
model data is already hydrated, pass `--offline-model-data`.

Then configure an external project to consume one package and resolve all of
its Pi dependencies from the same artifact set. npm is the default:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package @earendil-works/pi-durable \
  --package @earendil-works/pi-agent-core
cd ../my-project
npm install --ignore-scripts
```

For a pnpm project, point `--consumer` at the workspace root:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package @earendil-works/pi-agent-core \
  --package-manager pnpm
cd ../my-project
pnpm install --ignore-scripts
```

Repeat `--package` for each direct dependency. The command updates the
consumer's `package.json` with content-addressed local `file:` references. It
writes transitive overrides to `package.json` for npm or `pnpm-workspace.yaml`
for pnpm. Keep the artifact directory available while installing or updating
the consumer. Re-run both commands after changing Pi source.

## Building standalone binaries from release source

GitHub releases include a versioned source archive covered by the release's `SHA256SUMS` file. Extract it and run the same build script used for the official standalone binaries:

```bash
VERSION="<release-version>"
tar -xzf "pi-${VERSION}-source.tar.gz"
cd "pi-${VERSION}"
./scripts/build-binaries.sh --offline-model-data --platform linux-x64 --out "$PWD/out"
```

The archive includes release model data and native prebuilds. `--offline-model-data` uses that model data without refreshing provider catalogs. The script installs dependencies and builds the executable with its runtime assets; pass `--skip-install` if dependencies are already provided.

## Supply-chain hardening

We treat npm dependency changes as reviewed code changes.

- Direct external dependencies are pinned to exact versions. Internal workspace packages remain version-ranged.
- `.npmrc` sets `save-exact=true` and `min-release-age=2` to avoid same-day dependency releases during npm resolution.
- `package-lock.json` is the dependency ground truth. Pre-commit blocks accidental lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1` is set.
- `npm run check` verifies pinned direct deps, native TypeScript import compatibility, and the generated coding-agent install lock.
- The pi.dev installer installs from `packages/coding-agent/install-lock/`, generated from the root lockfile, to pin transitive deps. The npm package does not pin transitive deps.
- Local release smoke tests and npm publication use the same tarball packer; npm publishes the validated tarballs rather than repacking workspace directories.
- Local release installs, documented npm installs, and `pi update --self` use `--ignore-scripts` where supported.
- CI installs with `npm ci --ignore-scripts`, and a scheduled GitHub workflow runs `npm audit --omit=dev` plus `npm audit signatures --omit=dev`.
- Install lock generation has an explicit allowlist for dependency lifecycle scripts; new lifecycle-script deps fail checks until reviewed.

## Share your OSS coding agent sessions

If you use Pi or other coding agents for open source work, please share your sessions.

Public OSS session data helps improve coding agents with real-world tasks, tool use, failures, and fixes instead of toy benchmarks.

For the full explanation, see [this post on X](https://x.com/badlogicgames/status/2037811643774652911).

To publish sessions, use [`badlogic/pi-share-hf`](https://github.com/badlogic/pi-share-hf). Read its README.md for setup instructions. All you need is a Hugging Face account, the Hugging Face CLI, and `pi-share-hf`.

You can also watch [this video](https://x.com/badlogicgames/status/2041151967695634619), where I show how I publish my `pi-mono` sessions.

I regularly publish my own `pi-mono` work sessions here:

- [badlogicgames/pi-mono on Hugging Face](https://huggingface.co/datasets/badlogicgames/pi-mono)

## License

MIT

### Forks and the Google AI Ultra plan sign-in

pi's Google AI Ultra plan sign-in uses a Google OAuth client that Google approved for pi only (`PI_GOOGLE_AI_ULTRA_CLIENT` in [`packages/coding-agent/src/core/client-identity.ts`](packages/coding-agent/src/core/client-identity.ts)). Forks and other apps built on pi's packages must register their own Google OAuth client and replace pi's. `@earendil-works/pi-ai` ships no client; see "OAuth Providers" in [`packages/ai/README.md`](packages/ai/README.md#oauth-providers).

<p align="center">
  <a href="https://pi.dev">pi.dev</a> domain graciously donated by
  <br /><br />
  <a href="https://exe.dev"><img src="packages/coding-agent/docs/images/exy.png" alt="Exy mascot" width="48" /><br />exe.dev</a>
</p>
