import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import {
    PROTOCOL_VERSION,
    SURFACE_ID_PREFIX,
    type CompanionToExtensionMessage,
    type ExtensionToCompanionMessage,
    type SurfaceStateDescriptor,
} from "../shared/protocol";
import { isUsableRect, sanitizeDocumentUrl } from "../shared/sanitize";
import { MAX_NORMAL_TOP_CHROME_PT } from "../shared/viewport";
import { attachNativeReader, writeNativeMessage } from "./framing";
import {
    LoopbackHitTestServer,
    type ActiveSurfaceContext,
    type HitTestDispatchResult,
    type HitTestQuery,
} from "./server";
import { defaultSurfacesDirectory, SurfaceManifestWriter } from "./surface-manifest";
import { resolveChromeWindowId, type WindowIdResolver } from "./window-id";

const HIT_TEST_TIMEOUT_MS = 120;

const BROWSER_PROCESS_RE =
    /(?:Google Chrome(?: for Testing| Canary| Beta| Dev)?|Chromium|Brave Browser|Arc|Vivaldi|Microsoft Edge)$/;

export function resolveChromeBrowserPid(startPid = process.ppid): number {
    const override = process.env.ANNOTATOR_CHROME_PID;
    if (override) {
        const parsed = Number.parseInt(override, 10);
        if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }

    const psBin = existsSync("/bin/ps") ? "/bin/ps" : "/usr/bin/ps";
    let current = startPid;
    let candidate = startPid;
    for (let depth = 0; depth < 6 && current > 1; depth += 1) {
        try {
            const output = execFileSync(psBin, ["-o", "ppid=,comm=", "-p", String(current)], {
                encoding: "utf8",
                timeout: 300,
            }).trim();
            const match = output.match(/^(\d+)\s+(.+)$/);
            if (!match) break;
            const parentPid = Number.parseInt(match[1], 10);
            const comm = match[2].trim();
            if (BROWSER_PROCESS_RE.test(comm) && !comm.includes("Helper")) {
                return current;
            }
            if (comm.includes("Chrome") || comm.includes("Chromium")) {
                candidate = current;
            }
            if (!Number.isInteger(parentPid) || parentPid <= 1 || parentPid === current) break;
            current = parentPid;
        } catch {
            break;
        }
    }
    return candidate > 0 ? candidate : startPid;
}

export type CompanionHostOptions = {
    stdin?: Readable;
    stdout?: Writable;
    surfacesDir?: string;
    chromePid?: number;
    hitTestTimeoutMs?: number;
    windowIdResolver?: WindowIdResolver;
};

type PendingHit = {
    resolve: (result: HitTestDispatchResult) => void;
    timer: ReturnType<typeof setTimeout>;
};

export class NativeCompanionHost {
    readonly sessionId: string;
    readonly chromePid: number;
    private readonly token: string;
    private readonly stdin: Readable;
    private readonly stdout: Writable;
    private readonly hitTestTimeoutMs: number;
    private readonly windowIdResolver: WindowIdResolver;
    private readonly manifestWriter: SurfaceManifestWriter;
    private readonly server: LoopbackHitTestServer;
    private readonly pendingHits = new Map<string, PendingHit>();
    private readonly windowIdCache = new Map<string, number | undefined>();

    private activeSurface: (ActiveSurfaceContext & { descriptor: SurfaceStateDescriptor; cgWindowId?: number }) | null =
        null;
    private updateSequence = 0;
    private detachReader: (() => void) | null = null;
    private stopped = false;

