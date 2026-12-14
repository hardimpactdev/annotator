import { isAnnotationUi, isElementFixed } from "./dom";
import type { AnnotationRect } from "./types";

export type ConnAnchor = { v: 1; selector: string; fx: number; fy: number };
export type WebRegion = { rx: number; ry: number; rw: number; rh: number };

export type WebAnchor = {
    version: 1;
    pathname: string;
    selector?: string;
    shadowPath?: string[];
    framePath?: string[];
    boundingBox: AnnotationRect;
    x: number;
    y: number;
    fx: number;
    fy: number;
    scrollX: number;
    scrollY: number;
    viewportWidth: number;
    viewportHeight: number;
    isFixed: boolean;
    connAnchor?: ConnAnchor;
    region?: WebRegion;
    /** Native viewport estimates without CSS or document scroll measurements. */
    viewportOnly?: boolean;
    tag?: string;
    text?: string;
    modal?: boolean;
};

type Placement = { x: number; y: number; boundingBox: AnnotationRect };
export type WebAnchorResolution =
    | ({ quality: "exact"; element: Element } & Placement)
    | ({ quality: "approximate" } & Placement)
    | { quality: "unanchored" };
export type ReplayQuality = WebAnchorResolution["quality"];

const shadowSeparator = " >>> ";
const modalSelector =
    'dialog, [popover], [aria-modal="true"], [role="dialog"], [role="alertdialog"]';
const fraction = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 10000) / 10000;
const excerpt = (el: Element) => (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 80);

function unique(root: Document | ShadowRoot, selector: string): Element | undefined {
    try {
        const matches = root.querySelectorAll(selector);
        return matches.length === 1 ? matches[0] : undefined;
    } catch {
        return undefined;
    }
}

function localSelector(element: Element, root: Document | ShadowRoot): string | undefined {
    const parts: string[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
        const testId = node.getAttribute("data-testid");
        const stable = [
            node.id && "#" + CSS.escape(node.id),
            testId && '[data-testid="' + CSS.escape(testId) + '"]',
        ].find((key) => key && unique(root, key) === node);
        if (stable) {
            parts.unshift(stable);
            break;
        }
        const tag = CSS.escape(node.localName);
        const siblings = Array.from((node.parentElement ?? root).children).filter(
            (child) => child.localName === node?.localName,
        );
        parts.unshift(
            siblings.length > 1 ? tag + ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")" : tag,
        );
    }
    const selector = parts.join(" > ");
    return unique(root, selector) === element ? selector : undefined;
}

// Named elements can expose document.host, even when the root is not a shadow root.
function shadowHost(root: Node): Element | null {
    if (root?.nodeType !== 11) return null;
    const host = (root as ShadowRoot).host;
    return host?.nodeType === 1 ? host : null;
}

function selectorPath(el: Element): string[] | undefined {
    const path: string[] = [];
    for (;;) {
        const root = el.getRootNode() as Document | ShadowRoot;
        const host = shadowHost(root);
        if (root !== el.ownerDocument && (!host || (root as ShadowRoot).mode !== "open")) return;
        const part = localSelector(el, root);
        if (!part) return;
        path.unshift(part);
        if (!host) return path;
        el = host;
    }
}

function ancestor(el: Element, selector: string): Element | undefined {
    for (let node: Element | null = el; node;) {
        if (node.matches(selector)) return node;
        node = node.assignedSlot ?? node.parentElement ?? shadowHost(node.getRootNode());
    }
}

function inModal(el: Element): boolean {
    return !!ancestor(el, modalSelector);
}

// Convert a frame's content coordinates to its parent's CSS viewport, including borders and scale.
function lift(box: AnnotationRect, frame: Element): AnnotationRect {
    const rect = frame.getBoundingClientRect();
    const sx = rect.width / (frame as HTMLElement).offsetWidth;
    const sy = rect.height / (frame as HTMLElement).offsetHeight;
    return {
        x: rect.x + (frame.clientLeft + box.x) * sx,
        y: rect.y + (frame.clientTop + box.y) * sy,
        width: box.width * sx,
        height: box.height * sy,
    };
}

