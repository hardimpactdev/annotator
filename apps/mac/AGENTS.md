# Annotator for macOS

A native macOS menu bar app that lets the user annotate anything on screen.
They press a hotkey, hover, and see the UI element under the cursor
highlighted. They click it, type or dictate a comment, and submit. The app
captures a screenshot and the element's accessibility details, then posts the
annotation to the same queue the web annotator (`@nckrtl/annotator`) uses.
Coding agents claim the queue, make the change, and mark each item done.

It is the system-wide version of the web annotator. It works on native apps,
Electron apps, browsers and anything else on screen.

The app uses SwiftUI on DesignKit, a Rust service process and a Swift capture
helper. Read this file before you change it.

## Status and scope

- Repo: `apps/mac` (this folder) in the public `nckrtl/annotator` monorepo,
  checked out at `~/apps/annotator`. The root `AGENTS.md` covers the layout
  and the release rules.
- The web package lives in `packages/annotator`. Do not change it from here.
  The Rust core serves the same HTTP API. Embed only `bin/SKILL.md` and
  `bin/QUEUE-SKILL.md` from the web package at build time.
- The current app includes project routing. It does not start or configure
  agent sessions. "Copy prompt" is the only handoff: the user pastes it into
  any agent, which claims and completes annotations over the server's HTTP API.
  A project's instructions are appended to its prompt.
- The UI conversion is authorized. No webview is needed in the Mac app.

## Users and principles

- The user is the only user. Optimize for their workflow, not for
  distribution: no App Store, no notarization, no auto-update.
- Loud failures. If a permission is missing, the server is down, or a capture
  fails, say so in the UI. Never fail silently or fall back without telling.
- Deterministic and simple. No speculative abstractions, no legacy or
  compatibility code. Keep the code small enough to read in one sitting.
- Independent. It must not depend on T3 Code, Orbit or any other app. It only
  needs an annotation server URL.
- Write text (UI, comments, docs) in plain, brief English: short sentences,
  active voice.

## How it works

1. **Toggle.** A global hotkey (default ⌥⌘A, configurable) or the menu bar
   item turns annotate mode on and off. Esc turns it off.
2. **Overlay.** In annotate mode, one borderless transparent `NSPanel` per
   screen covers the display above everything, open menus included, like the
   system screenshot tool. Nothing takes focus, so open menus stay open. The
   helper first maps the element tree of the focused app's focused window and
   of open menus and flyouts (1.5 s budget; an unfinished window stays live),
   then captures every display, then shows the overlay over that frozen screen.
   Menus stay visible and selectable after the comment panel takes focus. It takes mouse events, so
   clicks do not reach the app underneath. It draws a highlight rectangle
   around the hovered element and a small label: app name, role and title.
