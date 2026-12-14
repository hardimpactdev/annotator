import {
    NATIVE_HOST_NAME,
    PROTOCOL_VERSION,
    SURFACE_ID_PREFIX,
    type CaptureWindowHint,
    type CompanionToExtensionMessage,
    type ExtensionToCompanionMessage,
    type HitFailureReason,
    type ProbeInput,
    type ProbeResult,
    type SurfaceStateDescriptor,
} from "../shared/protocol";
import {
    isUsableRect,
    isValidOrigin,
    originPermissionPattern,
    sanitizeDocumentUrl,
    type Rect,
} from "../shared/sanitize";
import { validateViewportGeometry, viewportFramesMatch } from "../shared/viewport";
import { selectTargetWindow, type WindowCandidate } from "../shared/window-selection";
import { runDomHitTest } from "./probe-runner";

const STORAGE_KEYS = {
    enabled: "bridgeEnabled",
    legacyAllowedOrigins: "allowedOrigins",
} as const;

const FOCUS_RECONNECT_COOLDOWN_MS = 30_000;

type PopupRequest =
    | { type: "popup_get_state"; currentOrigin?: string | null }
    | { type: "popup_set_enabled"; enabled: boolean };

let bridgeEnabled = true;
let initialized = false;

let port: chrome.runtime.Port | null = null;
let companionConnected = false;
let companionSessionId: string | null = null;
let companionChromePid: number | null = null;
let lastNativeError: string | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let lastFocusReconnectAt = 0;

let captureActive = false;
let activeCaptureId: string | null = null;
let generation = 0;
let documentGeneration = 0;
let activationSequence = 0;
let currentSurface: SurfaceStateDescriptor | null = null;
let lastDeclineReason: string | null = null;

function extractWindowBounds(win: chrome.windows.Window): Rect | undefined {
    if (
        typeof win.left === "number" &&
        typeof win.top === "number" &&
        typeof win.width === "number" &&
        typeof win.height === "number"
    ) {
        const rect: Rect = { x: win.left, y: win.top, width: win.width, height: win.height };
        return isUsableRect(rect) ? rect : undefined;
    }
    return undefined;
}

function toWindowCandidate(win: chrome.windows.Window): WindowCandidate | null {
    if (typeof win.id !== "number") return null;
    return {
        id: win.id,
        focused: win.focused === true,
        incognito: win.incognito === true,
        type: win.type,
        state: win.state,
        bounds: extractWindowBounds(win),
    };
}

async function loadState(): Promise<void> {
    if (initialized) return;
    const stored = await chrome.storage.local.get<{
        bridgeEnabled?: unknown;
        allowedOrigins?: unknown;
    }>([STORAGE_KEYS.enabled, STORAGE_KEYS.legacyAllowedOrigins]);
    bridgeEnabled = typeof stored.bridgeEnabled === "boolean" ? stored.bridgeEnabled : true;
    // Upgrade migration from 0.1.0: drop obsolete per-site allowlist gate and remove stored origins.
    if (stored.allowedOrigins !== undefined) {
        try {
            await chrome.storage.local.remove(STORAGE_KEYS.legacyAllowedOrigins);
        } catch {
            // Best-effort cleanup of legacy storage key.
        }
    }
    initialized = true;
}

async function saveState(): Promise<void> {
    await chrome.storage.local.set({
        [STORAGE_KEYS.enabled]: bridgeEnabled,
    });
}

async function hasHostPermission(origin: string): Promise<boolean> {
    const pattern = originPermissionPattern(origin);
    if (!pattern) return false;
    try {
        return await chrome.permissions.contains({ origins: [pattern] });
    } catch {
        return false;
    }
}

function sendToCompanion(message: ExtensionToCompanionMessage): boolean {
    if (!port) return false;
    try {
        port.postMessage(message);
        return true;
    } catch {
        disconnectCompanion();
        return false;
    }
}

