import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { WebAnchor } from "@nckrtl/annotator/web-anchor";
import type { ChromeSurfaceHit, HitFailureReason } from "../shared/protocol";
import { isUsableRect, sanitizeDocumentUrl, truncate } from "../shared/sanitize";

const MAX_REQUEST_BODY_BYTES = 4096;

export type HitTestQuery = {
    surfaceId: string;
    x: number;
    y: number;
    screenX: number;
    screenY: number;
    localX: number;
    localY: number;
};

export type ActiveSurfaceContext = {
    surfaceId: string;
    generation: number;
    documentGeneration: number;
    origin: string;
    pathname: string;
    documentUrl: string;
};

export type HitTestDispatchResult =
    | { ok: true; hit: ChromeSurfaceHit }
    | { ok: false; reason: HitFailureReason | "timeout" };

export type LoopbackServerOptions = {
    token: string;
    sessionId: string;
    getActiveSurface: () => ActiveSurfaceContext | null;
    dispatchHitTest: (
        query: HitTestQuery,
        surface: ActiveSurfaceContext,
    ) => Promise<HitTestDispatchResult>;
};

function constantTimeEquals(a: string, b: string): boolean {
    const hashA = createHash("sha256").update(a).digest();
    const hashB = createHash("sha256").update(b).digest();
    return timingSafeEqual(hashA, hashB);
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
    const data = JSON.stringify(body);
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Length": Buffer.byteLength(data),
        ...extraHeaders,
    });
    res.end(data);
}

function sendNoContent(res: ServerResponse): void {
    res.writeHead(204, { "Cache-Control": "no-store" });
    res.end();
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string | "too_large"> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let oversized = false;

        req.on("data", (chunk: Buffer) => {
            if (oversized) return;
            total += chunk.length;
            if (total > maxBytes) {
                oversized = true;
                resolve("too_large");
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            if (!oversized) resolve(Buffer.concat(chunks).toString("utf8"));
        });
        req.on("error", reject);
    });
}

function validateWebAnchor(anchor: unknown, expectedPathname: string): WebAnchor | undefined {
    if (!anchor || typeof anchor !== "object") return undefined;
    const a = anchor as Record<string, unknown>;
    if (a.version !== 1) return undefined;
    if (a.pathname !== expectedPathname || typeof a.pathname !== "string" || !a.pathname.startsWith("/")) {
        return undefined;
    }
    const box = a.boundingBox as Record<string, unknown> | undefined;
    if (
        !box ||
        typeof box !== "object" ||
        ![box.x, box.y, box.width, box.height].every((v) => typeof v === "number" && Number.isFinite(v)) ||
        (box.width as number) <= 0 ||
        (box.height as number) <= 0
    ) {
        return undefined;
    }
    const nums = [a.x, a.y, a.fx, a.fy, a.scrollX, a.scrollY, a.viewportWidth, a.viewportHeight];
    if (!nums.every((v) => typeof v === "number" && Number.isFinite(v))) return undefined;
    if ((a.x as number) < 0 || (a.x as number) > 100) return undefined;
    if ((a.fx as number) < 0 || (a.fx as number) > 1) return undefined;
    if ((a.fy as number) < 0 || (a.fy as number) > 1) return undefined;
    if ((a.viewportWidth as number) <= 0 || (a.viewportHeight as number) <= 0) return undefined;
    if (typeof a.isFixed !== "boolean") return undefined;
    return anchor as WebAnchor;
}

/**
 * Defense-in-depth sanitizer on the companion side: strips raw HTML if ever present,
 * strips unapproved query/fragment/userinfo from documentUrl, validates webAnchor v1,
 * and stamps authoritative sessionId / generation / documentGeneration.
 */
