import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import {
    PROTOCOL_VERSION,
    SURFACE_ID_PREFIX,
    type CaptureWindowHint,
    type CompanionToExtensionMessage,
    type ExtensionToCompanionMessage,
    type SurfaceStateDescriptor,
} from "../shared/protocol";
import { isUsableRect, sanitizeDocumentUrl, type Rect } from "../shared/sanitize";
import { MAX_NORMAL_TOP_CHROME_PT } from "../shared/viewport";
import { attachNativeReader, writeNativeMessage } from "./framing";
import {
    LoopbackHitTestServer,
    type ActiveSurfaceContext,
    type CaptureActivateRequest,
    type CaptureActivateResult,
    type HitTestDispatchResult,
    type HitTestQuery,
} from "./server";
import {
    defaultSurfacesDirectory,
    SurfaceManifestWriter,
    type SurfaceControlEntry,
} from "./surface-manifest";
import { resolveChromeWindowId, type WindowIdResolver } from "./window-id";

const HIT_TEST_TIMEOUT_MS = 120;
const ACTIVATE_TIMEOUT_MS = 350;
const CAPTURE_LEASE_MS = 30_000;
const CALLER_POLL_MS = 5_000;
const WINDOW_BOUNDS_TOLERANCE_PT = 6;

const BROWSER_PROCESS_RE =
    /(?:Google Chrome(?: for Testing| Canary| Beta| Dev)?|Chromium|Brave Browser|Arc|Vivaldi|Microsoft Edge)$/;

function processExists(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        return code !== "ESRCH";
    }
}

function rectsMatch(a: Rect, b: Rect, tolerance = WINDOW_BOUNDS_TOLERANCE_PT): boolean {
    return (
        Math.abs(a.x - b.x) <= tolerance &&
        Math.abs(a.y - b.y) <= tolerance &&
        Math.abs(a.width - b.width) <= tolerance &&
        Math.abs(a.height - b.height) <= tolerance
    );
}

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
    activateTimeoutMs?: number;
    captureLeaseMs?: number;
    windowIdResolver?: WindowIdResolver;
};

type PendingHit = {
    resolve: (result: HitTestDispatchResult) => void;
    timer: ReturnType<typeof setTimeout>;
};

type ActivationExtensionReply =
    | { ok: true; surface: SurfaceStateDescriptor; matchedWindowId?: number }
    | { ok: false; reason: string };

type PendingActivation = {
    captureId: string;
    resolve: (reply: ActivationExtensionReply) => void;
    timer: ReturnType<typeof setTimeout>;
};

export class NativeCompanionHost {
    readonly sessionId: string;
    readonly chromePid: number;
    private readonly token: string;
    private readonly stdin: Readable;
    private readonly stdout: Writable;
    private readonly hitTestTimeoutMs: number;
    private readonly activateTimeoutMs: number;
    private readonly captureLeaseMs: number;
    private readonly windowIdResolver: WindowIdResolver;
    private readonly manifestWriter: SurfaceManifestWriter;
    private readonly server: LoopbackHitTestServer;
    private readonly pendingHits = new Map<string, PendingHit>();
    private readonly pendingActivations = new Map<string, PendingActivation>();
    private readonly windowIdCache = new Map<string, number | undefined>();

