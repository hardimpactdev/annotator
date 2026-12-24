# Native app process contracts

The SwiftUI host owns windows, menu-bar UI, Carbon shortcuts and focus. Rust owns
settings, queue and integrations. The capture helper owns Accessibility,
ScreenCaptureKit and the desktop overlay. No Mac webviews remain.

- `app/Sources/AnnotatorApp`: SwiftUI/AppKit views on DesignKit.
- `app/Sources/AnnotatorCore`: UI-free JSON pipe client and dictation display state.
- `src-tauri`: historical directory name; now a plain Rust executable.
- `native`: the existing capture helper and its UI-free record target.

## Host protocol (SwiftUI ↔ Rust)

The host and core use inherited stdin/stdout pipes, one JSON object per line.
Requests: `{"id":"uuid","command":"get_state","args":{}}`.
Replies: `{"id":"uuid","result":...}` or `{"id":"uuid","error":"message"}`.
Events: `{"event":"state","payload":...}`. Events and replies can interleave;
request IDs match replies. Commands and camelCase argument names remain stable.
Malformed arguments and unknown commands return errors. Host requests time out
after 135 seconds by default. Edits and microphone actions are ordered notifications
without request IDs. Rust sets the HTTP deadlines for Operator. EOF or SIGTERM stops
the server, core and capture helper. Logs go to stderr and the existing log file,
never stdout.

UI events, in addition to the state and comment events below:

- `navigate {page,id?}` opens a page or selects an annotation in the library.
- `onboarding`, `alert {title,message}`, `quit`, `relaunch` request host actions.
- `show-comment {x,y,width,height}` uses global top-left points; `hide-comment`
  invalidates pending placement. `hide-menu` hides the menu-bar window.
- `register-hotkey {slot,keyCode,modifiers}` and `unregister-hotkey <slot>` are
  handled on the main thread. Slot 1 toggles, slot 2 is Escape during selection and while a comment is open. Escape closes
  the local panel immediately, then cancels dictation and tells the core to stop.
- Host sends `hotkey_pressed {slot}` and `hotkey_error {message}`.
- Host sends `menu_opened` to refresh permissions and projects.
- `comment_origin {target,screens,mouse,size}` returns `[x,y]` in AppKit points.
  Screens carry `frame` and `visible` rects in AppKit points. The core keeps its
  tested multi-display placement; the UI sends the current screen and panel sizes.

The helper excludes its parent (the core) and itself from capture and hit tests.
The helper inherits `ANNOTATOR_HOST_PID` from Swift through the core. For live
captures and frozen displays, it excludes the host and adds back only ordinary
windows, including the Library and menu. Comment and notice panels stay out.
`ANNOTATOR_HELPER` may select a controlled helper fixture in integration tests.

## 1. Helper protocol (Rust ↔ `annotator-native`)

JSON lines. Commands on stdin `{"action": …}`, events on stdout `{"type": …}`. Rust re-emits
every helper event as a host event of the same name only where listed below; otherwise Rust
handles it.

Commands:

| action | fields | meaning |
| --- | --- | --- |
| `ping` | | answer `online` |
| `permissions` | | answer `permissions` |
| `requestScreenCapture` | | `CGRequestScreenCaptureAccess()`, then answer `permissions` |
| `requestAccessibility` | | `AXIsProcessTrustedWithOptions(prompt: true)`, then answer `permissions` |
| `annotate` | `on: bool` | map the focused window and menus, freeze the screens and show the overlay, or hide it |
| `resume` | `id: string` | the matching editor closed. The overlay can take focus only after any pending capture finishes and no editor is open |

Events:

| type | fields | meaning |
| --- | --- | --- |
| `online` | | ready |
| `permissions` | `accessibility, screenRecording: bool` | |
| `selected` | see below | a click or region capture finished and selection remains active |
| `escape` | | Esc while the overlay has focus (backup for the Carbon Esc hotkey) |
| `log` | `message` | |
| `error` | `message` | |

`selected` fields:
- `record`: the annotation record exactly as `Annotation.swift` encodes it, built by the helper
  with `Annotation(comment: "", target:, screenSize:, screenshot:, project: nil)`. Rust fills in
  `comment` and `native.project` before posting. `id` and `timestamp` are set by the helper.
