# pipi

pipi is a fork of [pi](https://github.com/earendil-works/pi) (based on v1.12.0) that carries clinemin's features as one built-in extension. Everything pipi adds lives in `packages/coding-agent/src/extensions/pipi/`; the rest of the tree is upstream pi, so `git pull upstream` stays easy.

## Run

```powershell
pipi
```

`%USERPROFILE%\.local\bin\pipi.cmd` (on the Windows PATH) runs the built bundle (`packages/coding-agent/dist/bundle/cli.js`). Pick a model with `/model`.

## What pipi adds

| Feature | How to use |
|---|---|
| Web-chat providers: DeepSeek, Qwen, Claude, ChatGPT, Gemini, Grok, Kimi, Copilot | `/model`, or `pipi --provider qwen-web --model qwen-fast`. Each drives the site in Chrome/Edge. Logins are clinemin's browser profiles in `~/.cline/<provider>`. |
| PowerShell and patch tools for web chats | Automatic: on a web model the session runs with `powershell` and `apply_patch` only. |
| `/findchat` | Reopen a saved web chat and pin this session to it. |
| `/paste` | Use a reply copied from the browser when the capture lost it. |
| `/login` | On a web-chat model it asks first: sign in to the website in pipi's browser, or pi's normal API/account login. |
| `/profile` | Switch, add, rename or delete browser profiles (one set of logins each). |
| `/note`, `/temporary` | The note sent after tool results; temporary (incognito) chats. |
| `/runbatch` | `/runbatch <prompt file> <folder or files>`; also `prompt`, `add`, `go`, `stop`, `clear`, `fresh N`, `profiles a,b`, `status`. `pipi --runbatch "<prompt> <folder>"` starts one at launch. Replies are saved as `<batch>_reply.txt`. |
| `/manager on` | Manager mode: delegate to the workers in `~/.pipi/team.json` (falls back to `~/.cline/team.json`). Each worker is its own pipi process on its own provider. |
| `/remote` | Control a pipi chat on another PC from this window, typing as usual. Make a Telegram bot once (@BotFather, `/newbot`) and send it any message; `/remote` asks for its token the first time on each PC. On one PC: `/remote` → Share this chat. On the other: `/remote` → Control another chat → pick it. It opens a new view here: that chat's recent messages, then your messages go there and its replies show here, with its live progress above the input; `/stop` stops its turn, `/update` updates pipi on that PC (it pulls, rebuilds and restarts itself into the same chat, still shared), `/remote` to stop controlling. Several chats can be shared and several PCs can control at once. Phone: `/remote` → Show the QR code and scan it: the phone page (https://mindaniel.github.io/minh-mobile/pipi/, works on iPhone and Android, add it to the home screen) opens connected and shows the chat like the PC does, with tool steps, thinking and Stop/Update; its source is `remote/web/`, published with `node scripts/pipi-publish-phone.mjs <gh-pages checkout>`. On Android use the pipi app (`pipi.apk` on that page; the page offers it and hands it the token): phone browsers refuse Telegram's file downloads, which the board and files need, so the app (`remote/android/`, one Java file, built with `node scripts/pipi-build-apk.mjs`, signing key in `~/.pipi/apk-signing/`) does those downloads for the page. iPhone browsers hit the same wall. Files: the phone page's + button (and `/remote` → Send a file, while controlling) sends files with a message; they are saved under `~/.pipi/uploads/<date>/` on the shared PC and named in the prompt, and pictures also go to models that read images. While a chat is shared the agent has a `send_file` tool: its files show as download buttons on the phone page and land in `Downloads\pipi-remote\` on a controlling PC. Files travel sealed through the bot chat in 19 MB pieces (a bot downloads at most 20 MB a file), so size is limited only by patience; send_file takes up to 200 MB. The bot's Telegram chat also works as a plain fallback: `/chats` picks a chat, replies come back as messages, `/stop`, `/update`. `pipi --remote` shares at launch. Whoever has the token can control shared chats: keep it like a password. How it works: one pinned message in your chat with the bot holds a sealed board (AES-256-GCM, key from the token), one slot per shared chat and per controlling PC; nothing listens on a port. |
| `/llamaserver` | Local llama.cpp: installed, started on port 9931 and updated once a day. `/llamaserver add <path>` lists a `.gguf` file or a folder of them, wherever it is, `/llamaserver remove` takes one off, loading one in `/llama` asks for its context size and thinking level first (`/llamaserver context 64k` changes the size later). pi's own `/llama` picks and downloads models. |
| `/update` | `git pull`, `bun install` when dependencies changed, rebuild. Restart pipi afterwards. |
| `/update pi` | Merge pi's newest release into pipi: asks first, stops on a conflict and lists the files, refreshes the model list, rebuilds, then offers to push. |
| Themes | `claude-dark` and `claude-light` in `/settings`. |
| `/commandstats` | How often you used each / command, and which you never used (`~/.pipi/command-usage.json`). |
| Sorted lists | `/settings` entries and the `/` command list are in alphabetical order. |

pipi's own state is in `~/.pipi` (chat pins, raw web logs, runbatch log, workers, command usage, remote control in `remote.json` with the bot token sealed). Its themes are written to pi's theme folder, `~/.pi/agent/themes`.

## pi files pipi changes

Check these when merging pi updates: `src/extensions/index.ts` (registers pipi), `src/modes/interactive/interactive-mode.ts` (/login choice, command usage, sorted / list), `src/modes/interactive/components/settings-selector.ts` (sorted settings), `.husky/pre-commit` (no npm), `packages/coding-agent/tsconfig.build.json` (test files left out of the build), `README.md` (pipi install steps).

## Build (no npm)

```powershell
bun install
node scripts/pipi-build.mjs              # all packages (~30 s)
node scripts/pipi-build.mjs build packages/coding-agent   # pipi's code only (~10 s)
```

`scripts/pipi-build.mjs` runs the `package.json` scripts with their nested `npm run` calls expanded, so npm is never used. `bunfig.toml` sets bun's hoisted linker, because pi's code expects npm's `node_modules` layout. The pre-commit hook runs `node scripts/check.mjs`; set `PI_ALLOW_LOCKFILE_CHANGE=1` when a commit deliberately changes a lockfile.

## Tests

```powershell
node scripts/pipi-test.mjs              # all of pipi's tests (~500, ~15 s)
node scripts/pipi-test.mjs tool-parser  # only tests whose path contains this
```

The tests come from clinemin. Always run them through this script: it points the home folder at a temporary one, because some tests write state files that would otherwise change `~/.pipi` and `~/.cline`.

## Keeping it light

Each web provider's code is imported on its first request (`web/providers.ts`), so startup does not grow with the number of providers. Nothing at startup downloads, launches a browser, or unseals a secret unless a feature is switched on.

## Dropped from clinemin

`/awake`, `/restart` (merged into `/update`), headless browser mode, the Christmas tree, clinemin's Telegram bot, and the GitHub phone bridge (`/phone`, with its terminal mirror): `/remote` covers the phone through Telegram. The hub daemon is replaced by pi's RPC mode.
