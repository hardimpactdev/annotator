# Development

The Mac UI is SwiftUI on the shared DesignKit. See [AGENTS.md](AGENTS.md) for
surface decisions, build requirements and verification limits.

```sh
# Clone the private shared kit beside this repository, if missing.
git clone https://github.com/nckrtl/design-kit ~/apps/design-kit
bun install --frozen-lockfile
scripts/build-app.sh --debug
open build/debug/Annotator.app
scripts/test.sh
scripts/smoke-core.py
scripts/snapshots.sh
```

`DESIGN_KIT_PATH` can override the package path. macOS 26 and Swift 6.2 or newer
are required. The private npm workspace remains named `annotator`.

Only run `scripts/install.sh` on Nick's Mac when asked. It builds a release with
his signing identity, installs it in `/Applications`, and preserves the bundle id.
The debug build stays in this checkout and is signed ad hoc.

The Rust source directory retains its historical name, `src-tauri`; it no longer
depends on Tauri. Its command handlers and events are carried by inherited JSON
pipes. See [docs/port.md](docs/port.md). The npm package and its browser canvas
remain independent.

Debug demo mode uses made-up data and does not start the core or capture helper:

```sh
ANNOTATOR_UI_DEMO=1 build/debug/Annotator.app/Contents/MacOS/Annotator
```

Add `ANNOTATOR_UI_SNAPSHOTS=/absolute/directory` to capture all views and quit.
`scripts/snapshots.sh` builds first and sets both values. Inspect every light/dark
pair before handing back a UI change. Captures use ScreenCaptureKit’s current-process API. Full-screen behavior and
capture of other apps need a signed, permission-granted app.

## Neutral appearance

`bash scripts/check-menu.sh [absolute-output-directory]` checks the menu's own
fitting size, its empty and overflowing states, and navigation after closing the
main window. It captures light and dark
windows at 2× with demo data. It also captures the actual menu-bar item view,
including the count, in idle and annotating states in both appearances. These are
transparent crops of the system-hosted item, not full desktop captures.
It calls navigation directly; it does not replace
clicking the real status item and its actions. The older snapshot runner supplies
a fixed window size and cannot detect a collapsed menu-bar dropdown.

Every app uses DesignKit's fixed neutral appearance: ink primary actions and neutral
selection. Settings has no Theme section or accent picker. Switches are system green
when on; iOS uses the native full size and macOS keeps the compact DesignKit size.
Old stored accent preferences are unused and left in place.

## Icon dependency verification — 2026-10-13

Branch `remove-phosphor`, using DesignKit `949e84f`. Removed the obsolete icon
package pin and updated the bundle documentation. Production icons are unchanged.

`scripts/build-app.sh --debug` passed, including the SwiftUI host, Swift capture
helper, Rust core and deep/strict ad-hoc signature verification. Existing tests
passed: 27 Swift helper tests, 7 Swift app tests, and 84 Rust tests (one existing
ignored test). The app contains the Heroicons catalog and license and no removed
icon package bundle. Logs: `build/remove-phosphor/`.

## Projects

Projects is a regular sidebar item. Its A–Z list shares annotation entry rows and
Vault's 220 pt sidebar, 300 pt list, detail header, and empty state. Use + to add a
project, Edit to change its name, folder, instructions, app or URL prefix. The
instructions are appended to the project's agent prompt. The detail menu keeps the
agent prompt, routing priority and deletion. The list menu keeps the all-annotations
and inbox prompts. Annotator starts no agent sessions; paste a copied prompt into any
agent.

View annotations opens that project's filtered list. Its back button returns to
the selected project. ⌘F searches the current collection; arrow keys select rows.
Routing priority remains file order, independent of A–Z display order. Route earlier
and Route later change that priority. Existing annotations retain their captured
project name after a rename, and remain on the server after project deletion.

The demo snapshot runner includes populated and empty project lists, no selection,
selected details, zero counts, add/edit forms, minimum size, and filtered annotations
in light and dark. The core smoke test checks project CRUD, field preservation,
routing priority, and retention of annotations after deleting a project.

