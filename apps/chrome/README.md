# Annotator Chrome Bridge

Optional Chrome extension (MV3) and authenticated native companion bridge for ordinary `http://` and `https://` tabs on macOS.

Without this bridge, Annotator captures Chrome with standalone macOS Accessibility. With this bridge set up once, pressing Annotator's hotkey (`⌥⌘A`) immediately inspects the active Chrome tab's DOM elements and `webAnchor` v1 coordinates without Chrome `--remote-debugging-port` flags, per-site Allow clicks, or routine popup interaction.

## Privacy and security model

- **One-time `http://` / `https://` access, controlled by Chrome.** The extension declares `host_permissions` for `http://*/*` and `https://*/*` only (no `<all_urls>`, no `tabs` permission). Chrome enforces per-site withholding/revocation in `chrome://extensions` (Site access), and blocks restricted pages (`chrome://`, `chrome-extension://`, `file://`, Chrome Web Store) and Incognito (`incognito: "not_allowed"`).
- **Strictly on-demand on `⌥⌘A`.** Zero content scripts load on pages. Zero globals or listeners are added to the page's `MAIN` world. While Annotator is idle, the extension performs zero DOM or element inspection, stores no browsing history, and sends no page URLs to the companion. Only a minimal local control endpoint (`surfaces: []`, `control`) is advertised in `~/.annotator/surfaces/<chromePid>.json` (`0600`).
- **Stops immediately on dismissal or cancel.** When you press `⌥⌘A`, Annotator calls `POST /capture/activate` on the companion, which measures only the matching foreground Chrome window's active tab. Element probes (`ISOLATED` world) run only during hover/click. Dismissing, cancelling (`Esc`), or finishing selection immediately calls `POST /capture/deactivate`, clearing the active surface and stopping inspection (with a short inactivity/caller-liveness lease as a backstop).
- **Bound to foreground window, tab, and document.** Active captures carry a per-session `sessionId`, `captureId`, monotonic `generation`, `documentGeneration`, and CoreGraphics `windowId`. Tab switches, window switches, navigations, zoom/bounds changes, revocations, or pauses immediately invalidate the active surface so stale hits cannot pass.
- **Ambiguous viewports fall back safely.** If a side panel, docked DevTools, or pinch-zoom makes viewport offsets ambiguous (at activation or at hit time), the bridge declines the surface and Annotator macOS falls back to standalone Accessibility (and cross-checks `AXWebArea` when mapped). Closing the panel or dock works on the next `⌥⌘A`.
- **Optional pause.** Clicking the toolbar icon is never required for capture, but you can open the popup anytime to check status or pause the bridge (which disconnects the companion and removes `~/.annotator/surfaces/<chromePid>.json`).
- **Upgrade-resilient launcher.** The installed `annotator-chrome-host` launcher resolves Node.js >= 22 from explicit trusted, upgrade-stable paths (such as `~/.vite-plus/bin/node`, `/opt/homebrew/bin/node`, `/usr/local/bin/node`, `/usr/bin/node`) rather than versioned Cellar/`js_runtime` paths or an untrusted `PATH`.
- **Authenticated loopback endpoint.** The companion listens only on `127.0.0.1` with a random per-session 256-bit bearer token (never sent to the extension or logged). Requests with an `Origin` header, `Sec-Fetch-*` headers, wrong `Host`, wrong method/path, or invalid bearer token are rejected on `/capture/activate`, `/capture/deactivate`, and `/hit-test`.
- **Data minimization.** No raw HTML leaves Chrome. Form inputs, textareas, selects, and `contenteditable` fields never leak values or text. Document URLs emit only `origin + pathname` (no userinfo, query parameters, or fragments). Broad screenshots are never taken by the extension; Annotator macOS crops tightly to the element and viewport bounds.

## Build and package

From the repository root:

```sh
bun run --cwd packages/annotator build
bun run --cwd apps/chrome build
```

This produces:

- Unpacked extension: `apps/chrome/dist/extension`
- Companion host: `apps/chrome/dist/companion/host.mjs`
- Versioned package: `apps/chrome/dist/packages/annotator-chrome-v0.2.0/` and `.zip`

## Setup (one-time)

The installer sets up only the native messaging companion and Chrome's `NativeMessagingHosts` manifest. It never edits your Chrome profile, never enables Developer mode, and never replaces live apps.

1. Run the installer from the repo (or from an extracted versioned package):

   ```sh
   apps/chrome/scripts/install.sh
   ```

   It installs the companion and unpacked extension under `~/Library/Application Support/com.nckrtl.annotator/chrome-bridge/` and writes `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.nckrtl.annotator.chrome.json` locked to the exact extension ID.

2. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select the printed extension path (`~/Library/Application Support/com.nckrtl.annotator/chrome-bridge/extension`).
3. Press `⌥⌘A` in Annotator on any `http://` or `https://` tab. No per-site Allow or toolbar click is required.
4. To limit or revoke specific sites, use Chrome's **Details → Site access** settings for **Annotator Chrome Bridge**. To pause globally, toggle the switch in the optional popup.

## Upgrading from 0.1.0

Upgrading preserves the exact install directory (`~/Library/Application Support/com.nckrtl.annotator/chrome-bridge/extension`) and unpacked Extension ID, and drops the old `0.1.0` per-site allowlist automatically.

1. Run `apps/chrome/scripts/install.sh` (and install the updated Annotator macOS build that supports on-demand capture activation).
2. Open `chrome://extensions` in Chrome and click **Reload** on **Annotator Chrome Bridge** (version updates to `0.2.0`).
3. Confirm the extension stays enabled with Site access set to **On all sites** (re-enable once if Chrome pauses it for the added `http://*/*` and `https://*/*` host permissions).
4. Press `⌥⌘A` on any ordinary website.

To check status without printing secrets:

```sh
node apps/chrome/dist/companion/cli.mjs status
```

## Uninstall

```sh
apps/chrome/scripts/uninstall.sh
```

Then remove **Annotator Chrome Bridge** in `chrome://extensions`. Uninstall removes the native messaging manifest, the installed `chrome-bridge` directory, and any Chrome surface manifests while leaving non-Chrome surfaces and your Chrome profile untouched.

## Verification

```sh
apps/chrome/scripts/test.sh
```

Runs TypeScript checks, build, unit/security suites, and an isolated headless Chrome for Testing end-to-end test using the shipped manifest unchanged (separate `--user-data-dir`, real Native Messaging, two fresh unrelated sites without allowlist or popup clicks, zero probes before activation or after dismissal, zero idle URLs, reflow verification, navigation invalidation, per-site withholding and restricted-page fallback, 0.1.0 -> 0.2.0 upgrade verification, and unauthorized caller denial).
