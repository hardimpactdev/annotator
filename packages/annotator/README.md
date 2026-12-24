# @nckrtl/annotator

Browser annotations with voice input and a local task server for coding agents. Requires Node.js 22 or newer for the CLI.

This package is not published to npm. Run it from a checkout of [hardimpactdev/annotator](https://github.com/hardimpactdev/annotator). Run the browser package commands below from the checkout root.

Build the package once, and again after you pull changes:

```sh
bun install --frozen-lockfile
bun run build
```

Start the browser package server:

```sh
node packages/annotator/bin/serve.mjs serve
```

`bun packages/annotator/bin/serve.mjs serve` works too.

To use the toolbar in your development project, choose one:

- Load the overlay from the running server: `<script src="http://127.0.0.1:<port>/inject.js"></script>`. See [Serving the overlay and queue agents](#serving-the-overlay-and-queue-agents).
- Add the checkout as a local dependency in your project's `package.json`: `"@nckrtl/annotator": "file:../annotator/packages/annotator"`. Build the package first; the imports point to `dist`. Run your install again after you rebuild.

Then mount it once from your browser entry point:

```ts
import { mountAnnotation } from "@nckrtl/annotator";

const annotator = mountAnnotation();
// Call annotator.destroy() when tearing down the host application.
```

Open the toolbar settings, choose **Local server**, paste the URL that `serve` printed, and save. A host can pass the URL instead: `mountAnnotation({ serverUrl: "http://127.0.0.1:29703/annotations" })`.

## Options

| Option              | Purpose                                                                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serverUrl`         | Local annotation server endpoint.                                                                                                                                                                                               |
| `transports`        | Extra delivery modes; see [Transports](#transports).                                                                                                                                                                            |
| `delivery`          | Delivery mode for a tab without a saved choice: `"server"` or a transport id. Default: `"server"` when `serverUrl` is set, otherwise the first transport.                                                                       |
| `metadata`          | `({ element, url, pathname }) => Record<string, unknown>`. Extra context stored as `metadata` on each new annotation and sent with it, such as a host session id.                                                               |
| `capture`           | `(rect) => Promise<Blob \| string>`. Supplies screenshot pixels for the viewport area `rect` (CSS pixels), for example from Electron or the Chrome DevTools Protocol. When it is missing or fails, the overlay renders the DOM. |
| `dictation`         | Speech input; see [Dictation](#dictation).                                                                                                                                                                                      |
| `floatingControl`   | `false` hides the floating pill; see [Host toolbar integration](#host-toolbar-integration).                                                                                                                                     |
| `discoverServerUrl` | Endpoint to probe when nothing is configured. `inject.js` sets it to the `annotations` URL next to its own URL.                                                                                                                 |
| `getToolbarData`    | Optional request context shown with the annotation.                                                                                                                                                                             |

## Screenshots

Each annotation carries a JPEG of the area around the element. The overlay takes it after the comment popup opens and the dictation trigger is sent, when the browser is idle, and attaches it when it is ready. The DOM render clones only the part of the page that can reach the crop and reuses cached fonts and images. A host with real pixels passes `capture`.

## Dictation

`dictation: { provider: "post", postUrl, stopUrl }` asks a desktop dictation app to record and type into the comment field: the overlay sends `POST postUrl` when the popup opens and `POST stopUrl` to stop. `dictation: { wsUrl }` streams microphone audio to a Diction-compatible WebSocket and inserts the transcript. `autoStart: false` waits for the microphone button.

`dictation: { provider: "host" }` works like `post`, but the embedding app sends the requests, so a page Content-Security-Policy (`connect-src`) cannot block them. Use it in an app that shows pages, such as an Electron browser. The host defines one function on the page before the overlay loads:

```ts
import type { AnnotatorHost } from "@nckrtl/annotator";

const host: AnnotatorHost = {
    // action is "start" or "stop". Resolve true when it worked, false when it did not.
    dictation: async (action, { signal }) => startOrStopDictation(action, signal),
};
window.__ANNOTATOR_HOST__ = host;
```

The page passes only the action, never a URL. The host decides where the request goes, so a page cannot use the host to reach other local services. Dictation is on while `window.__ANNOTATOR_HOST__.dictation` is a function. `false` or a rejection shows the same error as a failed `post` request. The overlay passes an abort signal and stops waiting after 10 seconds for a start, and after 15 seconds for a stop and its paste. Clicking the next element stops dictation, waits for the paste, and saves the annotation; `stopOnNextElement: false` turns that off. `autoStart: false` waits for the microphone button. The snake_case names `auto_start` and `stop_on_next_element` also work.

## Annotator for Mac

Open the Mac app to serve `http://127.0.0.1:29703/annotations`. It needs no
Node.js, Bun or checkout. Copy the [MCP URL](#use-an-mcp-client) in Settings.
Changing the local port updates both URLs on save. A remote Server URL turns
off the built-in server. Local agents can reach the queue while the app is open.

The app reads the same store format as the browser server. It uses
`~/.t3/dev/annotations` if present, including after a single-file migration,
and `~/.annotator/annotations` otherwise.
It picks up manual file edits on the next read. It never logs comment text.
The built-in listener accepts loopback connections only. The browser CLI below
provides the network options, file watcher and `/inject.js`.

## Local annotation server

Run `node packages/annotator/bin/serve.mjs serve` and choose **Local server** in **Delivery mode**, and paste the printed annotation URL into **Annotation server URL** in the toolbar settings. The URL is remembered for the tab across refreshes. A failed submission can be retried manually while cached; it never falls back to another delivery mode. In server mode, the next successful list removes cached records not present on the server.

The server binds to `127.0.0.1` on a random available port. Use `--port 29703` for a fixed port. Use `--host` without an IP to bind to `0.0.0.0`; the printed URL then uses the machine's first network address. Each server has a separate port and store. The URL is `http://127.0.0.1:<port>/annotations`. A page on this machine (`localhost`, a `127.x.x.x` address or `[::1]`) can connect directly. For a page on another domain, add `--allow-origin` with its exact origin (for example `--allow-origin https://app.test`), or use the Vite bridge below. Local-network browser permission may be required. On mobile, loopback refers to the phone, not the development machine.

To run the server in the background, use `node packages/annotator/bin/serve.mjs start --state storage/annotator.json`. It returns when the server answers and prints the state as JSON: PID, port, URL, skill URL, and store. `status --state FILE` reports whether that server runs and removes a state file left by a crashed server. `stop --state FILE` stops it with SIGTERM, so the store closes cleanly; it never signals a process that does not answer as the annotation server. Output goes to a `.log` file next to the state file. `serve --state FILE` writes the same file for a foreground server.

By default, annotations are saved in a new temporary directory printed at startup. To resume them later, run `node packages/annotator/bin/serve.mjs serve --store /path/to/session`. If the port changes after restarting, paste the new URL into settings.

Each annotation has one JSON file. Its directory matches its state:

```text
/tmp/annotate-XXXXXX/
  todo/<id>.json
  in-progress/<id>.json
  done/<id>.json
```

The server also prints a **Skill URL** at startup: `http://127.0.0.1:<port>/skill`. Give this URL to an LLM to load a short Markdown skill with the running server’s annotation URL and instructions to watch for annotations, claim them, and complete or release them. The skill does not set up the server or the browser settings; the user does that. `GET /annotations` advertises it as `meta.skillUrl`; the development bridge also serves it. Reading the skill does not claim or change work.

Use the printed URL as `$ANNOTATIONS_URL`. A monitor claims work, then completes or releases it:

```sh
curl -X POST "$ANNOTATIONS_URL/claim"
curl -X POST "$ANNOTATIONS_URL/complete" \
  -H 'Content-Type: application/json' \
  --data '{"id":"ID","summary":"Updated the button and verified it."}'
curl -X POST "$ANNOTATIONS_URL/release" \
  -H 'Content-Type: application/json' --data '{"id":"ID"}'
curl "$ANNOTATIONS_URL"
curl -N "$ANNOTATIONS_URL/events"
```

`POST /claim`, `/complete`, and `/release` also work at the server root. A bodyless claim takes the oldest unreserved todo annotation without a question, moves it into `in-progress/`, and returns `{data: annotation}` with status `in_progress`. It returns `204` when empty. Concurrent monitors receive different annotations. Completion accepts an in-progress ID and optional summary, moves the file into `done/`, and sets status `done`. Repeating completion succeeds without changing the record. Release moves an in-progress annotation back to `todo/` with status `todo`. Invalid transitions return `409`; unknown IDs return `404`.

`GET /annotations` returns `{data: [...]}`, including completed records; `GET /annotations?screenshots=0` leaves the `screenshot` fields out, and `GET /annotations/{id}` returns one full record as `{data: {...}}`. `POST /annotations` creates work. A retry with the same ID and comment returns the current server record, even if the submitted status is stale. A new comment edits an unreserved todo record. Edits to claimed, reserved or finished work return 409. The server sets the number, status, timestamps, revision, ownership, summary and question fields. `POST /annotations/:id/status` accepts both `todo`/`done` and the older `pending`/`resolved` names. On claimed or reserved records, this endpoint and attempts to change ownership through `POST /annotations` return 409. Cancelled annotations are kept in `done/` with status `cancelled`. The toolbar translates these states to its existing pending, in-progress, and resolved markers.

Pass a nonempty `claimHolder` string to `/claim` to record the owner as `claimedBy`. Use the same `claimHolder` on `/complete` or `/release`. A missing or different owner returns 409. Release clears the owner. For recovery, an HTTP client can send `"force": true` on either action. Holders coordinate clients and do not authenticate them. Claims without a holder still work.

External processors can reserve a todo record with `POST /annotations/reserve` and `{"id":"ID","reservedBy":"orbit"}`. Send the same body to `POST /annotations/unreserve` to free it. Both routes also work at the server root. The record stays todo with `reservedBy` and `reservedAt`. Automatic claims skip it and claims by ID return 409.

One server owns a store directory at a time. Claims run without yielding between selecting and moving the file. Writes finish before HTTP acknowledgement. State transitions commit the complete new record to an atomic intent journal before changing directories. After a process stop, the next read recovers that record and removes the old one, keeping question markers and summaries consistent with the transition. A stop before the intent commits leaves the old record unchanged. In-progress work survives restarts and stays claimed until completed or released; there is no automatic lease expiry. Old single-file stores passed to `--store` are migrated, preserving the original as a `.legacy` backup. The server watches the three directories, and file changes trigger browser updates. An unreadable annotation file is logged and preserved for repair while valid records remain available. It is not treated as deleted. Repair it before reusing its ID. Write external JSON edits atomically; moving a record between the directories also updates its status when the server reads it.

Local annotations receive a stable `number` from the server. Numbers increase across the store and do not change when work completes or is released. The toolbar keeps the session counter after completion and uses the same numbers on pins. Reusing a store preserves its numbering; a new store starts at 1. The server prints one activity line per creation or status change, such as `#1 created: Fix the heading`, `#1 in progress: Fix the heading`, and `#1 done: Fix the heading`. Repeated submissions and unchanged statuses do not produce duplicate activity lines.

In Local server mode, deleting a pin removes its JSON file and logs `#1 deleted: Fix the heading`. The bin icon removes all annotations of the current site from the connected store, including completed work. Annotations of other sites and apps in the same store stay, also on an older server, where the page removes its own records one by one. Its shortcut (⌘⇧R or Ctrl+Shift+R) works only in annotation mode; outside it the key stays the browser's reload. `DELETE /annotations/{id}` removes one record; `DELETE /annotations` clears the store and logs `All annotations removed`; `DELETE /annotations?origin=https://site.test` removes only the annotations of that site, and `DELETE /annotations?pathname=/page&origin=https://site.test` removes only web pins on that page. Native captures survive page removal. If the origin parameter is missing, the server uses the browser's Origin header. Without either, a path can match only legacy pins without a URL. Hosts call `clearPageAnnotations()` for page removal. Connected browsers receive deletion updates, including after reconnect. The sequence counter is preserved. Failed deletions keep the pins visible and show an error so the action can be retried.

The local server does not launch agents or deliver messages. A host that stores annotations elsewhere registers a [transport](#transports).

When the browser runs on a different machine, its loopback address does not reach the server. Use `--host` to bind to all addresses, or `--host <private-IP>` to bind to one private network address. An HTTPS page also requires an HTTPS endpoint for a remote server; a reverse proxy can forward it to the local annotation process. The proxy changes the network path only: annotations remain in the local store.

## Use an MCP client

For the Mac app, choose Streamable HTTP in your MCP client and paste the URL
from Settings. The default is `http://127.0.0.1:29703/mcp`. Send the
`Mcp-Session-Id` returned by `initialize` on later requests. It acts as the
default claim holder. Reuse it after the app restarts to finish open claims.
Without a session ID, supply a `holder` on claim, complete and release.

For the browser CLI and clients that use stdio, start the package server first.
For automatic discovery, run `node packages/annotator/bin/serve.mjs serve --state "$HOME/.annotator/server-local.json"`. Configure your MCP client to launch `bin/mcp.mjs` from the checkout with Node.js over stdio. Use the absolute path. To select a specific queue, pass the printed URL:

```json
{
    "mcpServers": {
        "annotator": {
            "command": "node",
            "args": [
                "/path/to/annotator/packages/annotator/bin/mcp.mjs",
                "--url",
                "http://127.0.0.1:29703/annotations"
            ]
        }
    }
}
```

The adapter uses `--url`, then `ANNOTATOR_SERVER_URL`, then the single live loopback server in `~/.annotator/server-*.json`. It only calls the server over HTTP. It can also discover the running Mac app.

- `annotations_list` filters by `status` and `project`. `annotations_get` takes an `id`. Screenshots are omitted unless you set `includeScreenshots` on list or `includeScreenshot` on get.
- `annotations_claim` accepts an optional `id` or takes the next eligible record. Both list and claim match `project` exactly. They check `native.project` for Mac captures, then fall back to `project` and finally `metadata.project`. An empty queue returns `null`.
- `annotations_complete` and `annotations_release` take `id` and `summary`. Release with `question: true` to pause automatic claims until you claim by ID.

Each stdio adapter process uses one holder. To resume a claim in a different process, supply the original `holder` on the claim and subsequent calls.

## Browsers on another machine

For a Vite application, add the package’s `annotationServerProxy()` plugin once. No annotation port or URL belongs in the Vite configuration:

```ts
import { annotationServerProxy } from "@nckrtl/annotator/vite";

export default { plugins: [annotationServerProxy()] };
```

Keep pasting the URL printed by `serve` into the toolbar. The plugin makes loopback URLs refer to the development machine, even when the browser runs elsewhere. Requests and live events use the page’s origin, so HTTPS works without a separate certificate for the annotation server. Random ports work across server restarts after saving the new URL. The bridge verifies that the target is an annotation server before forwarding requests. It is development-only and does not store or deliver tasks.

## Transports

The local server is the built-in delivery mode, `"server"`. A host adds other modes with `transports`. Each one appears in **Delivery mode** under its `label`:

```ts
import { mountAnnotation, type AnnotationTransport } from "@nckrtl/annotator";

const tasks: AnnotationTransport = {
    id: "tasks",
    label: "Task service",
    check: async () => ({ state: "available", reason: "" }),
    submit: async (annotation) => (await post("/api/annotations", annotation)).data,
    list: async () => (await get("/api/annotations")).data,
    retry: async (annotation) => (await post(`/api/annotations/${annotation.id}/retry`)).data,
    subscribe: (refresh) => {
        const stop = onAnnotationEvent(refresh);
        return { stop, live: () => socketConnected() };
    },
    fields: [
        { id: "tasks-queue", label: "Queue", value: () => queue, save: (value) => (queue = value) },
    ],
};

mountAnnotation({ transports: [tasks] });
```

- `submit` stores a new or edited annotation and resolves with the stored record. Records need `id`, `comment`, and a numeric `revision`; a higher revision replaces a lower one. Rejecting fails the delivery, and the popup shows the error message with a retry button.
- `list` returns every record the transport knows. `resolved` and `cancelled` records remove pins.
- `check` is optional and read-only. It runs when settings open, before every write, and before subscribing. While it is not `available`, the mode is disabled in settings and delivery fails with its `reason`.
- `subscribe` is optional. Call `refresh` when records change. While `live()` returns true, the 15-second poll pauses. Hidden tabs never poll.
- `fields` are optional text settings shown while the mode is selected. `save` receives the trimmed value when the user saves.

`checkTransport(id)` runs a check from host code. Transport ids must be unique and must not be `"server"`.

## Host toolbar integration

Pass `floatingControl: false` to `mountAnnotation` to keep the overlay and keyboard
shortcuts while supplying your own toolbar controls. `getAnnotationState` and
`subscribeAnnotationState` expose a framework-independent, stable snapshot for
`useSyncExternalStore` or other UI frameworks. The snapshot includes active mode,
count, delivery mode, connection, removal errors, and the last check per transport.

Use `getAnnotationSettings()` to populate a native settings form and
`saveAnnotationSettings({ mode: "server", serviceUrl: url })` to save it for this
tab. Pass a transport id as `mode` to select that transport. `checkAnnotationServer(url, signal)` validates the local
endpoint; `checkTransport(id)` checks a transport. These APIs share the
floating UI's storage and delivery. `toggleAnnotationMode` and
`clearAllAnnotations` also work with either UI.

Mark a host toolbar container with `data-feedback-toolbar` so clicks inside it
are excluded from annotation targeting. Call the mount handle's `destroy()` when
the host is removed. Only mount one annotation integration per page.

## Serving the overlay and queue agents

`GET /health` returns `{ok: true, service: "@nckrtl/annotator"}` without reading the annotation store. Lifecycle commands and the Vite bridge use it to identify the server. `GET /inject.js` serves the checkout's built `dist/inject.js`; hosts can load the overlay from the same server and version rather than bundle a copy. A reverse proxy can publish the server under a path, for example `/__annotate`.

A page on another domain cannot use the server by default; pages on this machine can. Pass `--allow-origin ORIGIN` once for each other browser origin, for example the site origin and an app scheme such as `app://host`. The allow-list applies to reads, writes, event streams, and DELETE, including preflight requests. Requests from other origins receive 403. Requests without an Origin header remain available to agents. Same-origin browser requests remain available. Private-network preflights are accepted only for an allowed origin. Any page may load `/inject.js`; it holds no data. The Vite bridge needs no allow-list entry because it forwards requests from the development server. To prevent DNS rebinding, the server answers only requests addressed to an IP address or to `localhost`; the port does not matter, so port forwards and tunnels work. To reach it by a name, such as the machine's host name or a reverse proxy that keeps its own Host, pass `--allow-host NAME`.

A host can call `mountAnnotation({ serverUrl: "/__annotate/annotations" })` or set that option in `window.__AGENT_ANNOTATION__` before loading `inject.js`. Without an explicit server or saved delivery choice, `inject.js` probes the `annotations` URL next to its own URL and uses it only when the response identifies `meta.service` as `@nckrtl/annotator`. In server mode, a successful list is the only source of pins: local records missing from it are removed, even when the server's store was replaced and has no deletion history. Failed reads keep the cached pins.

`GET /skill` keeps the watch instructions. `GET /skill?mode=queue` serves instructions for an orchestrating agent thread: claim until the queue is empty, delegate independent annotations to sub-agents, keep related work together, complete with a summary, and end the turn. It does not run an endless event-stream loop. Refer to annotations by `number` (for example, #3), never by their internal `id`.

When a comment needs clarification, release the claimed annotation with `POST /annotations/release` and `{"id":"CLAIMED_ID","question":true,"summary":"The question for the user"}`, then ask the user in the thread. The record stays `todo` with `question: true` and its summary; live clients and pins show that it needs an answer. A bodyless `POST /annotations/claim` skips questions, so Watch mode never re-sends them. After the user answers, claim that annotation with `{"id":"CLAIMED_ID"}`. An explicit claim accepts any unreserved todo annotation, clears the question marker and its summary, and marks it in progress. Plain releases keep their existing behavior.