- `label`: `target.overlayLabel`.
- `mode`: `element`, `window` or `region`.
- `frame`: `{x, y, width, height}` of the target, global top-left points (for the panel placement).
- `captureError`: string or null. On a capture error `record.screenshot` is null.

The helper skips its own windows and Annotator's (`getppid()`) in hit tests and in captures.
The host keeps the global Escape shortcut registered until selection ends.

## 2. Rust core

Persisted state:
- Settings: `~/Library/Application Support/com.nckrtl.annotator/settings.json`. Fields and
  defaults from `src-tauri/src/settings.rs` in camelCase: `serverURL,
  operatorEnabled, operatorAutoStart, hotkey {keyCode, modifiers (Carbon flags)}`.
  The core ignores the old auto-start flag and other unknown keys.
- Projects: `~/.config/annotator/routes.json`, same format as `src-tauri/src/projects.rs`:
  `{id, name, root, instructions, bundleIds, urlPrefixes}`. A project's old `notes` key is
  read as `instructions`. Window title rules were removed; an old `titleContains` key is ignored.
- Retry store: `~/Library/Application Support/Annotator/{pending,failed}/<id>.json` (unchanged).
- Local server: `src-tauri/src/local_server.rs`.

### Local queue and MCP

The default Server URL is `http://127.0.0.1:29703/annotations`. HTTP on
`localhost` or `127.0.0.1` with that path selects the built-in server on
the given port. The listener binds only to `127.0.0.1`. Saving another valid
URL stops it and switches the client to the remote queue. Local reads and
delivery wait until the core owns the port and store. A failed start leaves
the outbox intact. The core retries and reports the error in Settings.

The core opens `~/.t3/dev/annotations` if it exists, or if a migrated
`annotations.legacy` file sits next to it. Otherwise it uses
`~/.annotator/annotations`. It holds `.server.pid` while serving the store.
A blocking worker serializes reads and writes. The store keeps the numbered
JSON records, sequence counter and deleted IDs. It recovers unfinished moves
from `.transition.json` and keeps unreadable files for repair. The next read
picks up manual edits. API changes also wake `GET /annotations/events`.

The core writes `~/.annotator/server-<port>.json` for discovery. On upgrade
it checks the recorded process start time, script, listening socket and
`/health` identity before sending SIGTERM to an old `serve.mjs` server.
It retries binding for five seconds. On quit it removes its discovery file,
closes event streams and answers queued requests with 503. It waits up to two
seconds for the running store operation, then releases the store lock. If a
file write is still running at exit, the lock stays and the next start treats
it as stale.

Agent prompts and "Open in browser" use `http://127.0.0.1:<port>/annotations`
for a local Server URL, whatever its spelling. Record reads escape the first
letter of the IDs `events` and `skill`, as `mcp.mjs` does.

Settings shows the local MCP URL, normally `http://127.0.0.1:29703/mcp`.
POST one JSON-RPC message at a time. Notifications get HTTP 202. GET and
DELETE get 405. Send the `Mcp-Session-Id` from `initialize` on later requests.
The five tools are `annotations_list`, `annotations_get`, `annotations_claim`,
`annotations_complete` and `annotations_release`. The last three require the
session ID or an explicit `holder`. Reuse the same holder after a restart.
The server stores the holder on each claim and keeps no session table.

### Events Rust emits (to all windows)

- `state`: the whole `AppState` (below), after every change. Windows also call `get_state` once.
- `queue`: the full `QueueItem[]` list from the server (detail windows read their item from it).
- `comment-opened`: `CommentTarget` (to the `comment` window), when the panel opens.
- `dictation` carries the draft ID, attempt, phase, transcript, error and submission state.
- `background-notice` displays an earlier comment's error without taking focus.