function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function scheduleReconnect(): void {
    clearReconnectTimer();
    if (!bridgeEnabled) return;
    if (reconnectAttempts >= 5) return;
    const delayMs = Math.min(10_000, 500 * 2 ** reconnectAttempts);
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        ensureCompanionConnected();
    }, delayMs);
}

function resetLocalCaptureState(bumpGeneration: boolean): void {
    activationSequence += 1;
    if (bumpGeneration && currentSurface !== null) {
        generation += 1;
    }
    captureActive = false;
    activeCaptureId = null;
    currentSurface = null;
}

function disconnectCompanion(): void {
    clearReconnectTimer();
    resetLocalCaptureState(true);
    const activePort = port;
    port = null;
    companionConnected = false;
    companionSessionId = null;
    companionChromePid = null;
    if (activePort) {
        try {
            activePort.disconnect();
        } catch {
            // Ignore already-closed ports.
        }
    }
}

function ensureCompanionConnected(): boolean {
    if (!bridgeEnabled) return false;
    if (port) return true;

    clearReconnectTimer();
    try {
        const nextPort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
        port = nextPort;
        lastNativeError = null;

        nextPort.onMessage.addListener((raw) => {
            void handleCompanionMessage(raw);
        });
        nextPort.onDisconnect.addListener(() => {
            const err = chrome.runtime.lastError?.message ?? null;
            if (port === nextPort) {
                port = null;
                companionConnected = false;
                companionSessionId = null;
                companionChromePid = null;
                lastNativeError = err;
                resetLocalCaptureState(true);
                scheduleReconnect();
            }
        });

        sendToCompanion({
            type: "hello",
            version: PROTOCOL_VERSION,
            extensionVersion: chrome.runtime.getManifest().version,
        });
        return true;
    } catch (error) {
        lastNativeError = error instanceof Error ? error.message : String(error);
        port = null;
        companionConnected = false;
        return false;
    }
}

/**
 * Invalidates an active capture surface mid-capture. Strictly a no-op while idle so no
 * background signaling or URL/tab state ever leaves Chrome when Annotator is inactive.
 */
function invalidateActiveSurface(reason: string, bumpDocument = false): void {
    if (!captureActive && currentSurface === null) return;
    const capId = activeCaptureId;
    const hadSurface = currentSurface !== null;
    activationSequence += 1;
    captureActive = false;
    activeCaptureId = null;
    currentSurface = null;
    lastDeclineReason = reason;
    if (hadSurface) {
        generation += 1;
        if (bumpDocument) documentGeneration += 1;
    }
    sendToCompanion({
        type: "surface_update",
        active: false,
        ...(capId ? { captureId: capId } : {}),
        reason,
    });
}

async function runIsolatedProbe(
    tabId: number,
    input: ProbeInput,
): Promise<{ status: "ok"; result: ProbeResult } | { status: "denied" } | { status: "error" }> {
    try {
        const results = await chrome.scripting.executeScript({
            target: { tabId },
            world: "ISOLATED",
            func: runDomHitTest,
            args: [input],
        });
        const first = results[0]?.result;
        if (!first || typeof first !== "object") return { status: "error" };
        return { status: "ok", result: first };
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/cannot access|permission|missing host|extensions gallery|restricted|tab was closed/i.test(msg)) {
            return { status: "denied" };
        }
        return { status: "error" };
    }
}

async function resolveTargetWindow(
    targetWindows?: CaptureWindowHint[],
): Promise<
    | { ok: true; win: chrome.windows.Window; matchedWindowId?: number }
    | { ok: false; reason: string }
