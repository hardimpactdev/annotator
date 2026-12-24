# Offscreen Webview Surface Hit-Test Contract

Offscreen-rendered webviews (such as CEF painting to a Metal or GPU canvas) do not expose an `AXWebArea` to macOS Accessibility. Any desktop app with offscreen webviews can advertise its active webview rects so Annotator highlights exact DOM elements and submits full DOM + desktop app context.

Annotator stays app-agnostic: it reads only per-PID manifests and calls loopback HTTP endpoints. For ordinary Chrome tabs without DevTools launch flags, the optional Chrome extension in [apps/chrome/README.md](../../chrome/README.md) and its native helper (`annotator-core` in Chrome helper mode) advertise an idle local control endpoint. They activate the current Chrome tab only while Annotator captures (`⌥⌘A`).

## 1. Per-PID Manifest

Write one JSON file per running process under Annotator's runtime directory:

```
~/.annotator/surfaces/<pid>.json
```

- Write atomically (write to a temp file in the same directory, then rename) with mode `0600`.
- Update the file when surfaces open, close, move, or resize.
- Delete the file on clean shutdown. Annotator's Rust core also prunes stale `<pid>.json` files for exited processes on startup.
- Maximum file size: 256 KiB. Non-regular files (symlinks to devices/FIFOs) are ignored.

### Schema