```ts
type Tone = "ok" | "warning" | "error";
type QueueItem = { id: string; number?: number; status: string; comment: string; createdAt?: number;
  claimedAt?: number; completedAt?: number; summary?: string; question?: boolean; element?: string;
  elementPath?: string; url?: string; pathname?: string; boundingBox?: Box; screenSize?: string;
  screenshot?: string; component?: string; react?: string; native?: any; agent?: string };
type AppState = {
  health: { tone: Tone; title: string };          // AppController.health
  serverURL: string;
  localServer: null | { mcpURL: string; running: boolean; error?: string; hasLog: boolean };
  queueReachable: boolean;                       // false → show "New annotations are saved locally…"
  annotating: boolean;
  hotkey: { keyCode: number; modifiers: number; display: string };
  hotkeyError?: string;
  permissions: { accessibility: boolean; screenRecording: boolean };
  queue: null | { todo: number; inProgress: number; done: number;
    open: QueueItem[]; finished: QueueItem[] };  // without screenshots; same order as QueueSummary
  pending: { count: number; lastError?: string }; failedCount: number;
  projects: { id: string; name: string; root: string }[]; projectsError?: string;
};
type CommentTarget = { id: string; label: string; mode: "element" | "window" | "region"; captureError?: string;
  dictation: null | { autoStart: boolean } };
```

### Commands

Menu: `get_state`, `toggle_annotating`,
`show_server_log`, `open_server`, `open_settings {tab?: "general"|"projects"}`, `open_onboarding`,
`open_annotation {id}`, `clear_open` (deletes all open items; returns `{failed: number}`),
`retry_now`, `show_failed`, `copy_prompt {scope: "inbox"|"all"|projectId}`,
`hide_menu`, `quit_app`.

The editor sends `update_comment` and `submit_comment` with `id`, `text`,
`excludeScreenshot` and `includedAttempt` (the last transcript already in the text).
On `comment-opened`, Swift sends one last `update_comment` with `final: true`
for the outgoing ID before resetting the editor. Rust accepts edits for that
draft until this snapshot arrives. It waits for both the snapshot and the
transcript before saving. Neither delays the next recording.
`start_dictation` and `stop_dictation` carry the ID and attempt. `cancel_comment`
and `stop_annotating` exit selection. The `operator` command only reads status.

Settings: `get_settings`, `save_settings {settings}` (re-registers the hotkey, restarts the queue
when the URL changed), `hotkey_recording {recording: bool}` (unregister the toggle hotkey while the
recorder listens), `get_projects`, `save_projects {routes}` (returns an error string on failure),
`last_target_app` → `{name, bundleId} | null`.

Onboarding: `request_permission {kind: "accessibility"|"screenRecording"}`,
`open_privacy {kind}` (opens the Settings pane), `relaunch`.

Detail: `get_queue` → `QueueItem[]` (screenshots null), `get_screenshot {id}` → string or null, `delete_annotation {id}`.

Folder selection uses the host’s `NSOpenPanel`. See AGENTS.md for window decisions.

### Flows (port from `AppController.swift`)
- Toggle (hotkey, menu): without both permissions open onboarding; else `annotate on`,
  register Esc; menu bar icon shows annotating.
- On `selected`, open the new comment above the overlay. Finish the previous
  draft in the background and save it if it has text.
- On submit, finish the active recording, save to the outbox and hide the panel.
  Send `resume` with the saved record ID and keep Escape registered. Leave the editor open on failure.
- Escape, Close and the toggle discard the active draft and end selection.
- Queue: SSE + polling (`QueueMonitor.swift`); retry pending when reachable.
- Menu bar: `pencil.tip.crop.circle`, with its filled variant during selection,
  and the open count. Identity and signing remain unchanged.

## 3. SwiftUI views

The library combines list and detail. It sorts annotations by newest number,
which preserves the queue's timeline rather than sorting comments alphabetically.
Search, filters, screenshots, copy and confirmed deletion live here. Settings,
Projects and the menu provide server settings, retries, failed files and agent
prompts. Annotator starts no agent sessions: users paste a copied prompt into any agent. The editor preserves project order because routing uses the
first match. Saved locations stay the same. Dictation setting keys migrate as described in AGENTS.md.

Rust serializes starts and cancellations. Transcript requests run independently.
Swift checks the draft ID and attempt before merging a transcript into the latest
text. Return submits, Shift-Return inserts a line and marked text keeps input-method
composition.

`ANNOTATOR_UI_DEMO=1` works only in debug builds. It uses made-up data and starts
no core, helper, server or dictation session. Snapshot mode captures the actual
windows through ScreenCaptureKit's current-process API, without a TCC grant.