> {
    let lastFocusedWin: chrome.windows.Window | null = null;
    let normalWins: chrome.windows.Window[] = [];
    try {
        const [last, allNormal] = await Promise.all([
            chrome.windows.getLastFocused(),
            chrome.windows.getAll({ windowTypes: ["normal"] }),
        ]);
        lastFocusedWin = last ?? null;
        normalWins = Array.isArray(allNormal) ? allNormal : [];
    } catch {
        return { ok: false, reason: "no-window" };
    }

    const decision = selectTargetWindow({
        targetWindows,
        lastFocused: lastFocusedWin ? toWindowCandidate(lastFocusedWin) : null,
        normalWindows: normalWins
            .map(toWindowCandidate)
            .filter((item): item is WindowCandidate => item !== null),
    });
    if (!decision.ok) {
        return decision;
    }

    const chosen =
        normalWins.find((w) => w.id === decision.windowId) ??
        (lastFocusedWin?.id === decision.windowId ? lastFocusedWin : undefined);
    if (!chosen || typeof chosen.id !== "number") {
        return { ok: false, reason: "no-window" };
    }
    return {
        ok: true,
        win: chosen,
        ...(decision.matchedCgWindowId !== undefined
            ? { matchedWindowId: decision.matchedCgWindowId }
            : {}),
    };
}

async function handleCaptureActivate(
    req: Extract<CompanionToExtensionMessage, { type: "capture_activate" }>,
): Promise<void> {
    await loadState();
    const seq = ++activationSequence;

    const replyInactive = (reason: string) => {
        if (seq === activationSequence) {
            if (currentSurface !== null) generation += 1;
            captureActive = false;
            activeCaptureId = null;
            currentSurface = null;
            lastDeclineReason = reason;
        }
        sendToCompanion({
            type: "capture_activated",
            requestId: req.requestId,
            captureId: req.captureId,
            active: false,
            reason,
        });
    };

    if (!bridgeEnabled) {
        replyInactive("paused");
        return;
    }

    const resolved = await resolveTargetWindow(req.targetWindows);
    if (seq !== activationSequence) return;
    if (!resolved.ok || typeof resolved.win.id !== "number") {
        replyInactive(resolved.ok ? "no-window" : resolved.reason);
        return;
    }
    const win = resolved.win;
    const winId = resolved.win.id;
    const matchedWindowId = resolved.matchedWindowId;

    let activeTabs: chrome.tabs.Tab[];
    try {
        activeTabs = await chrome.tabs.query({ active: true, windowId: winId });
    } catch {
        replyInactive("tab-query-failed");
        return;
    }
    if (seq !== activationSequence) return;

    const tab = activeTabs[0];
    if (!tab || typeof tab.id !== "number" || tab.incognito) {
        replyInactive("no-eligible-tab");
        return;
    }

    if (typeof tab.url !== "string" || !tab.url.trim()) {
        // Without the broad `tabs` permission, Chrome hides `tab.url` on restricted pages
        // and sites where the user withheld or revoked host access.
        replyInactive("permission_denied");
        return;
    }

    const cleanUrl = sanitizeDocumentUrl(tab.url);
    if (!cleanUrl) {
        replyInactive("unsupported-url");
        return;
    }

    const permitted = await hasHostPermission(cleanUrl.origin);
    if (seq !== activationSequence) return;
    if (!permitted) {
        replyInactive("permission_denied");
        return;
    }

    let zoom = 1;
    try {
        const z = await chrome.tabs.getZoom(tab.id);
        if (Number.isFinite(z) && z > 0) zoom = z;
    } catch {
        zoom = 1;
    }
    if (seq !== activationSequence) return;

    const outerWindowBounds = extractWindowBounds(win);
    const probeOutcome = await runIsolatedProbe(tab.id, {
        mode: "measure",
        expectedOrigin: cleanUrl.origin,
        zoom,
        ...(outerWindowBounds ? { windowBounds: outerWindowBounds } : {}),
    });
    if (seq !== activationSequence) return;
    if (probeOutcome.status === "denied") {
        replyInactive("permission_denied");
        return;
    }
    if (probeOutcome.status !== "ok") {
        replyInactive("measure-failed");
        return;
    }
    const measured = probeOutcome.result;
    if (!measured.ok || measured.kind !== "measure") {
        const decline = !measured.ok ? measured.reason : "measure-failed";
        replyInactive(decline);
        return;
    }

    const windowBounds = outerWindowBounds ?? measured.windowBounds;
    const validated = validateViewportGeometry({
        windowBounds,
        innerWidth: measured.innerWidth,
        innerHeight: measured.innerHeight,
        zoom,
        visualViewportScale: measured.visualViewportScale,
    });
    if (!validated.ok) {
        replyInactive(validated.reason);
        return;
    }

    if (!bridgeEnabled || seq !== activationSequence) {
        replyInactive("superseded");
        return;
    }

    generation += 1;
    documentGeneration += 1;
    lastDeclineReason = null;

    const surface: SurfaceStateDescriptor = {
        surfaceId: `${SURFACE_ID_PREFIX}win-${winId}-tab-${tab.id}`,
        generation,
        documentGeneration,
        chromeWindowId: winId,
        tabId: tab.id,
        origin: measured.origin,
        pathname: measured.pathname,
        documentUrl: measured.documentUrl,
        label: "Chrome",
        windowBounds,
        frame: validated.frame,
        zoom,
    };

    captureActive = true;
    activeCaptureId = req.captureId;
    currentSurface = surface;

    sendToCompanion({
        type: "capture_activated",
        requestId: req.requestId,
        captureId: req.captureId,
        active: true,
        surface,
        ...(matchedWindowId !== undefined ? { matchedWindowId } : {}),
    });
}