export function sanitizeCompanionHit(
    raw: ChromeSurfaceHit,
    sessionId: string,
    expected: ActiveSurfaceContext,
): ChromeSurfaceHit | null {
    const tag = typeof raw.tag === "string" ? raw.tag.trim().toLowerCase() : "";
    if (!tag || !isUsableRect(raw.frame)) return null;

    const cleanUrl = sanitizeDocumentUrl(raw.documentUrl);
    if (!cleanUrl || cleanUrl.origin !== expected.origin || cleanUrl.pathname !== expected.pathname) {
        return null;
    }

    const webAnchor = validateWebAnchor(raw.webAnchor, cleanUrl.pathname);
    const classes = Array.isArray(raw.classes)
        ? raw.classes
              .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
              .slice(0, 32)
              .map((c) => truncate(c.trim(), 80))
        : undefined;

    return {
        tag: truncate(tag, 60),
        ...(typeof raw.selector === "string" && raw.selector.trim()
            ? { selector: truncate(raw.selector.trim(), 300) }
            : {}),
        ...(typeof raw.elementPath === "string" && raw.elementPath.trim()
            ? { elementPath: truncate(raw.elementPath.trim(), 300) }
            : {}),
        ...(typeof raw.id === "string" && raw.id.trim() ? { id: truncate(raw.id.trim(), 120) } : {}),
        ...(classes && classes.length > 0 ? { classes } : {}),
        ...(typeof raw.text === "string" && raw.text.trim()
            ? { text: truncate(raw.text.replace(/\s+/g, " ").trim(), 120) }
            : {}),
        ...(typeof raw.a11yId === "string" && raw.a11yId.trim()
            ? { a11yId: truncate(raw.a11yId.trim(), 120) }
            : {}),
        documentUrl: cleanUrl.documentUrl,
        ...(webAnchor ? { webAnchor } : {}),
        frame: {
            x: raw.frame.x,
            y: raw.frame.y,
            width: raw.frame.width,
            height: raw.frame.height,
        },
        frameCoordinateSpace: "surface",
        sessionId,
        generation: expected.generation,
        documentGeneration: expected.documentGeneration,
        surfaceKind: "browser",
    };
}

/**
 * Loopback-only authenticated HTTP server for Annotator's `POST /hit-test` surface contract.
 */
export class LoopbackHitTestServer {
    private readonly server: Server;
    private readonly options: LoopbackServerOptions;
    private boundPort = 0;

    constructor(options: LoopbackServerOptions) {
        this.options = options;
        this.server = createServer((req, res) => {
            void this.handle(req, res).catch(() => {
                if (!res.headersSent) {
                    sendJson(res, 500, { error: "internal_error" });
                }
            });
        });
    }

    get port(): number {
        return this.boundPort;
    }

    get hitTestUrl(): string {
        return `http://127.0.0.1:${this.boundPort}/hit-test`;
    }

    async start(): Promise<number> {
        await new Promise<void>((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(0, "127.0.0.1", () => {
                this.server.off("error", reject);
                resolve();
            });
        });
        const address = this.server.address();
        if (!address || typeof address === "string") {
            throw new Error("Failed to bind loopback hit-test server");
        }
        this.boundPort = address.port;
        return this.boundPort;
    }

    async stop(): Promise<void> {
        await new Promise<void>((resolve) => {
            this.server.close(() => resolve());
        });
    }

    private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        // 1. Deny browser-originated requests / CSRF / CORS attempts immediately.
        if (
            req.headers.origin !== undefined ||
            req.headers["sec-fetch-site"] !== undefined ||
            req.headers["sec-fetch-mode"] !== undefined ||
            req.headers["sec-fetch-dest"] !== undefined
        ) {
            sendJson(res, 403, { error: "forbidden_origin" });
            return;
        }

        // 2. Enforce exact loopback Host header to defeat DNS rebinding.
        const host = req.headers.host;
        if (host !== `127.0.0.1:${this.boundPort}`) {
            sendJson(res, 403, { error: "forbidden_host" });
            return;
        }