    private activeCaptureId: string | null = null;
    private activeCallerPid: number | null = null;
    private activeSurface: (ActiveSurfaceContext & { descriptor: SurfaceStateDescriptor; cgWindowId?: number }) | null =
        null;
    private captureLeaseTimer: ReturnType<typeof setTimeout> | null = null;
    private callerPollTimer: ReturnType<typeof setInterval> | null = null;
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
        this.activateTimeoutMs = options.activateTimeoutMs ?? ACTIVATE_TIMEOUT_MS;
        this.captureLeaseMs = options.captureLeaseMs ?? CAPTURE_LEASE_MS;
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
                this.activeCaptureId && this.activeSurface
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
            onCaptureActivate: (req) => this.handleCaptureActivate(req),
            onCaptureDeactivate: (captureId) => this.handleCaptureDeactivate(captureId),
        });
    }

    get manifestPath(): string {
        return this.manifestWriter.filePath;
    }

    get hitTestUrl(): string {
        return this.server.hitTestUrl;
    }

    get activateUrl(): string {
        return this.server.activateUrl;
    }

    get deactivateUrl(): string {
        return this.server.deactivateUrl;
    }

    private get controlEntry(): SurfaceControlEntry {
        return {
            sessionId: this.sessionId,
            activateUrl: this.server.activateUrl,
            deactivateUrl: this.server.deactivateUrl,
            token: this.token,
            surfaceKind: "browser",
        };
    }

    private writeIdleManifest(): void {
        if (this.stopped) return;
        this.manifestWriter.writeIdle(this.controlEntry);
    }

    private clearLeaseTimers(): void {
        if (this.captureLeaseTimer !== null) {
            clearTimeout(this.captureLeaseTimer);
            this.captureLeaseTimer = null;
        }
        if (this.callerPollTimer !== null) {
            clearInterval(this.callerPollTimer);
            this.callerPollTimer = null;
        }
    }

    private resetCaptureLease(): void {
        this.clearLeaseTimers();
        if (this.stopped || !this.activeCaptureId) return;
        const captureId = this.activeCaptureId;
        this.captureLeaseTimer = setTimeout(() => {
            if (this.activeCaptureId === captureId) {
                this.deactivateCapture(captureId, "lease_expired", true);
            }
        }, this.captureLeaseMs);
        this.captureLeaseTimer.unref?.();

        if (this.activeCallerPid !== null) {
            const pid = this.activeCallerPid;
            this.callerPollTimer = setInterval(() => {
                if (this.activeCaptureId !== captureId) {
                    this.clearLeaseTimers();
                    return;
                }
                if (!processExists(pid)) {
                    this.deactivateCapture(captureId, "caller_exited", true);
                }
            }, CALLER_POLL_MS);
            this.callerPollTimer.unref?.();
        }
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
        this.writeIdleManifest();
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
        this.clearLeaseTimers();
        this.detachReader?.();
        this.detachReader = null;
        this.cancelAllPendingActivations("stopped");
        this.cancelAllPending("stale");
        this.activeCaptureId = null;
        this.activeCallerPid = null;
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

    private cancelAllPendingActivations(reason: string): void {
        for (const [id, pending] of this.pendingActivations.entries()) {
            clearTimeout(pending.timer);
            this.pendingActivations.delete(id);
            pending.resolve({ ok: false, reason });
        }
    }

    private deactivateCapture(captureId: string, reason: string, notifyExtension: boolean): void {
        this.clearLeaseTimers();
        this.updateSequence += 1;
        const previousId = this.activeCaptureId;
        this.activeCaptureId = null;
        this.activeCallerPid = null;
        this.activeSurface = null;
        this.cancelAllPending("stale");
        if (!this.stopped) {
            this.writeIdleManifest();
            if (notifyExtension) {
                this.send({
                    type: "capture_deactivate",
                    captureId: captureId || previousId || "",
                    reason,
                });
            }
        }
    }

    private async handleCaptureDeactivate(captureId: string | undefined): Promise<void> {
        if (captureId !== undefined) {
            for (const [reqId, pending] of this.pendingActivations.entries()) {
                if (pending.captureId === captureId) {
                    clearTimeout(pending.timer);
                    this.pendingActivations.delete(reqId);
                    pending.resolve({ ok: false, reason: "deactivated" });
                }
            }
            if (this.activeCaptureId !== null && this.activeCaptureId !== captureId) {
                return;
            }
        } else {
            this.cancelAllPendingActivations("deactivated");
        }
        this.deactivateCapture(captureId ?? this.activeCaptureId ?? "", "deactivated", true);
    }

    private async handleCaptureActivate(req: CaptureActivateRequest): Promise<CaptureActivateResult> {
        if (this.stopped) {
            return {
                active: false,
                sessionId: this.sessionId,
                captureId: req.captureId,
                reason: "stopped",
            };
        }

        // Supersede any earlier capture or in-flight activation cleanly.
        this.cancelAllPendingActivations("superseded");
        this.clearLeaseTimers();
        this.activeCaptureId = null;
        this.activeCallerPid = null;
        this.activeSurface = null;
        this.cancelAllPending("stale");
        this.writeIdleManifest();

        // Only evaluate the first front-to-back native hint; never fall through to lower/background hints.
        const frontHint = req.windows.length > 0 ? req.windows[0] : undefined;
        if (frontHint?.focused === false) {
            return {
                active: false,
                sessionId: this.sessionId,
                captureId: req.captureId,
                reason: "window-not-focused",
            };
        }
        const singleFrontHints = frontHint ? [frontHint] : [];

        const seq = ++this.updateSequence;
        const requestId = randomUUID();

        const reply = await new Promise<ActivationExtensionReply>((resolve) => {
            const timer = setTimeout(() => {
                this.pendingActivations.delete(requestId);
                resolve({ ok: false, reason: "timeout" });
            }, this.activateTimeoutMs);

            this.pendingActivations.set(requestId, {
                captureId: req.captureId,
                resolve,
                timer,
            });
            this.send({
                type: "capture_activate",
                requestId,
                captureId: req.captureId,
                ...(singleFrontHints.length > 0 ? { targetWindows: singleFrontHints } : {}),
            });
        });

        if (this.stopped || seq !== this.updateSequence) {
            if (reply.ok) {
                this.send({
                    type: "capture_deactivate",
                    captureId: req.captureId,
                    reason: "superseded",
                });
            }
            return {
                active: false,
                sessionId: this.sessionId,
                captureId: req.captureId,
                reason: "superseded",
            };
        }

        if (!reply.ok) {
            if (reply.reason === "timeout") {
                this.send({
                    type: "capture_deactivate",
                    captureId: req.captureId,
                    reason: "timeout",
                });
            }
            this.writeIdleManifest();
            return {
                active: false,
                sessionId: this.sessionId,
                captureId: req.captureId,
                reason: reply.reason,
            };
        }

        const applied = await this.applyActivatedSurface(
            seq,
            req.captureId,
            req.callerPid,
            singleFrontHints,
            reply.surface,
            reply.matchedWindowId,
        );
        if (!applied) {
            this.send({
                type: "capture_deactivate",
                captureId: req.captureId,
                reason: "invalid_surface",
            });
            this.writeIdleManifest();
            return {
                active: false,
                sessionId: this.sessionId,
                captureId: req.captureId,
                reason: "invalid_surface",
            };
        }

        return {
            active: true,
            sessionId: this.sessionId,
            captureId: req.captureId,
            surfaceId: applied.surfaceId,
            generation: applied.generation,
            ...(applied.cgWindowId !== undefined ? { windowId: applied.cgWindowId } : {}),
        };
    }

    private dispatchHitTest(
        query: HitTestQuery,
        surface: ActiveSurfaceContext,
    ): Promise<HitTestDispatchResult> {
        if (this.stopped || !this.activeCaptureId) {
            return Promise.resolve({ ok: false, reason: "stale" });
        }
        this.resetCaptureLease();
        const captureId = this.activeCaptureId;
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
                captureId,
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
                this.writeIdleManifest();
                this.send({
                    type: "ready",
                    version: PROTOCOL_VERSION,
                    sessionId: this.sessionId,
                    chromePid: this.chromePid,
                });
                break;

            case "capture_activated": {
                const pending = this.pendingActivations.get(msg.requestId);
                if (!pending) return;
                clearTimeout(pending.timer);
                this.pendingActivations.delete(msg.requestId);
                if (msg.active) {
                    pending.resolve({
                        ok: true,
                        surface: msg.surface,
                        matchedWindowId: msg.matchedWindowId,
                    });
                } else {
                    pending.resolve({ ok: false, reason: msg.reason || "declined" });
                }
                break;
            }

            case "surface_update":
                if (!msg.active) {
                    if (
                        msg.captureId !== undefined &&
                        this.activeCaptureId !== null &&
                        msg.captureId !== this.activeCaptureId
                    ) {
                        return;
                    }
                    this.deactivateCapture(this.activeCaptureId ?? "", msg.reason || "invalidated", false);
                }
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

    private resolveFrontHintWindowId(
        hints: CaptureWindowHint[],
        windowBounds: Rect,
        matchedWindowId?: number,
    ): { ok: true; windowId?: number } | { ok: false } {
        if (hints.length === 0) {
            return { ok: true };
        }
        const frontHint = hints[0];
        if (frontHint.focused === false || !rectsMatch(frontHint.frame, windowBounds)) {
            return { ok: false };
        }
        if (
            matchedWindowId !== undefined &&
            frontHint.windowId !== undefined &&
            matchedWindowId !== frontHint.windowId
        ) {
            return { ok: false };
        }
        return { ok: true, windowId: frontHint.windowId };
    }

    private async applyActivatedSurface(
        seq: number,
        captureId: string,
        callerPid: number | undefined,
        hints: CaptureWindowHint[],
        descriptor: SurfaceStateDescriptor,
        matchedWindowId?: number,
    ): Promise<{ surfaceId: string; generation: number; cgWindowId?: number } | null> {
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
            return null;
        }

        const frontMatch = this.resolveFrontHintWindowId(
            hints,
            descriptor.windowBounds,
            matchedWindowId,
        );
        if (!frontMatch.ok) {
            return null;
        }
        let cgWindowId = frontMatch.windowId;
        if (cgWindowId === undefined && hints.length === 0) {
            const cacheKey = [
                descriptor.chromeWindowId,
                Math.round(descriptor.windowBounds.x),
                Math.round(descriptor.windowBounds.y),
                Math.round(descriptor.windowBounds.width),
                Math.round(descriptor.windowBounds.height),
            ].join(":");
            if (this.windowIdCache.has(cacheKey)) {
                cgWindowId = this.windowIdCache.get(cacheKey);
            } else {
                cgWindowId = await this.windowIdResolver(this.chromePid, descriptor.windowBounds);
                if (this.windowIdCache.size > 32) this.windowIdCache.clear();
                this.windowIdCache.set(cacheKey, cgWindowId);
            }
        }

        if (this.stopped || seq !== this.updateSequence) return null;

        this.cancelAllPending("stale");
        this.activeCaptureId = captureId;
        this.activeCallerPid = callerPid ?? null;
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

        this.manifestWriter.write(
            {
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
            },
            this.controlEntry,
        );
        this.resetCaptureLease();

        return {
            surfaceId: descriptor.surfaceId,
            generation: descriptor.generation,
            cgWindowId,
        };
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
