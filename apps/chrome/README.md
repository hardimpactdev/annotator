# Annotator Chrome Bridge

Optional Chrome extension (MV3) and authenticated native companion bridge for ordinary Chrome tabs on macOS.

Without this bridge, Annotator captures Chrome with standalone macOS Accessibility. With this bridge enabled for an allowed site, Annotator captures exact DOM elements and `webAnchor` v1 coordinates without Chrome `--remote-debugging-port` flags.

## Privacy and security model

- **Opt-in per site.** The extension requests no broad host permissions (`<all_urls>` is absent) and no `tabs` permission. It requests access only when you click **Allow this site** in the popup for a specific `http://` or `https://` origin.
- **No ambient page bridge.** Zero content scripts load on pages. Zero globals or listeners are added to the page's `MAIN` world. Hit tests run strictly on demand in Chrome's `ISOLATED` world.
- **Bound to foreground window, tab, and document.** The companion writes `~/.annotator/surfaces/<chromePid>.json` (`0600`) with a per-session `sessionId`, monotonic `generation`, `documentGeneration`, and CoreGraphics `windowId`. Tab switches, window switches, navigations, revocations, or pauses immediately invalidate or remove the manifest so stale hits cannot pass.
- **Ambiguous viewports fall back safely.** If a side panel, docked DevTools, or pinch-zoom makes viewport offsets ambiguous (at publication or at hit time), the bridge declines the surface and Annotator macOS falls back to standalone Accessibility (and cross-checks `AXWebArea` when mapped). Closing the panel or dock recovers automatically.
- **Upgrade-resilient launcher.** The installed `annotator-chrome-host` launcher resolves Node.js >= 22 from explicit trusted, upgrade-stable paths (such as `~/.vite-plus/bin/node`, `/opt/homebrew/bin/node`, `/usr/local/bin/node`, `/usr/bin/node`) rather than versioned Cellar/`js_runtime` paths or an untrusted `PATH`.
- **Authenticated loopback endpoint.** The companion listens only on `127.0.0.1` with a random per-session 256-bit bearer token (never sent to the extension or logged). Requests with an `Origin` header, `Sec-Fetch-*` headers, wrong `Host`, wrong method/path, or invalid bearer token are rejected.
- **Data minimization.** No raw HTML leaves Chrome. Form inputs, textareas, selects, and `contenteditable` fields never leak values or text. Document URLs emit only `origin + pathname` (no userinfo, query parameters, or fragments). Incognito tabs are blocked (`incognito: "not_allowed"`). Broad screenshots are never taken by the extension; Annotator macOS crops tightly to the element and viewport bounds.

## Build and package

From the repository root:

```sh
bun run --cwd packages/annotator build
bun run --cwd apps/chrome build
```

This produces:

- Unpacked extension: `apps/chrome/dist/extension`
- Companion host: `apps/chrome/dist/companion/host.mjs`
- Versioned package: `apps/chrome/dist/packages/annotator-chrome-v0.1.0/` and `.zip`

## Safe activation (opt-in)

The installer sets up only the native messaging companion and Chrome's `NativeMessagingHosts` manifest. It never edits your Chrome profile, never enables Developer mode, and never replaces live apps.

1. Run the installer from the repo (or from an extracted versioned package):

   ```sh
   apps/chrome/scripts/install.sh
   ```

   It installs the companion under `~/Library/Application Support/com.nckrtl.annotator/chrome-bridge/` and writes `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.nckrtl.annotator.chrome.json` locked to the exact extension ID.

2. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select the printed extension path (`~/Library/Application Support/com.nckrtl.annotator/chrome-bridge/extension`).
3. Visit a page you want to annotate, click the **Annotator Chrome Bridge** toolbar icon, and click **Allow this site**.
4. Use Annotator (`⌥⌘A`) on that tab. Pause the bridge or click **Revoke** anytime to return immediately to standalone macOS Accessibility capture.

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

Runs TypeScript checks, build, unit/security suites, and an isolated headless Chrome/Chromium profile end-to-end test (separate `--user-data-dir`, real Native Messaging, real MV3 extension, reflow verification, navigation invalidation, unsupported/disabled fallback, and unauthorized caller denial).