function handleCaptureDeactivate(
    req: Extract<CompanionToExtensionMessage, { type: "capture_deactivate" }>,
): void {
    if (req.captureId && activeCaptureId && req.captureId !== activeCaptureId) {
        return;
    }
    resetLocalCaptureState(true);
}

async function handleHitTestRequest(
    req: Extract<CompanionToExtensionMessage, { type: "hit_test_request" }>,
): Promise<void> {
    const replyError = (reason: HitFailureReason) => {
        sendToCompanion({
            type: "hit_test_response",
            requestId: req.requestId,
            ok: false,
            reason,
        });
    };

    await loadState();
    const expected = currentSurface;
    if (
        !bridgeEnabled ||
        !captureActive ||
        !expected ||
        activeCaptureId !== req.captureId ||
        req.surfaceId !== expected.surfaceId ||
        req.generation !== expected.generation
    ) {
        replyError("stale");
        return;
    }

    let tab: chrome.tabs.Tab;
    let win: chrome.windows.Window;
    try {
        [tab, win] = await Promise.all([
            chrome.tabs.get(expected.tabId),
            chrome.windows.get(expected.chromeWindowId),
        ]);
    } catch {
        invalidateActiveSurface("tab-missing", true);
        replyError("stale");
        return;
    }

    if (!tab.active || tab.windowId !== expected.chromeWindowId || tab.incognito || win.incognito) {
        invalidateActiveSurface("tab-inactive", true);
        replyError("stale");
        return;
    }
    if (win.state === "minimized") {
        invalidateActiveSurface("window-minimized");
        replyError("stale");
        return;
    }

    if (typeof tab.url !== "string" || !tab.url.trim()) {
        invalidateActiveSurface("origin-revoked", true);
        replyError("unauthorized");
        return;
    }

    const liveUrl = sanitizeDocumentUrl(tab.url);
    if (!liveUrl || liveUrl.origin !== expected.origin || liveUrl.pathname !== expected.pathname) {
        invalidateActiveSurface("url-changed", true);
        replyError("stale");
        return;
    }

    if (!(await hasHostPermission(expected.origin))) {
        invalidateActiveSurface("origin-revoked", true);
        replyError("unauthorized");
        return;
    }

    let liveZoom = expected.zoom;
    try {
        const z = await chrome.tabs.getZoom(expected.tabId);
        if (Number.isFinite(z) && z > 0) liveZoom = z;
    } catch {
        liveZoom = expected.zoom;
    }
    if (Math.abs(liveZoom - expected.zoom) > 0.001) {
        invalidateActiveSurface("zoom-changed");
        replyError("stale");
        return;
    }

    const liveWindowBounds = extractWindowBounds(win);
    if (liveWindowBounds && !viewportFramesMatch(liveWindowBounds, expected.windowBounds)) {
        invalidateActiveSurface("window-bounds-changed");
        replyError("stale");
        return;
    }

    const probeOutcome = await runIsolatedProbe(expected.tabId, {
        mode: "hit",
        expectedOrigin: expected.origin,
        expectedPathname: expected.pathname,
        zoom: liveZoom,
        localX: req.localX,
        localY: req.localY,
        windowBounds: liveWindowBounds ?? expected.windowBounds,
        expectedFrame: expected.frame,
        documentGeneration: expected.documentGeneration,
    });

    if (
        !captureActive ||
        activeCaptureId !== req.captureId ||
        !currentSurface ||
        currentSurface.surfaceId !== expected.surfaceId ||
        currentSurface.generation !== expected.generation
    ) {
        replyError("stale");
        return;
    }

    if (probeOutcome.status === "denied") {
        invalidateActiveSurface("origin-revoked", true);
        replyError("unauthorized");
        return;
    }
    if (probeOutcome.status !== "ok") {
        replyError("error");
        return;
    }

    const result = probeOutcome.result;
    if (!result.ok) {
        replyError(result.reason);
        if (result.reason === "ambiguous_viewport") {
            invalidateActiveSurface("ambiguous_viewport");
        } else if (result.reason === "stale") {
            invalidateActiveSurface("probe-stale", true);
        } else if (result.reason === "unauthorized") {
            invalidateActiveSurface("origin-revoked", true);
        }
        return;
    }
    if (result.kind !== "hit") {
        replyError("error");
        return;
    }

    sendToCompanion({
        type: "hit_test_response",
        requestId: req.requestId,
        ok: true,
        hit: {
            ...result.hit,
            ...(companionSessionId ? { sessionId: companionSessionId } : {}),
            generation: expected.generation,
            documentGeneration: expected.documentGeneration,
            surfaceKind: "browser",
        },
    });
}

