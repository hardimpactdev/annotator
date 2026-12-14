# Offscreen Webview Surface Hit-Test Contract

Offscreen-rendered webviews (such as CEF painting to a Metal or GPU canvas) do not expose an `AXWebArea` to macOS Accessibility. Any desktop app with offscreen webviews can advertise its active webview rects so Annotator highlights exact DOM elements and submits full DOM + desktop app context.

Annotator stays app-agnostic: it reads only per-PID manifests and calls loopback HTTP endpoints.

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
| `surfaces[].label` | no | Human-readable panel/surface name (shown in the overlay label, `pathname`, and `native.surface.label`). |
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

## 4. Overlay, Record & Fallback

- **Overlay:** highlights the exact DOM `frame` with label `<App> · <Surface> · <element> [· <Component>]`.
- **Annotation record:** keeps both the DOM fields (`element`, `elementPath`, `url`, `component`, `react`, `components`, `appearance`, `native.dom`) and full parent desktop app context (`native.app`, `native.window`, `native.surface`, and any `native.ax` path).
- **Fallback:** missing manifests, invalid manifests and v1 misses use Accessibility. For a surface with session or generation checks, a failed hit uses the frozen Accessibility data or the window clipped to the surface.
- **Option-drag:** the midpoint selects the primary window and registered surface or Accessibility web area. A drag can span iframes within the outer page viewport. The region keeps the URL and surface context without attaching a DOM element. The original drag stays in `boundingBox`. For regions, `native.crossesWindowBoundary` is true if any part extends outside that window or viewport, and false otherwise. Other modes omit it.
- **Screenshot:** the crop stays inside the display, window and any narrower surface or web area. Only element captures add up to 24 points of padding inside those bounds.
