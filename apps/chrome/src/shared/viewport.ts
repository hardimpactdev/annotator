import { isUsableRect, type Rect } from "./sanitize";

/**
 * Maximum top-only browser chrome height (tab strip + toolbar + bookmarks bar + single infobar)
 * on macOS Chrome before vertical inset becomes ambiguous with bottom-docked DevTools or panels.
 * Normal macOS Chrome is ~88 pt (no bookmarks bar) to ~124 pt (with bookmarks bar).
 * Bottom-docked DevTools adds >= 100 pt on top of top chrome (>= 188 pt total).
 */
export const MAX_NORMAL_TOP_CHROME_PT = 152;

/**
 * Maximum allowed drift (in screen points) between a published viewport frame and live
 * hit-time viewport geometry before treating the surface as stale.
 */
export const MAX_VIEWPORT_DRIFT_PT = 2;

export type ViewportMetrics = {
    windowBounds: Rect;
    innerWidth: number;
    innerHeight: number;
    zoom: number;
    visualViewportScale?: number;
};

export type ValidatedViewport = {
    ok: true;
    frame: Rect;
    windowBounds: Rect;
    chromeTop: number;
    zoom: number;
};

export type DeclinedViewport = {
    ok: false;
    reason: "ambiguous_viewport" | "unsupported";
    detail:
        | "invalid_dimensions"
        | "pinch_zoom"
        | "horizontal_inset"
        | "negative_vertical_inset"
        | "excessive_vertical_inset"
        | "unusable_frame";
};

export type ViewportValidationResult = ValidatedViewport | DeclinedViewport;

/**
 * Validates that a Chrome tab's viewport fills the full window width and sits within
 * normal top-only browser chrome bounds (no left/right side panel, no horizontally or
 * bottom-docked DevTools, no pinch-zoom). Declines ambiguous layouts so Annotator
 * falls back cleanly to standalone macOS Accessibility instead of pinning the wrong element.
 */
export function validateViewportGeometry(metrics: ViewportMetrics): ViewportValidationResult {
    const { windowBounds, innerWidth, innerHeight, zoom, visualViewportScale } = metrics;
    if (
        !isUsableRect(windowBounds) ||
        !Number.isFinite(innerWidth) ||
        !Number.isFinite(innerHeight) ||
        !Number.isFinite(zoom) ||
        innerWidth < 2 ||
        innerHeight < 2 ||
        zoom <= 0
    ) {
        return { ok: false, reason: "unsupported", detail: "invalid_dimensions" };
    }

    if (
        visualViewportScale !== undefined &&
        Number.isFinite(visualViewportScale) &&
        Math.abs(visualViewportScale - 1) > 0.01
    ) {
        return { ok: false, reason: "ambiguous_viewport", detail: "pinch_zoom" };
    }

    const viewportWidth = innerWidth * zoom;
    const viewportHeight = innerHeight * zoom;
    // Allow small rounding tolerance for integer CSS innerWidth/innerHeight across non-integer zoom factors.
    const dimTolerance = Math.max(4, Math.ceil(zoom) + 2);

    const horizontalInset = windowBounds.width - viewportWidth;
    if (Math.abs(horizontalInset) > dimTolerance) {
        return { ok: false, reason: "ambiguous_viewport", detail: "horizontal_inset" };
    }

    const verticalInset = windowBounds.height - viewportHeight;
    if (verticalInset < -dimTolerance) {
        return { ok: false, reason: "ambiguous_viewport", detail: "negative_vertical_inset" };
    }
    if (verticalInset > MAX_NORMAL_TOP_CHROME_PT) {
        return { ok: false, reason: "ambiguous_viewport", detail: "excessive_vertical_inset" };
    }

    const chromeTop = Math.max(0, verticalInset);
    const frame: Rect = {
        x: windowBounds.x,
        y: windowBounds.y + chromeTop,
        width: viewportWidth,
        height: viewportHeight,
    };

    if (!isUsableRect(frame)) {
        return { ok: false, reason: "unsupported", detail: "unusable_frame" };
    }

    return {
        ok: true,
        frame,
        windowBounds: {
            x: windowBounds.x,
            y: windowBounds.y,
            width: windowBounds.width,
            height: windowBounds.height,
        },
        chromeTop,
        zoom,
    };
}

export function viewportFramesMatch(
    actual: Rect,
    expected: Rect,
    tolerance = MAX_VIEWPORT_DRIFT_PT,
): boolean {
    return (
        Math.abs(actual.x - expected.x) <= tolerance &&
        Math.abs(actual.y - expected.y) <= tolerance &&
        Math.abs(actual.width - expected.width) <= tolerance &&
        Math.abs(actual.height - expected.height) <= tolerance
    );
}
