import type { CaptureWindowHint } from "./protocol";
import { isUsableRect, type Rect } from "./sanitize";

export const WINDOW_BOUNDS_TOLERANCE_PT = 6;

export type WindowCandidate = {
    id: number;
    focused: boolean;
    incognito: boolean;
    type?: string;
    state?: string;
    bounds?: Rect;
};

export type WindowSelectionInput = {
    /** Front-to-back native on-screen window hints for Chrome's PID, when provided by Annotator. */
    targetWindows?: CaptureWindowHint[];
    /** Result of unfiltered `chrome.windows.getLastFocused()` so popup/devtools/unfocused states are visible. */
    lastFocused?: WindowCandidate | null;
    /** Result of `chrome.windows.getAll({ windowTypes: ["normal"] })`. */
    normalWindows?: WindowCandidate[];
};

export type WindowSelectionResult =
    | {
          ok: true;
          windowId: number;
          matchedCgWindowId?: number;
      }
    | {
          ok: false;
          reason:
              | "no-window"
              | "window-not-focused"
              | "incognito-window"
              | "non-normal-window"
              | "window-minimized"
              | "window-bounds-mismatch"
              | "window-ambiguous";
      };

export function windowBoundsMatch(
    a: Rect,
    b: Rect,
    tolerance = WINDOW_BOUNDS_TOLERANCE_PT,
): boolean {
    return (
        Math.abs(a.x - b.x) <= tolerance &&
        Math.abs(a.y - b.y) <= tolerance &&
        Math.abs(a.width - b.width) <= tolerance &&
        Math.abs(a.height - b.height) <= tolerance
    );
}

/**
 * Proves which Chrome normal window corresponds to the frontmost native Chrome window
 * before any tab query, URL read, or DOM probe occurs.
 *
 * Security invariants:
 * - Evaluates ONLY the first front-to-back native hint (`targetWindows[0]`), never falling
 *   through to lower/background hints.
 * - Requires active focus (`lastFocused.focused === true` and `frontHint.focused !== false`),
 *   so an invisible Incognito window in front of a single matching normal window with identical
 *   bounds never binds or leaks the hidden normal window.
 * - Uses Chrome's authoritative `lastFocused` window (unfiltered, so focused popups/DevTools
 *   are rejected) rather than `Array.find` by bounds, preventing older hidden windows with
 *   identical frames (stacked or on another Space) from binding to the frontmost CGWindowID.
 * - Declines cleanly to standalone macOS Accessibility whenever ownership cannot be proved.
 */
export function selectTargetWindow(input: WindowSelectionInput): WindowSelectionResult {
    const frontHint =
        input.targetWindows && input.targetWindows.length > 0 ? input.targetWindows[0] : undefined;

    if (frontHint !== undefined) {
        if (!isUsableRect(frontHint.frame)) {
            return { ok: false, reason: "no-window" };
        }
        if (frontHint.focused === false) {
            return { ok: false, reason: "window-not-focused" };
        }
    }

    const last = input.lastFocused;
    if (!last || typeof last.id !== "number") {
        return { ok: false, reason: "no-window" };
    }
    if (last.incognito) {
        return { ok: false, reason: "incognito-window" };
    }
    if (last.type !== undefined && last.type !== "normal") {
        return { ok: false, reason: "non-normal-window" };
    }
    if (last.state === "minimized") {
        return { ok: false, reason: "window-minimized" };
    }
    if (last.focused !== true) {
        return { ok: false, reason: "window-not-focused" };
    }
    if (!isUsableRect(last.bounds)) {
        return { ok: false, reason: "no-window" };
    }

    if (frontHint !== undefined && !windowBoundsMatch(last.bounds, frontHint.frame)) {
        return { ok: false, reason: "window-bounds-mismatch" };
    }

    if (input.normalWindows !== undefined) {
        const listed = input.normalWindows.find((w) => w.id === last.id);
        if (
            !listed ||
            listed.incognito ||
            listed.state === "minimized" ||
            listed.focused !== true ||
            (listed.type !== undefined && listed.type !== "normal") ||
            !isUsableRect(listed.bounds) ||
            !windowBoundsMatch(listed.bounds, last.bounds)
        ) {
            return { ok: false, reason: "window-ambiguous" };
        }
    }

    return {
        ok: true,
        windowId: last.id,
        ...(frontHint?.windowId !== undefined ? { matchedCgWindowId: frontHint.windowId } : {}),
    };
}