        // 3. Enforce exact method and path (no query parameters).
        if (req.url !== "/hit-test") {
            sendJson(res, 404, { error: "not_found" });
            return;
        }
        if (req.method !== "POST") {
            sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
            return;
        }

        // 4. Authenticate caller with constant-time Bearer token comparison.
        const auth = req.headers.authorization;
        if (
            typeof auth !== "string" ||
            !auth.startsWith("Bearer ") ||
            !constantTimeEquals(auth.slice("Bearer ".length), this.options.token)
        ) {
            sendJson(res, 401, { error: "unauthorized" });
            return;
        }

        // 5. Require JSON content-type and bounded request body.
        const contentType = req.headers["content-type"] ?? "";
        if (!contentType.toLowerCase().startsWith("application/json")) {
            sendJson(res, 415, { error: "unsupported_media_type" });
            return;
        }
        const rawBody = await readBoundedBody(req, MAX_REQUEST_BODY_BYTES);
        if (rawBody === "too_large") {
            sendJson(res, 413, { error: "payload_too_large" });
            return;
        }

        let parsed: Record<string, unknown>;
        try {
            const value = JSON.parse(rawBody);
            if (!value || typeof value !== "object" || Array.isArray(value)) {
                sendJson(res, 400, { error: "invalid_body" });
                return;
            }
            parsed = value as Record<string, unknown>;
        } catch {
            sendJson(res, 400, { error: "invalid_json" });
            return;
        }

        const surfaceId = typeof parsed.surfaceId === "string" ? parsed.surfaceId.trim() : "";
        const x = parsed.x;
        const y = parsed.y;
        const screenX = parsed.screenX ?? x;
        const screenY = parsed.screenY ?? y;
        const localX = parsed.localX;
        const localY = parsed.localY;
        if (
            !surfaceId ||
            ![x, y, screenX, screenY, localX, localY].every(
                (v) => typeof v === "number" && Number.isFinite(v),
            )
        ) {
            sendJson(res, 400, { error: "invalid_coordinates" });
            return;
        }

        // 6. Verify requested surface matches current active surface.
        const activeBefore = this.options.getActiveSurface();
        if (!activeBefore || activeBefore.surfaceId !== surfaceId) {
            sendJson(res, 409, { error: "stale_surface" });
            return;
        }

        const result = await this.options.dispatchHitTest(
            {
                surfaceId,
                x: x as number,
                y: y as number,
                screenX: screenX as number,
                screenY: screenY as number,
                localX: localX as number,
                localY: localY as number,
            },
            activeBefore,
        );

        // Explicit viewport/permission rejections often arrive immediately before a coalesced
        // surface_update(active: false) frame in the same pipe read; preserve the specific 409 error.
        if (
            !result.ok &&
            (result.reason === "ambiguous_viewport" || result.reason === "unauthorized")
        ) {
            sendJson(res, 409, { error: result.reason });
            return;
        }

        // 7. Re-verify surface identity after round-trip so navigation/tab switch never leaks stale data.
        const activeAfter = this.options.getActiveSurface();
        if (
            !activeAfter ||
            activeAfter.surfaceId !== activeBefore.surfaceId ||
            activeAfter.generation !== activeBefore.generation ||
            activeAfter.documentGeneration !== activeBefore.documentGeneration
        ) {
            sendJson(res, 409, { error: "stale_surface" });
            return;
        }

        if (!result.ok) {
            if (result.reason === "miss") {
                sendNoContent(res);
            } else if (result.reason === "timeout") {
                sendJson(res, 504, { error: "timeout" });
            } else if (result.reason === "stale") {
                sendJson(res, 409, { error: result.reason });
            } else {
                sendNoContent(res);
            }
            return;
        }

        const sanitized = sanitizeCompanionHit(result.hit, this.options.sessionId, activeBefore);
        if (!sanitized) {
            sendJson(res, 409, { error: "invalid_hit" });
            return;
        }

        sendJson(res, 200, sanitized);
    }
}