async function handleCompanionMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as CompanionToExtensionMessage;
    switch (msg.type) {
        case "ready":
            companionConnected = true;
            companionSessionId = typeof msg.sessionId === "string" ? msg.sessionId : null;
            companionChromePid = typeof msg.chromePid === "number" ? msg.chromePid : null;
            lastNativeError = null;
            reconnectAttempts = 0;
            // Stay completely idle on connect: zero tab queries, zero executeScript, zero URLs sent.
            break;
        case "ping":
            sendToCompanion({ type: "pong", ts: typeof msg.ts === "number" ? msg.ts : Date.now() });
            break;
        case "capture_activate":
            await handleCaptureActivate(msg);
            break;
        case "capture_deactivate":
            handleCaptureDeactivate(msg);
            break;
        case "hit_test_request":
            await handleHitTestRequest(msg);
            break;
    }
}

async function handlePopupMessage(request: PopupRequest): Promise<unknown> {
    await loadState();

    switch (request.type) {
        case "popup_get_state": {
            if (bridgeEnabled && !port) {
                reconnectAttempts = 0;
                ensureCompanionConnected();
            }
            const currentOrigin =
                request.currentOrigin && isValidOrigin(request.currentOrigin)
                    ? request.currentOrigin
                    : null;
            const currentOriginPermitted = currentOrigin
                ? await hasHostPermission(currentOrigin)
                : false;
            return {
                bridgeEnabled,
                connected: companionConnected,
                captureActive,
                lastError: lastNativeError,
                extensionId: chrome.runtime.id,
                extensionVersion: chrome.runtime.getManifest().version,
                declineReason: lastDeclineReason,
                currentOriginPermitted,
            };
        }
        case "popup_set_enabled": {
            bridgeEnabled = Boolean(request.enabled);
            await saveState();
            if (!bridgeEnabled) {
                invalidateActiveSurface("paused");
                disconnectCompanion();
            } else {
                reconnectAttempts = 0;
                ensureCompanionConnected();
            }
            return { ok: true, bridgeEnabled };
        }
    }
}

chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
    // Accept control messages strictly from our own extension's popup page.
    const expectedPopupUrl = `chrome-extension://${chrome.runtime.id}/popup.html`;
    if (sender.id !== chrome.runtime.id || sender.url !== expectedPopupUrl) return false;
    if (!raw || typeof raw !== "object" || typeof (raw as { type?: unknown }).type !== "string") {
        return false;
    }
    void handlePopupMessage(raw as PopupRequest)
        .then((response) => sendResponse(response))
        .catch((error) => {
            sendResponse({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            });
        });
    return true;
});

// Active-capture invalidation listeners only. While Annotator is idle, every listener returns
// immediately without querying tabs, inspecting URLs, or executing scripts.
chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return;
    if (captureActive && currentSurface && currentSurface.chromeWindowId !== windowId) {
        invalidateActiveSurface("window-switched", true);
        return;
    }
    // Gentle reconnect retry if the companion was installed after Chrome launched (zero tab/URL reads).
    if (
        bridgeEnabled &&
        !port &&
        reconnectTimer === null &&
        Date.now() - lastFocusReconnectAt >= FOCUS_RECONNECT_COOLDOWN_MS
    ) {
        lastFocusReconnectAt = Date.now();
        reconnectAttempts = 0;
        ensureCompanionConnected();
    }
});

chrome.windows.onBoundsChanged.addListener((win) => {
    if (!captureActive || !currentSurface || typeof win.id !== "number") return;
    if (currentSurface.chromeWindowId !== win.id) return;
    if (win.state === "minimized") {
        invalidateActiveSurface("window-minimized");
        return;
    }
    const nextBounds = extractWindowBounds(win);
    if (nextBounds && !viewportFramesMatch(nextBounds, currentSurface.windowBounds)) {
        invalidateActiveSurface("window-bounds-changed");
    }
});

chrome.windows.onRemoved.addListener((windowId) => {
    if (!captureActive || !currentSurface) return;
    if (currentSurface.chromeWindowId === windowId) {
        invalidateActiveSurface("window-closed", true);
    }
});

chrome.tabs.onActivated.addListener((info) => {
    if (!captureActive || !currentSurface) return;
    if (currentSurface.chromeWindowId === info.windowId && currentSurface.tabId !== info.tabId) {
        invalidateActiveSurface("tab-switched", true);
    }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (!captureActive || !currentSurface) return;
    if (
        currentSurface.tabId === tabId &&
        (changeInfo.status === "loading" || changeInfo.url !== undefined)
    ) {
        invalidateActiveSurface("navigating", true);
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    if (!captureActive || !currentSurface) return;
    if (currentSurface.tabId === tabId) {
        invalidateActiveSurface("tab-closed", true);
    }
});

chrome.tabs.onZoomChange.addListener((info) => {
    if (!captureActive || !currentSurface) return;
    if (currentSurface.tabId === info.tabId) {
        invalidateActiveSurface("zoom-changed");
    }
});

chrome.permissions.onRemoved.addListener(() => {
    if (!captureActive || !currentSurface) return;
    const activeOrigin = currentSurface.origin;
    void hasHostPermission(activeOrigin).then((permitted) => {
        if (!permitted && captureActive && currentSurface?.origin === activeOrigin) {
            invalidateActiveSurface("origin-revoked", true);
        }
    });
});

async function boot(): Promise<void> {
    await loadState();
    if (bridgeEnabled) {
        ensureCompanionConnected();
    }
}

chrome.runtime.onInstalled.addListener(() => {
    void boot();
});

chrome.runtime.onStartup.addListener(() => {
    void boot();
});

void boot();