To keep verification builds under the ignored build folder, use Swift's
`--scratch-path build/swift-app` (or `build/swift-native`) and
`CARGO_TARGET_DIR="$PWD/build/rust"`. The smoke test accepts that Cargo target path;
set `TMPDIR` to a directory under `build` for its isolated fixtures.

The menu-bar label uses DesignKit’s supplied Annotator idle and active glyphs
through `KitBrandImages.menuBarIcon`, with the open queue count beside it.
The comment and permission panels use `KitBrandMark(.annotator)`. App icons
come from DesignKit’s `BrandExport` (`SPECIMEN_EXPORT_BRANDS`) and `iconutil`;
they use the same supplied mark. Generic edit icons remain action symbols.

## Operator and overlay recovery

Use `scripts/test.sh`, `scripts/smoke-core.py`, and `scripts/check-dictation.sh`.
The last check launches the real comment panel through LaunchServices with a fake
API and made-up text. It checks frontmost PID, first responder, missing-paste
recovery, typing, and Escape. It needs an unlocked VM desktop; loginwindow owning
focus correctly fails the check before an API start. It does not record audio.

`scripts/snapshots.sh` includes the Operator Settings section and the missing-paste
error in light and dark. ScreenCaptureKit cannot capture these windows while the
VM desktop is locked. Native Operator audio-to-paste verification additionally
needs its helpers, models, Accessibility permission, and an unlocked desktop.
`operator-headless` explicitly does not paste, so it cannot verify comment focus.

Selection now ends when a target is picked. Its helper removes all full-screen
panels before awaiting capture. The comment stays editable after dictation errors.
Escape closes it and ends selection; it does not return to the full-screen overlay.
See AGENTS.md for deadlines and diagnostic log locations.

The historical `src-tauri` directory is live Rust code, not a retired Tauri UI.
`main.rs` declares `operator.rs`, `commands.rs` dispatches its API calls as the
`operator` command, and the native SwiftUI app runs that executable. Requests carry
the `X-Operator-Token` header.

For layout review while ScreenCaptureKit is unavailable, a debug demo can set
`ANNOTATOR_UI_OFFSCREEN=1` with `ANNOTATOR_UI_SNAPSHOTS`. This uses AppKit's view
rasterization and does not verify WindowServer composition, active switch colors,
focus, or real paste. Label these captures as offscreen renders in any handoff.

`ANNOTATOR_DICTATION_CHECK_UNFOCUSED=1 scripts/check-dictation.sh` is a separate
fixture mode for a locked or modal desktop. It explicitly skips activation checks
but still exercises the real text view's typing, paste, error and Escape paths.
A successful focus run must omit this flag.

## Glass headers

Every app-owned header control uses DesignKit Liquid Glass, including sidebar
and popup actions. Use `KitToolbarPicker` inside `KitToolbarGroup` for header
selections and `KitHeaderSearchField` for active searches. Keep `KitPicker` for
form rows. This requires DesignKit `34f2f5d` or a descendant; merge its
`glass-header-picker` branch before this app's `glass-headers` branch.
See [the header sweep](docs/glass-headers-verification.md) for coverage and checks.

## Library window during capture

The library stays hidden on launch and when capture starts. Comment and dictation
focus must hide it before activating Annotator. A reopen request during capture or
an open comment must leave it hidden. Explicit library/settings navigation still
opens it; finishing or cancelling a comment does not restore it.

Run `scripts/check-windows.sh` to check the real window lifecycle in light and dark
with demo data. It verifies the frontmost app and editable key comment field,
without starting the core or annotation server. Its comment images are offscreen
renders; the window visibility and focus assertions use real AppKit windows.

## Permission controls and installed identity

The menu shows an Allow button for each missing permission. The buttons use the
same helper requests and privacy panes as onboarding. Accessibility opens
`Privacy_Accessibility` (called Device Control and Data Access on macOS 27).
Screen Recording requests capture access and opens `Privacy_ScreenCapture` if
it remains denied. The menu refreshes on appearance and when its retained window
becomes key. Returning to Annotator also refreshes permission state. A background
refresh error stays in the permission UI without raising the library.