    constructor(options: CompanionHostOptions = {}) {
        this.sessionId = randomUUID();
        this.token = randomBytes(32).toString("base64url");
        this.chromePid = options.chromePid ?? resolveChromeBrowserPid();
        this.stdin = options.stdin ?? process.stdin;
        this.stdout = options.stdout ?? process.stdout;
        this.hitTestTimeoutMs = options.hitTestTimeoutMs ?? HIT_TEST_TIMEOUT_MS;
        this.windowIdResolver = options.windowIdResolver ?? resolveChromeWindowId;
        this.manifestWriter = new SurfaceManifestWriter({
            directory: options.surfacesDir ?? defaultSurfacesDirectory(),
            chromePid: this.chromePid,
            sessionId: this.sessionId,
        });
        this.server = new LoopbackHitTestServer({
            token: this.token,
            sessionId: this.sessionId,
            getActiveSurface: () =>
                this.activeSurface
                    ? {
                          surfaceId: this.activeSurface.surfaceId,
                          generation: this.activeSurface.generation,
                          documentGeneration: this.activeSurface.documentGeneration,
                          origin: this.activeSurface.origin,
                          pathname: this.activeSurface.pathname,
                          documentUrl: this.activeSurface.documentUrl,
                      }
                    : null,
            dispatchHitTest: (query, surface) => this.dispatchHitTest(query, surface),
        });
    }

    get manifestPath(): string {
        return this.manifestWriter.filePath;
    }

    get hitTestUrl(): string {
        return this.server.hitTestUrl;
    }

    async start(): Promise<void> {
        await this.server.start();
        this.detachReader = attachNativeReader(this.stdin, {
            onMessage: (raw) => {
                void this.handleMessage(raw);
            },
            onError: () => {
                void this.stop();
            },
            onEnd: () => {
                void this.stop();
            },
        });
        this.send({
            type: "ready",
            version: PROTOCOL_VERSION,
            sessionId: this.sessionId,
            chromePid: this.chromePid,
        });
    }

    async stop(): Promise<void> {
        if (this.stopped) return;
        this.stopped = true;
        this.detachReader?.();
        this.detachReader = null;
        this.cancelAllPending("stale");
        this.activeSurface = null;
        this.manifestWriter.clear();
        await this.server.stop();
    }

    private send(message: CompanionToExtensionMessage): void {
        if (this.stopped) return;
        try {
            writeNativeMessage(this.stdout, message);
        } catch {
            void this.stop();
        }
    }

    private cancelAllPending(reason: "stale" | "timeout"): void {
        for (const [id, pending] of this.pendingHits.entries()) {
            clearTimeout(pending.timer);
            this.pendingHits.delete(id);
            pending.resolve({ ok: false, reason });
        }
    }

    private dispatchHitTest(
        query: HitTestQuery,
        surface: ActiveSurfaceContext,
    ): Promise<HitTestDispatchResult> {
        if (this.stopped) {
            return Promise.resolve({ ok: false, reason: "stale" });
        }
        const requestId = randomUUID();
        return new Promise<HitTestDispatchResult>((resolve) => {
            const timer = setTimeout(() => {
                this.pendingHits.delete(requestId);
                resolve({ ok: false, reason: "timeout" });
            }, this.hitTestTimeoutMs);

            this.pendingHits.set(requestId, { resolve, timer });
            this.send({
                type: "hit_test_request",
                requestId,
                surfaceId: surface.surfaceId,
                generation: surface.generation,
                localX: query.localX,
                localY: query.localY,
                screenX: query.screenX,
                screenY: query.screenY,
            });
        });
    }

    private async handleMessage(raw: unknown): Promise<void> {
        if (this.stopped || !raw || typeof raw !== "object") return;
        const msg = raw as ExtensionToCompanionMessage;

        switch (msg.type) {
            case "hello":
                this.send({
                    type: "ready",
                    version: PROTOCOL_VERSION,
                    sessionId: this.sessionId,
                    chromePid: this.chromePid,
                });
                break;

            case "surface_update":
                if (!msg.active) {
                    this.updateSequence += 1;
                    this.activeSurface = null;
                    this.cancelAllPending("stale");
                    this.manifestWriter.clear();
                    this.send({ type: "surface_ack", active: false, generation: 0 });
                    return;
                }
                await this.applySurfaceUpdate(msg.surface);
                break;

            case "hit_test_response": {
                const pending = this.pendingHits.get(msg.requestId);
                if (!pending) return;
                clearTimeout(pending.timer);
                this.pendingHits.delete(msg.requestId);
                if (msg.ok) {
                    pending.resolve({ ok: true, hit: msg.hit });
                } else {
                    pending.resolve({ ok: false, reason: msg.reason });
                }
                break;
            }

            case "pong":
                break;
        }
    }