/** The click is in the caller's viewport, even for an element in a same-origin frame. */
export function buildWebAnchor(
    element: Element,
    clientX: number,
    clientY: number,
): WebAnchor | undefined {
    if (
        !location.pathname.startsWith("/") ||
        !Number.isFinite(clientX) ||
        !Number.isFinite(clientY)
    )
        return;
    const path = selectorPath(element);
    const selector = path?.pop();
    if (!path || !selector) return;
    const { x, y, width, height } = element.getBoundingClientRect();
    let box = { x, y, width, height };
    const framePath: string[] = [];
    let outer = element;
    let modal = inModal(element);
    while (outer.ownerDocument !== document) {
        const frame = outer.ownerDocument.defaultView?.frameElement;
        if (!frame) return;
        const parts = selectorPath(frame);
        if (!parts) return;
        framePath.unshift(parts.join(shadowSeparator));
        box = lift(box, frame);
        outer = frame;
        modal ||= inModal(frame);
    }
    if (!validBox(box)) return;
    const fx = fraction((clientX - box.x) / box.width);
    const fy = fraction((clientY - box.y) / box.height);
    return {
        version: 1,
        pathname: location.pathname,
        selector,
        ...(path.length && { shadowPath: path }),
        ...(framePath.length
            ? { framePath }
            : {
                  connAnchor: { v: 1, selector: [...path, selector].join(shadowSeparator), fx, fy },
              }),
        boundingBox: box,
        x: Math.min(100, Math.max(0, (clientX / window.innerWidth) * 100)),
        y: clientY + window.scrollY,
        fx,
        fy,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        isFixed: isElementFixed(outer),
        tag: element.localName,
        ...([...framePath, ...path, selector].some((part) =>
            /:nth-(of-type|child)\(/.test(part),
        ) && { text: excerpt(element) }),
        ...(modal && { modal }),
    };
}

function find(doc: Document, parts: string[]): Element | undefined {
    let root: Document | ShadowRoot | null = doc;
    let el: Element | undefined;
    for (const part of parts) {
        if (!root) return;
        el = unique(root, part);
        if (!el) return;
        root = el.shadowRoot;
    }
    return el;
}

function validBox(box: AnnotationRect): boolean {
    return (
        !!box &&
        [box.x, box.y, box.width, box.height].every(Number.isFinite) &&
        box.width > 0 &&
        box.height > 0
    );
}

const unit = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1;
const validPath = (path?: string[]) =>
    path === undefined ||
    (Array.isArray(path) && path.every((s) => typeof s === "string" && s.trim().length > 0));

function valid(anchor: WebAnchor): boolean {
    const {
        version,
        pathname,
        selector,
        shadowPath,
        framePath,
        x,
        y,
        fx,
        fy,
        scrollX,
        scrollY,
        viewportWidth,
        viewportHeight,
        isFixed,
    } = anchor;
    return (
        version === 1 &&
        pathname === location.pathname &&
        pathname.startsWith("/") &&
        (selector === undefined || (typeof selector === "string" && !!selector.trim())) &&
        validPath(shadowPath) &&
        validPath(framePath) &&
        validBox(anchor.boundingBox) &&
        [x, y, scrollX, scrollY, viewportWidth, viewportHeight].every(Number.isFinite) &&
        x >= 0 &&
        x <= 100 &&
        unit(fx) &&
        unit(fy) &&
        viewportWidth > 0 &&
        viewportHeight > 0 &&
        typeof isFixed === "boolean" &&
        (anchor.modal === undefined || typeof anchor.modal === "boolean") &&
        (anchor.viewportOnly === undefined || typeof anchor.viewportOnly === "boolean") &&
        (anchor.region === undefined || (!!anchor.region && typeof anchor.region === "object"))
    );
}

const missing = { quality: "unanchored" } as const;

function fallback(anchor: WebAnchor): WebAnchorResolution {
    if (anchor.modal || document.querySelector("dialog:modal")) return missing;
    const { region, boundingBox: box } = anchor;
    if (region) {
        const { rx, ry, rw, rh } = region;
        if (
            ![rx, ry, rw, rh].every(unit) ||
            rw <= 0 ||
            rh <= 0 ||
            rx + rw > 1.000001 ||
            ry + rh > 1.000001
        )
            return missing;
        const boundingBox = {
            x: rx * innerWidth,
            y: ry * innerHeight,
            width: rw * innerWidth,
            height: rh * innerHeight,
        };
        return {
            quality: "approximate",
            x: boundingBox.x + boundingBox.width / 2,
            y: boundingBox.y + boundingBox.height / 2,
            boundingBox,
        };
    }
    const x =
        (anchor.x / 100) * innerWidth +
        (anchor.isFixed || anchor.viewportOnly ? 0 : anchor.scrollX - window.scrollX);
    const y = anchor.viewportOnly
        ? (anchor.y / anchor.viewportHeight) * innerHeight
        : anchor.y - (anchor.isFixed ? anchor.scrollY : window.scrollY);
    const width = (box.width * innerWidth) / anchor.viewportWidth;
    const height = anchor.viewportOnly
        ? (box.height * innerHeight) / anchor.viewportHeight
        : box.height;
    return {
        quality: "approximate",
        x,
        y,
        boundingBox: { x: x - anchor.fx * width, y: y - anchor.fy * height, width, height },
    };
}

/** Resolve afresh after scroll, layout changes or navigation. All returned coordinates are viewport CSS pixels. */
export function resolveWebAnchor(anchor?: WebAnchor | null): WebAnchorResolution {
    if (!anchor || typeof document === "undefined" || !valid(anchor)) return missing;
    if (anchor.region || anchor.viewportOnly || !anchor.selector) return fallback(anchor);
    const frames: Element[] = [];
    let doc = document;
    for (const part of anchor.framePath ?? []) {
        const frame = find(doc, part.split(shadowSeparator));
        if (!frame || frame.localName !== "iframe") return fallback(anchor);
        const child = (frame as HTMLIFrameElement).contentDocument;
        if (!child) return missing;
        frames.push(frame);
        doc = child;
    }
    const element = find(doc, [...(anchor.shadowPath ?? []), anchor.selector]);
    if (
        !element ||
        (anchor.tag && anchor.tag !== element.localName) ||
        (anchor.text !== undefined && anchor.text !== excerpt(element))
    )
        return fallback(anchor);
    if (isAnnotationUi(element) || (anchor.modal && ![element, ...frames].some(inModal)))
        return missing;
    const { x, y, width, height } = element.getBoundingClientRect();
    let box = { x, y, width, height };
    for (const node of [element, ...frames.reverse()]) {
        if (node !== element) box = lift(box, node);
        if (
            !validBox(box) ||
            (typeof node.checkVisibility === "function" &&
                !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
        )
            return missing;
        if (ancestor(node, '[inert], [aria-hidden="true"][role="dialog"]')) return missing;
        if (node.ownerDocument.querySelector("dialog:modal") && !ancestor(node, "dialog:modal"))
            return missing;
    }
    return {
        quality: "exact",
        element,
        x: box.x + anchor.fx * box.width,
        y: box.y + anchor.fy * box.height,
        boundingBox: box,
    };
}
