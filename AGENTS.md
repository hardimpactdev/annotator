# Annotator monorepo

Two parts share this repository. Each has its own guide; read it before you change that part.

## Layout

- `packages/annotator`: the package `@nckrtl/annotator` (TypeScript, Vite+). The workspace uses it directly; it is no longer published to npm. Guide: its `README.md`.
- `apps/chrome`: the optional Chrome MV3 extension (`annotator-chrome`, private, TypeScript). Uses `@nckrtl/annotator/web-anchor`. Its native helper is the Mac app's `annotator-core`, which publishes per-PID Chrome surfaces under `~/.annotator/surfaces/<pid>.json`. Users set it up in the Mac app's Settings. Guide: `apps/chrome/README.md`.
- `apps/mac`: Annotator for macOS (SwiftUI on DesignKit, a Rust core and a Swift capture helper). Guide: `apps/mac/AGENTS.md` and `apps/mac/DEVELOPMENT.md`. Its `package.json` name is `annotator` and stays private.
- `package.json`: the bun workspace root. One `bun.lock` covers both parts. Bun 1.4.2.
- `.github/workflows`: `ci.yml` tests both parts.

The Mac core serves the annotation API and MCP while the app runs. The default
URLs are `http://127.0.0.1:29703/annotations` and `http://127.0.0.1:29703/mcp`.
The browser package keeps its own server. Keep their HTTP and store formats
compatible. The Mac build embeds only the two Markdown skills from
`packages/annotator/bin`. Do not import code across this boundary.

The Mac app's `annotator-core` embeds the built extension
(`apps/chrome/dist/extension`) at compile time. The bundle holds no `.js` file,
because the signer refuses JavaScript outside a Safari extension. Build
`packages/annotator`, then `apps/chrome`, before the Mac app. A release build
fails without the extension. The extension and the Rust helper share the
wire contract in `apps/chrome/src/shared/protocol.ts`.

`LICENSE` is at the root, and `packages/annotator/LICENSE` is a copy for npm. Keep them identical.

## Checks

The package, from `packages/annotator` (the root `check`, `build` and `test` scripts run the same):

```sh
bun install --frozen-lockfile
bun run check
bun run build
bunx playwright install chromium   # once
bun run test
```

The Chrome extension, from `apps/chrome`:

```sh
scripts/test.sh   # type checks, build and unit tests (Linux CI)
scripts/e2e.sh    # macOS only: real Chrome for Testing with the Rust helper (Mac CI)
```

The Mac app, from `apps/mac`:

```sh
bun run build                 # SwiftUI app; needs ~/apps/design-kit (see Mac guide)
scripts/test.sh               # Swift helper, Rust core, Swift bridge and dictation
scripts/build-app.sh --debug  # ad-hoc native bundle, no install; needs the built extension
scripts/snapshots.sh          # light and dark UI captures with made-up data
```

`scripts/install.sh` signs with the user's identity and installs into `/Applications`. Run it only on the user's Mac, and only when they ask.

## Build in nick-vm

Build, run and test the Mac app in the macOS VM `nick-vm`, never on Nick's Mac.
Checkouts live in `~/apps` there. Other agents build in the VM at the same time:

- Work in your own checkout or worktree.
- Build from the command line, with output in a git-ignored folder of your
  checkout. Do not open Xcode.app.
- Never kill or shut down Xcode, simulators, Metro or apps you did not start.
- Before a GUI step, run `mkdir /tmp/vm-gui.lock` in the VM (retry every 20 s)
  and `rmdir /tmp/vm-gui.lock` right after.

The full rules are under "Share the VM" in `~/apps/AGENTS.md`.

## Releases

- npm: `@nckrtl/annotator` is no longer published. There is no npm release workflow. Do not publish it.
- Mac app: there is no release workflow yet. Its releases will use tags like `mac-v0.1.0`.
- Do not bump versions, create tags, or publish unless the user asks.

## Writing

Write docs, comments and UI text in plain, brief English: short sentences, active voice.
