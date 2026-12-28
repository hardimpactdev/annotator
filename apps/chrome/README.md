# Annotator Chrome extension

An optional Chrome extension (MV3) for Annotator on macOS. It works on ordinary `http://` and `https://` tabs.

Without it, Annotator captures Chrome through macOS Accessibility. With it, `⌥⌘A` selects the exact page element and records its `webAnchor` v1 position. Chrome needs no `--remote-debugging-port` flag, no per-site Allow and no popup click.

The extension talks to a native helper. The helper is the Mac app's own `annotator-core`: Chrome starts it with the extension's origin as its first argument, and it then runs only as the helper. It needs no Node.js, Bun or checkout. Its code is `apps/mac/src-tauri/src/chrome_bridge` and `chrome_setup.rs`.

## Set up

1. In Annotator, open **Settings** and find **Chrome extension**. Click **Set up**.

   Annotator copies the extension to `~/Library/Application Support/com.nckrtl.annotator/chrome-bridge/extension`. It writes `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.nckrtl.annotator.chrome.json`, which points at `annotator-core` inside the app and allows only that extension's ID.

2. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose that folder. **Show in Finder** in Settings reveals it. You do this once.
3. Press `⌥⌘A` on any `http://` or `https://` tab.

Annotator never edits Chrome's preferences or profiles, and never turns on Developer mode.

To limit sites, use **Details → Site access** for **Annotator Chrome Bridge** in `chrome://extensions`. To pause, use the switch in the extension's popup.

## Updates

When an updated Annotator starts and a setup exists, it points the manifest at its own `annotator-core` and refreshes the extension files. It keeps the same folder, so the extension keeps its ID and you do not load it again. Chrome uses changed extension files after you click **Reload** in `chrome://extensions` or restart Chrome.

A setup made by the former Node installer moves over the same way. The updated app removes its launcher and Node files.

Annotator never creates a setup by itself.

## Remove

Click **Remove** in Settings. Annotator deletes its manifest, the `chrome-bridge` folder and its Chrome helper's surface files in `~/.annotator/surfaces`. It knows them by their `owner` mark. Other apps' surface files and your Chrome profile stay. Then remove **Annotator Chrome Bridge** in `chrome://extensions`.

## Privacy and security

- **Access controlled by Chrome.** The extension asks for `http://*/*` and `https://*/*` only: no `<all_urls>`, no `tabs` permission. Chrome enforces per-site withholding in **Site access**. It blocks restricted pages (`chrome://`, `chrome-extension://`, `file://`, the Web Store) and Incognito (`incognito: "not_allowed"`).
- **Only on `⌥⌘A`.** No content scripts load on pages, and nothing is added to the page's `MAIN` world. While Annotator is idle, the extension inspects nothing, stores no history and sends no URLs. The helper advertises only a local control endpoint (`surfaces: []`, `control`) in `~/.annotator/surfaces/<chromePid>.json`, mode `0600`.
- **Stops on dismissal.** `⌥⌘A` calls `POST /capture/activate`. The extension then measures only the active tab of the matching front window. Element probes run in the `ISOLATED` world, only while you hover or click. `Esc`, cancel or a finished selection calls `POST /capture/deactivate`. A 30 s lease and a check on the caller's process end a forgotten capture.
- **Bound to window, tab and document.** An active capture carries a session ID, a capture ID, a `generation`, a `documentGeneration` and the CoreGraphics `windowId`. Tab or window switches, navigation, zoom or bounds changes, revoked access and pauses end the surface, so stale hits fail.
- **Ambiguous viewports fall back.** A side panel, docked DevTools or pinch zoom makes the viewport offset unclear. The helper then declines, and Annotator uses Accessibility. The next `⌥⌘A` works again once the panel is closed.
- **Authenticated loopback API.** The helper listens only on `127.0.0.1`. Each session has a new random 256-bit bearer token, compared in constant time. The token is never logged or sent to the extension. The helper rejects any `Origin` or `Sec-Fetch-*` header, a wrong `Host`, method or path, a wrong token and bodies over 4096 bytes.
- **Little data.** No raw HTML leaves Chrome. Form fields, text areas, selects and `contenteditable` content never leave the page. URLs keep only origin and path: no userinfo, query or fragment. The extension takes no screenshots.
- **Clean exit.** When Chrome closes the pipe, the helper removes its surface file and exits. If it cannot write its idle surface file, for example on a full disk, it removes the file and exits too, so no stale surface stays. On stdout it writes only native messages. Logs go to stderr.

## Build

From the repository root:

```sh
bun run --cwd packages/annotator build
bun run --cwd apps/chrome build
```

This builds the unpacked extension in `apps/chrome/dist/extension`. The Mac app's `annotator-core` embeds this folder at compile time, so build it before the app. A release build of the Mac app fails without it.

## Verification

```sh
apps/chrome/scripts/test.sh   # type checks, build and extension unit tests
apps/chrome/scripts/e2e.sh    # macOS: real Chrome for Testing with the Rust helper
```

The end-to-end test needs `apps/mac/build/rust/debug/annotator` (`apps/mac/scripts/test.sh` builds it) or `ANNOTATOR_CORE_BIN`, and `bunx playwright install chromium`. It uses a separate profile and the shipped manifest unchanged. It covers real native messaging, two unrelated sites without clicks, no probes before activation or after dismissal, no idle URLs, reflow, zoom, navigation invalidation, per-site withholding, restricted pages, pause and resume, an unauthorized caller, and an unpacked 0.1.0 extension upgraded in place with the same ID and permissions.

The test gives the debug helper longer deadlines (`ANNOTATOR_TEST_DEADLINE_MS`), because a shared CI machine can freeze for a moment. It still fails when every activation or hit test misses the production deadline. Release builds ignore the variable.

The helper's own cases are Rust tests: `cargo test -- chrome_bridge chrome_setup` in `apps/mac/src-tauri`.