`scripts/check-menu.sh` captures both missing, each missing alone, and both granted
in light and dark. It checks request dispatch, menu dismissal/reopening, and refresh
errors with demo data. The runner calls the button's model action; it does not
prove a physical click or change real grants. `scripts/smoke-core.py` checks grants
and revocations through the real core with a fixture helper.
When another app owns desktop focus, `ANNOTATOR_MENU_CHECK_UNFOCUSED=1` explicitly
allows synthetic key notifications. That checks event routing, not native activation.

The installer verifies unchanged designated requirements for the host, helper
and core before replacement. It saves the previous bundle as
`~/Library/Application Support/com.nckrtl.annotator/Backups/Previous.zip`, then
unregisters the built and installed paths and registers the canonical helper and
host. Failed replacement restores the archive. Never retain unpacked backup apps:
LaunchServices can display their name and old icon in System Settings even when
the current bundle metadata is correct. Existing stale backups need a separate,
targeted registration repair; the installer does not scan or reset TCC.

`scripts/test.sh` includes isolated installer tests for archive creation, rollback,
and refusal of a changed host, helper or core signing requirement. The fixtures
mock signing and registration and never touch `/Applications`. `check-bundle.sh`
also checks the built names, IDs, supplied `.icns` bytes and nested signatures.

## Orbit processor (optional)

In an Orbit VM, Annotator selects Orbit on launch when
`~/.config/orbit/model.env` contains both `ORBIT_SERVICES_URL` and
`ORBIT_MODEL_KEY`. It reads the file again for Orbit requests. Only this file
can name an HTTP service on a private IPv4 address. The key stays in memory.

The VM sends each capture directly to Hub through the host's Orbit services.
Hub assigns it to the active task. The outbox saves the returned owner before
uploading a screenshot. After a permanent failure or three retries, it reports
the screenshot missing so Hub can deliver the text. VM delivery uses no batch,
project lookup or realtime subscription. The menu shows how many captures Hub
accepted. Run the offline tests with
`CARGO_TARGET_DIR=build/rust cargo test --locked --offline --manifest-path src-tauri/Cargo.toml vm_mode`.

Outside a VM, Local + MCP stays the default. Settings > General > Processor can switch new
captures to Orbit. Orbit keeps only the Gateway URL in `processor.destinationKey`
(default `https://gateway.orbit`). Orbit Gateway knows this Mac by its WireGuard
identity, so Annotator stores no token and sends no `Authorization` header. TLS
uses the macOS trust store (`rustls-tls-native-roots`), so Orbit's root CA works
without turning off verification. Plain `http://` is allowed only on loopback, for tests.

On the Mac, Annotator reserves each Orbit capture in the local queue. A capture
with a Commander thread goes straight to `POST /api/v1/annotations` with
`notify_owner: true` and the capture ID as its idempotency key. It skips target
resolution and batching. Like VM delivery, it declares a screenshot as
`expected` or `none` and reports a failed upload as `missing`. The library shows
“Sent to thread” once Hub accepts the text and any screenshot is stored or
reported missing.

Other captures use `POST /api/v1/annotations/resolve-target` without a screenshot.
Page lookups carry only `https://<host>`. Annotator groups them by project and
sends the text to `POST /api/v1/tasks/annotator-batches`. Batches already uploading
at upgrade keep their original delivery path. Switching to Local returns
unaccepted batches to the queue and keeps accepted Orbit receipts.

Accepted batches are polled every 30 s. While Orbit is selected,
`src-tauri/src/orbit/realtime.rs` also listens for Hub change notices over NATS
WebSocket, so status, PR links and summaries update at once. It reads the socket
URL and subject from `GET /api/v1/realtime`, and gets a fresh one-use grant from
`POST /api/v1/realtime/auth` before every connect. The socket must be `wss://`,
verified by `rustls-platform-verifier` against the macOS trust store. An
`annotation.invalidated` notice wakes every active batch; `task.updated` and
`task.deleted` wake their task's batch. Wakes coalesce over 250 ms and stay in
memory. On an outage the listener logs, backs off (5 s up to 30 s) and polling
continues. Local or a new Gateway URL closes the socket at once.

The live check needs the fleet network:
`cargo test --manifest-path src-tauri/Cargo.toml live_ -- --ignored --nocapture`.
It waits up to `ANNOTATOR_LIVE_WAIT` seconds (default 300) for a real `task.updated`.