```json
{
  "pid": 1234,
  "surfaces": [
    {
      "id": "api-panel-1",
      "label": "API Panel",
      "windowId": 4711,
      "frame": { "x": 420, "y": 110, "width": 640, "height": 520 },
      "hitTestUrl": "http://127.0.0.1:49152/hit-test",
      "token": "<random-per-session-bearer-token>"
    }
  ]
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `pid` | yes | Process ID of the desktop app. Must match `<pid>` in the filename and the topmost window's `kCGWindowOwnerPID`. |
| `surfaces[].id` | yes | Non-empty surface identifier passed back as `surfaceId`. |
| `surfaces[].label` | no | Human-readable panel/surface name (shown in the overlay and stored in `native.surface.label`). |
| `surfaces[].windowId` | no | Optional `CGWindowID` to restrict matching to a specific window when an app has multiple windows. |
| `surfaces[].frame` | yes | Active surface rect in global top-left screen points (`CoreGraphics` / `Accessibility` coordinates). Must be at least `2 × 2` pt. |
| `surfaces[].hitTestUrl` | yes | Loopback-only HTTP(S) URL (`127.0.0.1`, `::1`, or `localhost`). No userinfo, query string, or fragment. Non-loopback URLs are rejected. |
| `surfaces[].token` | yes | Non-empty bearer token sent in `Authorization: Bearer <token>`. |

### Optional v2 fields

Each surface entry may also include these fields. A v1 publisher can omit all of them. The file format and request body stay the same.

| Field | Meaning |
| --- | --- |
| `sessionId` | Non-empty string unique to this process launch. Change it on restart, even if the OS reuses the PID. |
| `generation` | Nonnegative integer. Increment it and rewrite the manifest when the surface changes owner, switches tabs or navigates to another document. |
| `surfaceKind` | `browser`, `web-panel` or `workspace`. |
| `panelId`, `environmentId`, `threadId` | String identifiers of the owning panel, environment and thread. |
| `isPreviewRoute` | Boolean indicating whether the page is a preview route. |
| `zIndex` | Integer stacking order, default 0. Higher values win. At equal values the smallest area wins, then the last entry in the array. |

Annotator saves the manifest entries when it freezes the screen. Hover, click and Option-drag use those entries until the overlay closes.

### Optional on-demand capture `control`

A bridge that avoids background DOM inspection and idle page URL signaling (such as Annotator Chrome Bridge) may write `"surfaces": []` while idle and include an optional top-level `control` object:

```json
{
  "pid": 1234,
  "surfaces": [],
  "control": {
    "sessionId": "session-uuid",
    "activateUrl": "http://127.0.0.1:49152/capture/activate",
    "deactivateUrl": "http://127.0.0.1:49152/capture/deactivate",
    "token": "<random-per-session-bearer-token>",
    "surfaceKind": "browser"
  }
}
```

- `activateUrl` and `deactivateUrl` must be loopback-only HTTP(S) URLs without userinfo, query, or fragment.
- Annotator's Chrome helper adds `"owner": "com.nckrtl.annotator.chrome"`. Annotator reads other publishers' controls the same way, but its Chrome setup counts and removes only files with this mark. Other publishers must not set it.
- A Chrome helper writes the idle file before each activation and after each dismissal. If that write fails, it removes its own file and exits, so no stale active surface stays. Chrome then starts a new helper.
- When Annotator starts capture (`⌥⌘A`) and the PID's frontmost visible window on screen is focused, Annotator sends `POST <activateUrl>` with `Authorization: Bearer <token>` and `{ "captureId", "callerPid", "windows": [{ "windowId", "frame", "focused": true }] }` (single front-to-back window hint, 400 ms timeout, no redirects, no proxies). The bridge verifies Chrome focus and bounds match before querying the tab or measuring (`mode: "measure"`), declining cleanly to Accessibility whenever window identity cannot be proved (including unfocused Chrome, Incognito in front, popup/DevTools focus, or mismatched bounds).
- When Annotator dismisses, cancels, or completes selection, it sends `POST <deactivateUrl>` with `{ "captureId" }` after re-verifying the manifest still owns that `control` session. The bridge clears active surfaces back to `"surfaces": []` and stops probing immediately.

## 2. Hit-Test HTTP Request

When Annotator hit-tests `(x, y)` (on both live hover and click/frozen selection) and the topmost window's PID has a matching surface rect covering `(x, y)`, it sends:

- **Method:** `POST <hitTestUrl>`
- **Headers:**
  - `Content-Type: application/json`
  - `Accept: application/json`
  - `Authorization: Bearer <token>`
- **Timeout:** 150 ms (hard deadline). Redirects are never followed. Proxies are bypassed.
- **Body:**

```json
{
  "surfaceId": "api-panel-1",
  "x": 980,
  "y": 145,
  "screenX": 980,
  "screenY": 145,
  "localX": 560,
  "localY": 35
}
```

- `x`, `y`, `screenX`, `screenY`: global top-left screen points.
- `localX`, `localY`: surface-local points (`x - surface.frame.x`, `y - surface.frame.y`).

## 3. Hit-Test HTTP Response

Return `200 OK` with a JSON object (max 64 KiB) when a DOM element is hit, or `204 No Content` / `404` / `null` when nothing is hit:

```json
{
  "tag": "button",
  "selector": "#toolbar > button.send",
  "id": "send-btn",
  "classes": ["btn", "send"],
  "text": "Send Request",
  "a11yId": "api-send",
  "component": "SendButton",
  "file": "src/panels/ApiPanel.tsx",
  "line": 42,
  "url": "http://127.0.0.1:5173/api",
  "frame": { "x": 960, "y": 130, "width": 84, "height": 32 }
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `tag` | yes | Non-empty HTML tag name (e.g. `"button"`). |
| `frame` | yes | DOM element bounding box (`{ x, y, width, height }`) in global top-left screen points, clipped to the surface and window bounds. Set `"frameCoordinateSpace": "surface"` if returning surface-local coordinates instead. |
| `selector` | no | CSS selector targeting the element (`native.dom.selector` and default `elementPath`). |
| `elementPath` / `path` | no | Optional readable DOM path overriding `selector` for top-level `elementPath`. |
| `id` | no | HTML `id` attribute. |
| `classes` | no | CSS class list (surfaced in `appearance.classes` and `native.dom.classes`). |
| `text` | no | Short visible text excerpt (truncated to 120 chars). |
| `a11yId` | no | Accessibility identifier or label (`native.dom.a11yId`). |
| `html` | no | Optional opening tag excerpt (`value` and `src` attributes are redacted). Synthesized safely when omitted. |
| `component` | no | Component name (formatted into `react` and `components`). |
| `file`, `line` | no | Source file and 1-based line number (formatted as `component: "<file>:<line>"`). |
| `url` | no | Page URL loaded in the webview (surfaced in top-level `url` and `native.webUrl`, used by project URL routing). |

### Optional v2 response fields

| Field | Meaning |
| --- | --- |
| `sessionId`, `generation` | Return the current values for the hit surface. If the manifest advertised either field, the reply must include that field and match it exactly. |
| `documentGeneration` | Nonnegative integer for the loaded document. It travels with the annotation and is separate from the manifest generation. |
| `documentUrl` | Explicit document URL. Takes precedence over `url`. |
| `surfaceKind`, `panelId`, `environmentId`, `threadId`, `isPreviewRoute` | Same types as in the manifest. The reply overrides the manifest for each field it supplies. |

Annotator rejects a missing or mismatched advertised identity. It uses only frozen context for that surface, so a newer tab cannot supply the DOM or URL. After a mismatch, hover requests pause for one second or until the manifest changes. Clicks and Option-drags can still retry. A v1 publisher without identity fields cannot detect these changes.

Only the ownership fields and `documentGeneration` join the existing `native.surface` fields. IDs are trimmed and must contain 1–200 ASCII letters, digits, dots, underscores, colons or hyphens. Invalid ownership values are omitted. Session IDs, manifest generations, endpoints and bearer tokens stay local.

Annotator removes credentials, fragments and sensitive query parameters from surface and Accessibility URLs before setting both `url` and `native.webUrl`. For example, `http://127.0.0.1:8080/view?bridge_token=example&page=2#details` becomes `http://127.0.0.1:8080/view?page=2`. If the sanitized URL exceeds 1,000 characters, Annotator drops the query first and shortens the path only if needed. An unusable URL leaves `native.webUrl` null and uses the app URL for routing.

## 4. Web anchor v1

A web hit tester can add `webAnchor` to a v1 or v2 reply. The web overlay and
DevTools probe use the same format. The annotation carries it at the top level.
The version belongs to the anchor alone. Missing, unsupported or malformed
anchors do not invalidate the hit or bypass its identity checks.

```json
{
  "webAnchor": {
    "version": 1,
    "pathname": "/pricing",
    "selector": "#buy",
    "shadowPath": ["#card"],
    "boundingBox": { "x": 100, "y": 120, "width": 200, "height": 40 },
    "x": 15, "y": 450,
    "fx": 0.25, "fy": 0.75,
    "scrollX": 0, "scrollY": 300,
    "viewportWidth": 1000, "viewportHeight": 600,
    "isFixed": true,
    "tag": "button",
    "connAnchor": { "v": 1, "selector": "#card >>> #buy", "fx": 0.25, "fy": 0.75 }
  }
}
```

All numbers must be finite. Use the outer page's CSS viewport, before any
conversion to screen points or device pixels.

| Field | Meaning |
| --- | --- |
| `version` | Integer `1`. |
| `pathname` | The URL's encoded path, including the leading slash. Use `/` at the root. Exclude credentials, query and fragment. The sanitized document URL takes precedence. |
| `selector` | A unique CSS selector in the final root. Prefer a unique ID or test ID. Check structural paths for uniqueness. Omit for geometry alone. |
| `framePath` | Optional iframe selectors, outermost first. Enter only same-origin documents. A frame selector may join open shadow hosts with ` >>> `. |
| `shadowPath` | Optional CSS selectors for open shadow hosts in the final document, outermost first. Enter each root before querying the next selector. |
| `boundingBox` | Unrounded viewport `x`, `y`, positive `width` and `height` in CSS pixels. Include enclosing frame offsets and scale. |
| `x`, `y` | `100 * clientX / viewportWidth` (0–100) and `clientY + scrollY` in document CSS pixels, even for fixed elements. |
| `fx`, `fy` | Click fractions within the box (0–1), measured from its top left. |
| `scrollX`, `scrollY`, `viewportWidth`, `viewportHeight` | Page scroll offsets and positive viewport dimensions at capture, in CSS pixels. |
| `isFixed` | Boolean. A fixed or sticky shell keeps the viewport Y on fallback. |
| `tag`, `text`, `modal` | Optional replay checks. Use the local tag name, a short whitespace-normalized text sample for positional selectors, and `true` for modal content. |
| `connAnchor` | Optional Commander projection described below. |
| `region` | Optional normalized viewport rectangle for a drag. |
| `viewportOnly` | Optional `true` for legacy or Accessibility estimates. Use viewport points as units and zero scroll when CSS metrics are unavailable. Only the ratios are meaningful. |

The browser package exports `buildWebAnchor(element, clientX, clientY)` and
`resolveWebAnchor(anchor)`. Pass the click in the caller's viewport. For a
frame, pass its inner target and the click in the outer viewport. The builder
returns no anchor if it cannot form a unique path.

### Record and Commander compatibility

For a web capture, top-level `pathname` holds the page path. Window titles and
surface labels stay in `native.window` and `native.surface`. A native capture
keeps its original screen `boundingBox`, display `screenSize`, surface frame
and screenshot. Use only `webAnchor` for web geometry. Without a known path
or viewport, keep the evidence and omit the anchor.

Copy `x` and `isFixed` to the record. Commander reads the record's `y` as
`webAnchor.y - scrollY` for fixed pins and `webAnchor.y` otherwise. Copy
`connAnchor` to `metadata.connAnchor`, keeping host metadata. It has exactly
`{ v: 1, selector, fx, fy }`. Join the shadow hosts and target with a literal
` >>> `. Commander cannot traverse frames with this selector. Omit this projection
for frames, regions and viewport estimates.

For Option-drag, intersect the screen rectangle with the registered viewport.
Divide its local left and width by viewport width, and its local top and height
by viewport height. Store the result as `region: { rx, ry, rw, rh }`, with all
values in 0–1 and positive dimensions. Use the clipped center as the point.
Keep the full original drag in the record. Discard the midpoint element's selector.

### Replay outcomes

Check the document and origin before replay. The resolver checks the pathname.
Call it again after scroll, resize or a DOM change. The result uses viewport CSS
pixels. Quality describes the current replay attempt, never a promise at capture.

- **`exact`** returns the live element, box and point. Every selector must
  match exactly one element in its root. Verify any supplied tag, text and modal
  context. Apply the fractions to the live box after layout and zoom changes.
- **`approximate`** returns a box and point without an element. On missing,
  changed or ambiguous targets, use the X percentage and horizontal scroll
  delta, plus document Y minus current scroll. For fixed content use capture
  scroll instead. Scale regions and viewport-only estimates to the current viewport.
- **`unanchored`** returns no point. Keep the screenshot and comment without a
  marker for missing or invalid geometry, unknown versions, another path, a
  hidden target, an inaccessible frame or a closed modal. Never draw a pin on
  a guessed element.

The shared examples live in [web-anchors.json](../../../packages/annotator/tests/web-anchors.json).
Both the browser tests and Swift XCTest read this file.

## 5. Overlay, Record & Fallback

- **Overlay:** highlights the exact DOM `frame` with label `<App> · <Surface> · <element> [· <Component>]`.
- **Annotation record:** keeps both the DOM fields (`element`, `elementPath`, `url`, `component`, `react`, `components`, `appearance`, `native.dom`) and full parent desktop app context (`native.app`, `native.window`, `native.surface`, and any `native.ax` path).
- **Fallback:** missing manifests, invalid manifests and v1 misses use Accessibility. For a surface with session or generation checks, a failed hit uses the frozen Accessibility data or the window clipped to the surface.
- **Option-drag:** the midpoint selects the primary window and registered surface or Accessibility web area. A drag can span iframes within the outer page viewport. The region keeps the URL and surface context without attaching a DOM element. The original drag stays in `boundingBox`. For regions, `native.crossesWindowBoundary` is true if any part extends outside that window or viewport, and false otherwise. Other modes omit it.
- **Screenshot:** the crop stays inside the display, window and any narrower surface or web area. Only element captures add up to 24 points of padding inside those bounds.
