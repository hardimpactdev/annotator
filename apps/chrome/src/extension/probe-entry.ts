import { buildWebAnchor } from "@nckrtl/annotator/web-anchor";
import type { ChromeSurfaceHit, ProbeInput, ProbeResult } from "../shared/protocol";
import {
    containsSensitiveControl,
    isSensitiveElement,
    isUsableRect,
    safeA11yId,
    safeClasses,
    safeId,
    safeVisibleText,
    sanitizeDocumentUrl,
    type Rect,
} from "../shared/sanitize";
import { validateViewportGeometry, viewportFramesMatch } from "../shared/viewport";

const IGNORED_ANNOTATION_UI = [
    "[data-feedback-toolbar]",
    "[data-agentation-toolbar]",
    "[data-annotation-chrome]",
    "[data-annotation-fab]",
    "[data-annotation-popup]",
    "[data-annotation-marker]",
    "#toolbar-agentation-root",
];

const MEANINGFUL_CLASS = (value: string): boolean =>
    value.length > 2 && !/^[a-z]{1,2}$/.test(value) && !/[A-Z0-9]{5,}/.test(value);

function parentCrossingShadow(el: Element | null): Element | null {
    if (!el) return null;
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode();
    return root && root.nodeType === 11 ? ((root as ShadowRoot).host ?? null) : null;
}

function isIgnoredAnnotationUi(el: Element | null): boolean {
    let cur = el;
    while (cur) {
        if (IGNORED_ANNOTATION_UI.some((selector) => cur!.matches(selector))) return true;
        cur = parentCrossingShadow(cur);
    }
    return false;
}

function readableElementPath(target: Element, maxDepth = 4): string {
    const parts: string[] = [];
    let current: Element | null = target;
    let depth = 0;

    while (current && depth < maxDepth) {
        const tag = current.localName.toLowerCase();
        if (tag === "html" || tag === "body") break;

        let identifier = tag;
        if (typeof current.className === "string" && current.className) {
            const meaningfulClass = current.className
                .split(/\s+/)
                .find((value) => MEANINGFUL_CLASS(value) || value.includes("/"));
            if (meaningfulClass) {
                identifier = `.${meaningfulClass.split("_")[0]}`;
            } else if (current.id) {
                identifier = `#${current.id}`;
            }
        } else if (current.id) {
            identifier = `#${current.id}`;
        }

        const nextParent = parentCrossingShadow(current);
        if (!current.parentElement && nextParent) {
            identifier = `⟨shadow⟩ ${identifier}`;
        }
        if (identifier === "div" || identifier === "span") {
            current = nextParent;
            continue;
        }
        parts.unshift(identifier);
        current = nextParent;
        depth += 1;
    }

    return parts.join(" > ");
}

function liftRectThroughFrames(el: Element): Rect | null {
    const initial = el.getBoundingClientRect();
    let box: Rect = {
        x: initial.x,
        y: initial.y,
        width: initial.width,
        height: initial.height,
    };
    let outer = el;
    while (outer.ownerDocument !== document) {
        const frame = outer.ownerDocument.defaultView?.frameElement;
        if (!frame) return null;
        const rect = frame.getBoundingClientRect();
        const ow = (frame as HTMLElement).offsetWidth;
        const oh = (frame as HTMLElement).offsetHeight;
        if (!ow || !oh) return null;
        const sx = rect.width / ow;
        const sy = rect.height / oh;
        box = {
            x: rect.x + (frame.clientLeft + box.x) * sx,
            y: rect.y + (frame.clientTop + box.y) * sy,
            width: box.width * sx,
            height: box.height * sy,
        };
        outer = frame;
    }
    return isUsableRect(box) ? box : null;
}

/**
 * Finds the deepest DOM element at outer-viewport CSS coordinates `(outerX, outerY)`,
 * descending through open shadow roots and same-origin iframes only.
 */
function deepElementAt(outerX: number, outerY: number): Element | null {
    if (typeof document.elementFromPoint !== "function") return null;
    let doc: Document = document;
    let cx = outerX;
    let cy = outerY;
    let el: Element | null = doc.elementFromPoint(cx, cy);
    for (let depth = 0; depth < 12 && el; depth += 1) {
        while (el?.shadowRoot) {
            const deeper = el.shadowRoot.elementFromPoint(cx, cy);
            if (!deeper || deeper === el) break;
            el = deeper;
        }
        if (!el || el.localName !== "iframe") break;
        let childDoc: Document | null = null;
        try {
            childDoc = (el as HTMLIFrameElement).contentDocument;
        } catch {
            break;
        }
        if (!childDoc || typeof childDoc.elementFromPoint !== "function") break;
        const rect = el.getBoundingClientRect();
        const ow = (el as HTMLElement).offsetWidth;
        const oh = (el as HTMLElement).offsetHeight;
        if (!ow || !oh || !rect.width || !rect.height) break;
        const sx = rect.width / ow;
        const sy = rect.height / oh;
        cx = (cx - rect.x) / sx - el.clientLeft;
        cy = (cy - rect.y) / sy - el.clientTop;
        const inner = childDoc.elementFromPoint(cx, cy);
        if (!inner) break;
        doc = childDoc;
        el = inner;
    }
    return el;
}