3. **Hit test.** On mouse move, find the element under the cursor:
   - Use `CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID)` to
     get the topmost on-screen window at the point, skipping the helper's
     windows (match `kCGWindowOwnerPID` against the helper's pid) and windows at
     system layers that are not content (Dock, overlays). Open menus, the menu
     bar and status menus count, so they can be annotated.
   - Create `AXUIElementCreateApplication(pid)` for that window's owner and
     call `AXUIElementCopyElementAtPosition(appElement, x, y)`. Do not use the
     system-wide element: our own overlay is on top and would be hit.
   - Read `kAXRoleAttribute`, `kAXSubroleAttribute`,
     `kAXRoleDescriptionAttribute`, `kAXTitleAttribute`,
     `kAXDescriptionAttribute`, `kAXIdentifierAttribute`,
     `kAXValueAttribute` (truncate), `kAXHelpAttribute`, `kAXPositionAttribute`
     and `kAXSizeAttribute`. Walk `kAXParentAttribute` up to the window to
     build the element path. For web content (`AXWebArea` in `WKWebView`,
     Electron, Safari, Chrome), also read `AXDOMIdentifier`, `AXDOMClassList`,
     `AXURL` and `AXDocument` (in both live hit tests and frozen-tree mapping),
     preserving the parent desktop app context and full AX `elementPath`.
   - With the optional Chrome extension set up, Chrome tabs publish an idle
     capture control in `~/.annotator/surfaces/<chromePid>.json`. See
     "Chrome extension" below.
   - Offscreen-rendered webviews (such as CEF painting to a GPU canvas) expose
     no `AXWebArea`. Any desktop app can advertise active webview rects in
     `~/.annotator/surfaces/<pid>.json` with a loopback-only `hitTestUrl` and
     bearer token. Annotator queries matching surfaces on hover and selection
     (150 ms timeout) and falls back cleanly to Accessibility on miss, error,
     or timeout. See [docs/surfaces.md](docs/surfaces.md) for the exact
     manifest and HTTP contract.
   - Electron apps expose an empty tree until asked. When the owner is an
     Electron app, set `AXManualAccessibility` to true on the app element once
     per pid. Do not set `AXEnhancedUserInterface` (it breaks window
     animations in some apps).
   - If no element comes back, or the element has no usable frame, fall back to
     the window frame. Label it as a window-level annotation; do not hide that.
   - Throttle hit tests (about 30 per second) and run them off the main
     thread. Accessibility calls can block on a hung app; use
     `AXUIElementSetMessagingTimeout` (about 0.25s).
4. **Region mode.** Hold ⌥ while dragging to annotate a free rectangle instead
   of an element. Use it for canvas apps, games and other UI without
   accessibility data.
5. **Comment.** Open a key comment panel above the overlay. Keep hovering and
   selecting outside the panel. Another selection hands the previous comment
   to the core for background submission. Return or ⌘↩ submits and keeps
   selection active. Esc or Close discards the active draft and exits.
6. **Capture.** Use ScreenCaptureKit, with `SCScreenshotManager` and an
   `SCContentFilter` for the display. Capture the element frame plus a 24pt
   margin. Exclude the overlay, comment and notice panels from live captures
   and frozen screens. Keep the library and menu selectable. Encode as
   JPEG (quality about 0.8) and downscale if needed to keep the request under
   the server's 10 MiB limit. Cut the image from the frozen screen, so it shows
   what the user saw, open menus included. Without one, capture right before you
   show the comment panel.
7. **Submit.** POST the record (below) to the server. Show success or the
   server's error in the panel. Keep a local copy until the POST succeeds, so a
   down server does not lose the comment.
8. **Queue.** The menu bar menu shows open, in-progress and done counts, the
   latest items with their app and comment, and a link to open the server
   URL. Subscribe to `GET <base>/events` (server-sent events) for live
   updates; fall back to polling `GET <base>` every 3s if the stream drops,
   and show "server unreachable" after three failed polls.

## Annotation server contract

Nick, 2026-10-15: On launch and hourly, the Rust core deletes finished (`done`)
annotations older than 24 hours from every project on the configured server,
including Conn and T3 Code. Use `completedAt`, or `createdAt` only when completion
time is absent. Never automatically delete todo, in-progress or question records.
Validate the server identity, use `DELETE <base>/<id>`, and log counts and annotation
numbers without comment text. Retention tests use temporary servers, never live data.
When the launch pass cannot reach the server, it runs again after the next
successful queue load. The app counts `cancelled` records as finished, but
retention deletes only `done` ones.

The Rust core runs the built-in server at `http://127.0.0.1:29703/annotations`.
It needs no checkout, Node.js or Bun at runtime. An HTTP URL with host
`127.0.0.1` or `localhost` and path `/annotations` selects the local port.
Other valid URLs select a remote queue. Saving a change switches servers.
Settings shows startup errors. Keep comments queued until the core owns
both the listener and the store.

The same listener serves Streamable HTTP MCP at `http://127.0.0.1:29703/mcp`.
Copy the URL from Settings. Agents can list, get, claim, complete and release
annotations while the app is open. See [the process guide](docs/port.md)
for claim holders and storage. The server binds only to IPv4 loopback.
It sends events for API changes. Hand edits appear on the next read.

Endpoints, all JSON with `Content-Type: application/json`:

| Request | Meaning |
| --- | --- |
| `GET <base>` | `{data: Annotation[], meta: {service: "@nckrtl/annotator", lastNumber, ...}}`. Check `meta.service` to confirm the server. The app sends `?screenshots=0` to leave screenshots out. Older servers ignore it, so the app also drops them itself. |
| `GET <base>/<id>` | `200 {data: Annotation}` or `404`. The app reads one screenshot this way and checks `data.id`. Older servers answer `405`; on any status but 200 or 404 the app reads the full list instead. |
| `GET <origin>/health` | `{ok: true, service: "@nckrtl/annotator"}` (older servers: `{ok: true}`). The core checks the service before taking over a verified legacy listener. |
| `POST <base>` | Create. Body must have `id` (client-generated, see below) and a non-empty `comment`. The server adds `number`, `status: "todo"`, `createdAt`, `revision`. Re-posting the same `id` returns the existing record (200), so retries are safe. `410` means the record was deleted; do not resend. `413` means over 10 MiB. |
| `GET <base>/events` | Server-sent events on any change. |
| `POST <base>/claim` | Agents claim work. Not used by this app. |
| `POST <base>/complete`, `/release` | Agents finish or hand back work. Not used by this app. |
| `DELETE <base>/<id>` | Remove one record. |
| `GET <base>/skill` | The agent instructions for draining the queue. |

The server accepts ids matching `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$`
(`validId` in `packages/annotator/bin/store.mjs`). Use a lowercase UUID string.

Record this app posts. The first group are the fields the web annotator and
existing agents already read; keep their meaning. The `native` object is new.

```json
{
  "id": "6f1c…-uuid",
  "timestamp": 1791400000000,
  "comment": "The sidebar title is clipped",
  "element": "AXStaticText \"Inbox\"",
  "elementPath": "AXWindow \"Mail\" > AXSplitGroup > AXOutline > AXRow > AXStaticText \"Inbox\"",
  "url": "app://com.apple.mail",
  "pathname": "Mail — Inbox",
  "boundingBox": {"x": 120, "y": 340, "width": 180, "height": 22},
  "screenSize": "3024px, 1964px",
  "screenshot": "data:image/jpeg;base64,…",
  "native": {
    "app": {"name": "Mail", "bundleId": "com.apple.mail", "pid": 812},
    "window": {"title": "Inbox", "id": 4711, "frame": {"x": 0, "y": 38, "width": 1512, "height": 944}},
    "ax": {
      "role": "AXStaticText", "subrole": null, "roleDescription": "text",
      "title": "Inbox", "description": null, "identifier": null, "value": null,
      "path": ["AXWindow \"Mail\"", "AXSplitGroup", "AXOutline", "AXRow", "AXStaticText \"Inbox\""]
    },
    "webUrl": null,
    "mode": "element",
    "project": null
  }
}
```

- `boundingBox` is in global screen points with a top-left origin (the
  accessibility and CoreGraphics convention). AppKit uses a bottom-left
  origin per screen; convert in one tested helper, and use it everywhere.
- `url`: the web page URL when the element is web content (`AXURL` of the web
  area), otherwise `app://<bundleId>`. `pathname`: the window title.
- `mode`: `element`, `window` (fallback) or `region`.
- `project`: the name of the first matching route, or Inbox when none matches.

## Chrome extension

The optional extension lives in `apps/chrome` (TypeScript). Its native helper is
this app's `annotator-core`. Chrome starts it with `chrome-extension://<id>/` as
the first argument. `main` checks that before any setup: helper mode
(`src-tauri/src/chrome_bridge`) starts no annotation server, hotkey, capture
helper or command loop. It speaks native messages on stdin and stdout and serves
`/capture/activate`, `/capture/deactivate` and `/hit-test` on `127.0.0.1` with a
new 256-bit bearer token per session. Stdout carries only native messages; logs go
to stderr. When Chrome closes stdin, it removes its surface file and exits.

`src-tauri/src/chrome_setup.rs` owns the setup. Settings > Chrome extension sets
it up, shows its status, reveals the extension folder and removes it.
`src-tauri/build.rs` embeds every file of `apps/chrome/dist/extension` in
`annotator-core` with `include_bytes!`, so the bundle has no loose extension files
and no `.js` file. Cargo rebuilds when a file there changes. A release build fails
without the complete extension; a debug build then has none, and Settings says so.
`src-tauri/src/chrome_setup/extension_files.rs` decides what is complete, and
`scripts/check-bundle.sh` uses the same rule. `ANNOTATOR_CHROME_EXTENSION_DIR`
points both at another folder.
Setup writes the embedded files to
`~/Library/Application Support/com.nckrtl.annotator/chrome-bridge/extension` and
writes Chrome's `NativeMessagingHosts/com.nckrtl.annotator.chrome.json`. The
manifest points at `annotator-core` in the running bundle, and `allowed_origins`
lists only that folder's extension ID. The ID comes from the folder's real path,
so the folder never moves. At launch, the core updates an existing setup whose
path or files are out of date, including one from the former Node installer.
It never creates one. Extra, missing or changed files count as out of date. An
update writes a new folder beside the old one and swaps it in, so a failed write
leaves the old folder whole. Removal deletes only Annotator's manifest, folder and the
helper's surface files, which carry `control.owner` = `com.nckrtl.annotator.chrome`.
A file of the former Node helper counts only with its exact shape, while its PID
is a browser or gone. Settings rereads the status every 2 s while it is open.
Never edit Chrome preferences, profiles or Developer mode.

## Dictation

Operator is the only dictation app. Its bundle ID is `com.nckrtl.operator`, its
Local API is fixed at `http://127.0.0.1:12321`, and its token is in
`~/Library/Application Support/com.nckrtl.operator/control.json`. Annotator sends
the token in the `X-Operator-Token` header. Never send that token to another endpoint.

Rust owns drafts and caller sessions. POST to `/dictate/start`, `/dictate/stop`,
`/dictate/wait` and `/dictate/cancel` with `{"session":"<id>"}`. Use the annotation
ID first and append `-2`, `-3` and so on for retries. Never use the clipboard.
Allow 2 s for status, 5 s for start, 3 s for cancel and 125 s for stop or wait.

Serialize start and cancel. A successful start detaches the previous recording.
Wait for that transcript in the background. If the new start fails or is off,
stop the previous recording by ID. If the connection drops or times out on
start or stop, cancel only the unconfirmed session. A failed wait cannot
cancel a detached recording. Before saving a background draft, wait for
Swift's final text and screenshot choice for that ID. Show active errors
beside the editor and background errors in a nonactivating notice.

Keep Escape registered and the overlay active through idle pauses, selection
and submission. Exit on Escape, Close or the toggle. Cancel only the active
recording. EOF and parent exit also stop the helper.

Settings store `operatorEnabled` and `operatorAutoStart`. Never log tokens,
response bodies or comment text.

## Permissions

- **Accessibility:** needed for the hit test. Check
  `AXIsProcessTrustedWithOptions` on launch. If it is missing, show a clear
  onboarding window with a button that opens the right Settings pane
  (`x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`).
- **Screen Recording:** needed for capture. Check with
  `CGPreflightScreenCaptureAccess`, request with
  `CGRequestScreenCaptureAccess`. macOS may need an app relaunch after the
  grant; say so.
- Grants are tied to the bundle id and the code signature. Unsigned or
  ad-hoc-signed rebuilds lose them and prompt again. Always sign with the same
  identity (see Build).
- The global hotkey uses Carbon `RegisterEventHotKey`, which needs no
  permission. Do not use a `CGEventTap`; it would need Input Monitoring.

## UI decisions (DesignKit conversion)

Follow `~/apps/design-kit/DESIGN.md` draft 2. DesignKit requires macOS 26.
The local package is `~/apps/design-kit/DesignKit`; set `DESIGN_KIT_PATH` to
use another checkout. Do not copy its controls into this repository.

- Library and detail: one SwiftUI `Window`, hidden title bar, `KitWindowChrome`,
  `KitShell` with a 220 pt sidebar, a 300 pt list and a detail column. The default
  size and minimum size come from DesignKit. Screenshots are native images.
- Settings and Projects: pages in the shell, not separate windows. Settings
  uses `KitGroup` and `KitRow`. The project editor is a `KitSheet`.
- Menu: SwiftUI `MenuBarExtra` with window style. Library, Projects and Settings
  provide the full queue, server and prompt controls.
- Comment: SwiftUI hosted in an activating, key-capable AppKit `NSPanel` and visible over full-screen apps. `NSTextView` preserves input methods,
  Return to submit, Shift-Return for a line, and Escape to cancel.
- Permissions: a frosted SwiftUI prompt in an AppKit window.
- Overlay: keep the existing AppKit panels, hit testing, region selection and
  ScreenCaptureKit capture. Its neutral outline has a contrasting halo, so it
  stays visible on arbitrary content. It is desktop content, not a web page.
- Browser annotation canvas: stays in the independent package. The Mac app
  exchanges records over HTTP. Keep the two implementations independent.
- No Mac surface is a web page, so Tauri and React are removed from the Mac app.
- Notices always sit inside a `KitGroup`, with primary text. Only the icon
  carries warning or error color; never use tinted notice boxes.
- Identity: use DesignKit’s supplied Annotator mark, including in the comment
  and permission panels. Do not redraw the logo with a generic edit icon.
  Numbered tiles recur in the library. Controls and shell come from DesignKit.

```
app/                  # SwiftPM: AnnotatorApp (SwiftUI/AppKit), AnnotatorCore (Foundation)
src-tauri/            # historical directory name; now a plain Rust executable, no Tauri
native/               # Swift capture helper and its UI-free record/geometry target
scripts/              # build, sign, install, test, UI snapshots
Snapshots/designkit/  # generated light/dark UI captures (ignored by git)
docs/port.md          # process contracts
```

Rust keeps settings, HTTP, SSE/polling, queue, pending/retry storage, routing,
agent prompts and Operator serialization. It imports neither SwiftUI nor AppKit.
`AnnotatorCore` keeps JSON framing, the pipe client and dictation display state;
it imports neither SwiftUI nor AppKit. Only the UI target owns windows, Carbon
shortcuts, focus and file pickers.

The SwiftUI host starts `Contents/Resources/annotator-core` over inherited
stdin/stdout pipes. The core directly spawns
`Contents/Helpers/AnnotatorNative.app/Contents/MacOS/annotator-native`. The helper has its
own `com.nckrtl.annotator.native` bundle ID and LSUIElement flag, matching its existing signing
ID. Keep the inherited TCC responsibility; never launch the helper through LaunchServices.
Sign its bundle before signing the host. The installer terminates only the running application
whose executable path matches the installed host, then waits for that PID.
The host protocol uses pipes. The helper skips itself and the core in hit testing
and capture. It also excludes the host's transient panels from screenshots.
The comment hides the library unless the annotation is of
Annotator itself. Closing the host's pipe stops the core
and its helper. A core failure is visible and fails all outstanding requests.

Bundle id stays `com.nckrtl.annotator`; `LSUIElement` remains true. Settings,
project routes and pending comments keep their existing locations.

## Build and install

```sh
bun install --frozen-lockfile
bun run build                  # type-check and build SwiftUI
scripts/test.sh                # helper, Rust, bridge and dictation tests
scripts/build-app.sh --debug   # build/debug/Annotator.app; ad-hoc signing
scripts/build-app.sh           # build/release/Annotator.app; Nick's identity
scripts/install.sh             # Nick's Mac only, only when explicitly asked
```

Builds copy DesignKit’s Heroicons resource bundle, the Rust core and the capture
helper into the app. The core embeds the built Chrome extension. Build it first:
`bun run --cwd packages/annotator build && bun run --cwd apps/chrome build`. `sign-app.sh` signs the two child executables before signing
the app with the hardened runtime. The identity remains
`Apple Development: Nick Retel (G9Y9TT23QF)`, or `SIGNING_IDENTITY`.
An unsigned/ad-hoc VM build does not inherit Nick's permission grants.
The app is not sandboxed. Entitlements stay empty.

`install.sh` builds the signed release, replaces `/Applications/Annotator.app`,
registers it and starts it. Do not run it on the VM. Do not reset privacy grants
or change signing identities as a shortcut for testing.

CI checks out the public `hardimpactdev/design-kit` repository and sets
`DESIGN_KIT_PATH` to its `DesignKit` package. The checkout needs no deploy key
and does not persist credentials.

Mac CI has two parallel jobs and a gate:

- `mac-native` builds and tests the app and checks the bundles. It runs on
  GitHub-hosted `macos-latest`. When the repository variable
  `ORBIT_STUDIO_CI_ENABLED` is `true`, trusted runs use the self-hosted
  `orbit-studio` runners instead. Forks never do. A self-hosted run keeps its
  Cargo, rustup, build and temp files under `RUNNER_TEMP`, and links
  `apps/mac/build` there. It skips the Rust cache, and deletes these files and
  the checkout at the end.
- `chrome-e2e` runs `../chrome/scripts/e2e.sh` on GitHub-hosted `macos-26`.
  Chrome for Testing 151 crashes on the headless macOS 27 `orbit-studio` runners
  when the test closes a window.
- `mac` is the required check `Mac app: build and test`. It passes only when both
  jobs succeed.

## Verification

- `scripts/test.sh`: capture geometry and redaction; Rust HTTP/queue/retry,
  routing, prompts, Operator and the Chrome helper and setup; Swift pipe framing
  and dictation races. It builds the debug core first: two Swift contract tests
  run it as Chrome's helper.
- `scripts/test-bundle-checks.sh <debug app> <unsigned app>`: the bundle checks
  refuse a `.js` file, and a release core build fails without the complete
  extension. A debug build from an extension without `popup.css` compiles and
  passes the debug app check. CI runs it after the unsigned release bundle.
- `../chrome/scripts/e2e.sh`: real Chrome for Testing with the built extension
  and the debug core as its helper.
- `scripts/smoke-core.py`: real Rust core, temporary home and loopback server,
  controlled helper fixture. Checks port conflicts, safe takeover, immediate
  relaunch, SIGTERM and EOF, saved settings, permission and hotkey events,
  capture-to-submit, routing, screenshots, live queue, offline retry, deletion,
  malformed commands and cleanup on EOF. No user data or server is used.
- `scripts/snapshots.sh [absolute-output-directory]`: debug-only demo data;
  no helpers, servers or user settings. Captures every page, panel, editor,
  empty/error state and minimum-size layout in light and dark. ScreenCaptureKit’s
  current-process API captures the actual windows, including glass and native
  chrome, without a Screen Recording grant.
- Real capture and dictation still require granted macOS permissions and a
  running Operator. Check hover/click, Option-drag, Escape, mid-recording handoff,
  multi-display placement and full-screen panels on a signed installation.

Logs: `~/Library/Logs/Annotator/annotator.log`. Past 1 MB it moves to
`annotator.previous.log`. Settings:
`~/Library/Application Support/com.nckrtl.annotator/settings.json`.

## Original delivery phases

Phase 1 is implemented: menu bar item, hotkey, permission onboarding,
overlay with element highlight and window fallback, region mode, comment panel,
capture, POST with local retry, live queue counts in the menu, settings
(server URL, hotkey, Operator dictation). Dictation button if it stays small.

Possible follow-ups (project routing is already implemented):
- Pins: numbered markers for open annotations, shown on the overlay over the
  window they belong to (store window id and the position relative to the
  window). Hide them when that window is not on screen; hide them when
  content moves.
- Project routing: rules in `~/.config/annotator/routes.json` map an app's
  bundle id (set with "Use last annotated app") and a URL prefix to a project
  name and root folder. When both are set, both must match; the first matching
  project wins. Set `native.project` on each record. Unmatched records go to
  the Inbox. Agents filter on it.
- Full-window screenshot next to the element crop.

## Prior art to read

- `packages/annotator/`: the web annotator. Read `bin/serve.mjs`,
  `bin/store.mjs` and `bin/QUEUE-SKILL.md` (how agents drain the queue). Match
  its comment and pin behavior where it applies.
- `~/apps/conn/apps/desktop/src/snapShot/`: Conn's (the T3 Code fork's) SnapShots feature
  (TypeScript). `MacSnapShot.ts` and `SnapShotAccessibility.ts` read window
  accessibility context and capture regions on this Mac. Use them as a
  reference for what works; do not copy the Node approach.
