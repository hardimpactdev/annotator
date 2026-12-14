export type Rect = {
    x: number;
    y: number;
    width: number;
    height: number;
};

export type SanitizedDocumentUrl = {
    origin: string;
    pathname: string;
    documentUrl: string;
};

const MAX_DOCUMENT_URL_LENGTH = 1000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SENSITIVE_TAGS = new Set(["input", "textarea", "select", "option", "optgroup"]);
const SENSITIVE_AUTOCOMPLETE_RE =
    /\b(?:current-password|new-password|one-time-code|cc-[a-z-]+|webauthn)\b/i;

/**
 * Accepts only http(s) URLs and returns origin + encoded pathname.
 * Always strips userinfo, query parameters, and fragments so no unapproved
 * query/fragment/credential data leaves Chrome.
 */
export function sanitizeDocumentUrl(rawUrl: unknown): SanitizedDocumentUrl | null {
    if (typeof rawUrl !== "string") return null;
    const trimmed = rawUrl.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return null;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.origin === "null") return null;

    let pathname = parsed.pathname || "/";
    if (!pathname.startsWith("/")) pathname = `/${pathname}`;
    if (
        pathname.includes("?") ||
        pathname.includes("#") ||
        pathname.includes("\\") ||
        CONTROL_CHAR_RE.test(pathname)
    ) {
        return null;
    }

    const origin = parsed.origin;
    let documentUrl = `${origin}${pathname}`;
    if (documentUrl.length > MAX_DOCUMENT_URL_LENGTH) {
        const available = MAX_DOCUMENT_URL_LENGTH - origin.length;
        if (available < 1) return null;
        let shortened = pathname.slice(0, available);
        while (shortened.length > 1) {
            try {
                decodeURIComponent(shortened);
                break;
            } catch {
                shortened = shortened.slice(0, -1);
            }
        }
        pathname = shortened;
        documentUrl = `${origin}${pathname}`;
    }

    return { origin, pathname, documentUrl };
}

/**
 * Exact Chrome match pattern for an explicit user-granted host (`https://example.test/*`).
 * Chrome match patterns forbid port numbers; per-port isolation is additionally enforced
 * by our extension's exact `origin` allowlist (`scheme://host:port`).
 */
export function originPermissionPattern(rawUrl: unknown): string | null {
    const clean = sanitizeDocumentUrl(rawUrl);
    if (!clean) return null;
    try {
        const parsed = new URL(clean.origin);
        return `${parsed.protocol}//${parsed.hostname}/*`;
    } catch {
        return null;
    }
}

export function isValidOrigin(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const clean = sanitizeDocumentUrl(value);
    return clean !== null && clean.origin === value;
}

export function isUsableRect(rect: unknown): rect is Rect {
    if (!rect || typeof rect !== "object") return false;
    const { x, y, width, height } = rect as Record<string, unknown>;
    return (
        typeof x === "number" &&
        typeof y === "number" &&
        typeof width === "number" &&
        typeof height === "number" &&
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(width) &&
        Number.isFinite(height) &&
        width >= 2 &&
        height >= 2
    );
}

export function truncate(text: string, limit: number): string {
    return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

export function normalizeWhitespace(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

export function isSensitiveElement(el: Element): boolean {
    let cur: Element | null = el;
    while (cur) {
        const tag = cur.localName.toLowerCase();
        if (SENSITIVE_TAGS.has(tag)) return true;
        if ((cur as HTMLElement).isContentEditable) return true;
        const contentEditable = cur.getAttribute("contenteditable");
        if (contentEditable !== null && contentEditable.toLowerCase() !== "false") return true;
        const autocomplete = cur.getAttribute("autocomplete");
        if (autocomplete && SENSITIVE_AUTOCOMPLETE_RE.test(autocomplete)) return true;
        const parent: Element | null = cur.parentElement;
        if (parent) {
            cur = parent;
        } else {
            const root = cur.getRootNode();
            cur = root && root.nodeType === 11 ? ((root as ShadowRoot).host ?? null) : null;
        }
    }
    return false;
}

export function containsSensitiveControl(el: Element): boolean {
    if (isSensitiveElement(el)) return true;
    try {
        return el.querySelector("input, textarea, select, [contenteditable]") !== null;
    } catch {
        return false;
    }
}

/**
 * Extracts a short visible text excerpt for non-form elements.
 * Returns undefined for form inputs, textareas, selects, contenteditable nodes,
 * or containers holding form controls so user-entered secrets never leave the page.
 */
export function safeVisibleText(el: Element): string | undefined {
    if (containsSensitiveControl(el)) return undefined;
    const text = normalizeWhitespace(el.textContent ?? "");
    return text ? truncate(text, 120) : undefined;
}

export function safeA11yId(el: Element): string | undefined {
    for (const attr of ["data-testid", "data-a11y-id", "aria-label"]) {
        const raw = el.getAttribute(attr);
        if (!raw) continue;
        const clean = normalizeWhitespace(raw);
        if (clean) return truncate(clean, 120);
    }
    return undefined;
}

export function safeId(el: Element): string | undefined {
    const raw = el.id?.trim();
    return raw ? truncate(raw, 120) : undefined;
}

export function safeClasses(el: Element): string[] {
    const list: string[] = [];
    if (el.classList && el.classList.length > 0) {
        for (const token of el.classList) {
            const clean = token.trim();
            if (clean) list.push(truncate(clean, 80));
            if (list.length >= 32) break;
        }
        return list;
    }
    if (typeof el.className === "string" && el.className.trim()) {
        for (const token of el.className.split(/\s+/)) {
            const clean = token.trim();
            if (clean) list.push(truncate(clean, 80));
            if (list.length >= 32) break;
        }
    }
    return list;
}