function fallbackSelector(el: Element): string {
    const tag = el.localName.toLowerCase();
    const id = safeId(el);
    if (id) return `${tag}#${id}`;
    const classes = safeClasses(el);
    if (classes.length > 0) return `${tag}.${classes.slice(0, 3).join(".")}`;
    return tag;
}

/**
 * Self-contained pure-DOM entry point executed strictly on-demand inside
 * Chrome's ISOLATED world. Leaves no globals, listeners, or MAIN-world bridge.
 */
export function probeDocument(input: ProbeInput): ProbeResult {
    const cleanUrl = sanitizeDocumentUrl(location.href);
    if (!cleanUrl) return { ok: false, reason: "unsupported" };
    if (cleanUrl.origin !== input.expectedOrigin) return { ok: false, reason: "stale" };

    const zoom = Number.isFinite(input.zoom) && input.zoom > 0 ? input.zoom : 1;
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    const outerWidth = window.outerWidth;
    const outerHeight = window.outerHeight;
    const screenX = window.screenX;
    const screenY = window.screenY;
    const visualViewportScale =
        typeof window.visualViewport?.scale === "number" &&
        Number.isFinite(window.visualViewport.scale)
            ? window.visualViewport.scale
            : 1;

    const windowBounds: Rect = input.windowBounds ?? {
        x: screenX,
        y: screenY,
        width: outerWidth,
        height: outerHeight,
    };

    const validated = validateViewportGeometry({
        windowBounds,
        innerWidth,
        innerHeight,
        zoom,
        visualViewportScale,
    });
    if (!validated.ok) {
        return { ok: false, reason: validated.reason, detail: validated.detail };
    }

    const viewportFrame = validated.frame;
    const viewportWidth = viewportFrame.width;
    const viewportHeight = viewportFrame.height;

    if (input.mode === "measure") {
        return {
            ok: true,
            kind: "measure",
            origin: cleanUrl.origin,
            pathname: cleanUrl.pathname,
            documentUrl: cleanUrl.documentUrl,
            viewportFrame,
            windowBounds: validated.windowBounds,
            innerWidth,
            innerHeight,
            visualViewportScale,
            chromeTop: validated.chromeTop,
            zoom,
        };
    }

    if (cleanUrl.pathname !== input.expectedPathname) {
        return { ok: false, reason: "stale", viewportFrame };
    }

    if (input.expectedFrame && !viewportFramesMatch(viewportFrame, input.expectedFrame)) {
        return { ok: false, reason: "stale", viewportFrame };
    }

    const { localX, localY } = input;
    if (
        !Number.isFinite(localX) ||
        !Number.isFinite(localY) ||
        localX < 0 ||
        localY < 0 ||
        localX > viewportWidth ||
        localY > viewportHeight
    ) {
        return { ok: false, reason: "miss" };
    }

    const clientX = localX / zoom;
    const clientY = localY / zoom;
    const target = deepElementAt(clientX, clientY);
    if (!target || isIgnoredAnnotationUi(target)) {
        return { ok: false, reason: "miss" };
    }

    const rawAnchor = buildWebAnchor(target, clientX, clientY);
    const sensitive = isSensitiveElement(target) || containsSensitiveControl(target);
    const webAnchor = rawAnchor
        ? sensitive && rawAnchor.text !== undefined
            ? { ...rawAnchor, text: undefined }
            : rawAnchor
        : undefined;
    if (webAnchor && webAnchor.text === undefined) {
        delete webAnchor.text;
    }

    const cssBox = webAnchor?.boundingBox ?? liftRectThroughFrames(target);
    if (!cssBox || !isUsableRect({ x: cssBox.x, y: cssBox.y, width: cssBox.width * zoom, height: cssBox.height * zoom })) {
        return { ok: false, reason: "miss" };
    }

    const selectorParts = webAnchor
        ? [...(webAnchor.shadowPath ?? []), ...(webAnchor.selector ? [webAnchor.selector] : [])]
        : [];
    const selector = selectorParts.length > 0 ? selectorParts.join(" >>> ") : fallbackSelector(target);
    const elementPath = readableElementPath(target) || selector;
    const classes = safeClasses(target);
    const text = safeVisibleText(target);
    const a11yId = safeA11yId(target);
    const id = safeId(target);

    const hit: ChromeSurfaceHit = {
        tag: target.localName.toLowerCase(),
        selector,
        elementPath,
        ...(id ? { id } : {}),
        ...(classes.length > 0 ? { classes } : {}),
        ...(text ? { text } : {}),
        ...(a11yId ? { a11yId } : {}),
        documentUrl: cleanUrl.documentUrl,
        ...(webAnchor ? { webAnchor } : {}),
        frame: {
            x: cssBox.x * zoom,
            y: cssBox.y * zoom,
            width: cssBox.width * zoom,
            height: cssBox.height * zoom,
        },
        frameCoordinateSpace: "surface",
        documentGeneration: input.documentGeneration,
        surfaceKind: "browser",
    };

    return { ok: true, kind: "hit", hit };
}