    private async applySurfaceUpdate(descriptor: SurfaceStateDescriptor): Promise<void> {
        const seq = ++this.updateSequence;
        const cleanUrl = sanitizeDocumentUrl(descriptor?.documentUrl);
        const dimTol = Math.max(4, Math.ceil(descriptor?.zoom || 1) + 2);
        const horizontalGap =
            descriptor && isUsableRect(descriptor.windowBounds) && isUsableRect(descriptor.frame)
                ? Math.abs(descriptor.windowBounds.width - descriptor.frame.width)
                : Infinity;
        const verticalGap =
            descriptor && isUsableRect(descriptor.windowBounds) && isUsableRect(descriptor.frame)
                ? descriptor.windowBounds.height - descriptor.frame.height
                : Infinity;

        if (
            !descriptor ||
            !cleanUrl ||
            cleanUrl.origin !== descriptor.origin ||
            cleanUrl.pathname !== descriptor.pathname ||
            typeof descriptor.surfaceId !== "string" ||
            !descriptor.surfaceId.startsWith(SURFACE_ID_PREFIX) ||
            !Number.isInteger(descriptor.generation) ||
            descriptor.generation < 0 ||
            !Number.isInteger(descriptor.documentGeneration) ||
            descriptor.documentGeneration < 0 ||
            !isUsableRect(descriptor.frame) ||
            !isUsableRect(descriptor.windowBounds) ||
            horizontalGap > dimTol ||
            verticalGap < -dimTol ||
            verticalGap > MAX_NORMAL_TOP_CHROME_PT
        ) {
            this.activeSurface = null;
            this.cancelAllPending("stale");
            this.manifestWriter.clear();
            return;
        }

        const cacheKey = [
            descriptor.chromeWindowId,
            Math.round(descriptor.windowBounds.x),
            Math.round(descriptor.windowBounds.y),
            Math.round(descriptor.windowBounds.width),
            Math.round(descriptor.windowBounds.height),
        ].join(":");

        let cgWindowId: number | undefined;
        if (this.windowIdCache.has(cacheKey)) {
            cgWindowId = this.windowIdCache.get(cacheKey);
        } else {
            cgWindowId = await this.windowIdResolver(this.chromePid, descriptor.windowBounds);
            if (this.windowIdCache.size > 32) this.windowIdCache.clear();
            this.windowIdCache.set(cacheKey, cgWindowId);
        }

        if (this.stopped || seq !== this.updateSequence) return;

        this.cancelAllPending("stale");
        this.activeSurface = {
            surfaceId: descriptor.surfaceId,
            generation: descriptor.generation,
            documentGeneration: descriptor.documentGeneration,
            origin: cleanUrl.origin,
            pathname: cleanUrl.pathname,
            documentUrl: cleanUrl.documentUrl,
            descriptor,
            cgWindowId,
        };

        this.manifestWriter.write({
            id: descriptor.surfaceId,
            label: descriptor.label?.trim() || "Chrome",
            ...(cgWindowId !== undefined ? { windowId: cgWindowId } : {}),
            frame: descriptor.frame,
            hitTestUrl: this.server.hitTestUrl,
            token: this.token,
            sessionId: this.sessionId,
            generation: descriptor.generation,
            surfaceKind: "browser",
            zIndex: 0,
        });

        this.send({
            type: "surface_ack",
            active: true,
            generation: descriptor.generation,
            ...(cgWindowId !== undefined ? { windowId: cgWindowId } : {}),
        });
    }
}

export async function runCompanionFromStdio(): Promise<void> {
    const host = new NativeCompanionHost();

    const shutdown = () => {
        void host.stop().finally(() => {
            process.exit(0);
        });
    };

    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    process.once("SIGHUP", shutdown);
    process.once("uncaughtException", () => {
        void host.stop().finally(() => process.exit(1));
    });

    await host.start();
}

const isDirectEntry =
    typeof process.argv[1] === "string" &&
    (process.argv[1].endsWith("/host.mjs") || process.argv[1].endsWith("/host.ts"));

if (isDirectEntry) {
    void runCompanionFromStdio();
}
