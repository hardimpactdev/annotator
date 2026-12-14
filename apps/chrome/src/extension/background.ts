import {
    NATIVE_HOST_NAME,
    PROTOCOL_VERSION,
    SURFACE_ID_PREFIX,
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
import { runDomHitTest } from "./probe-runner";

const STORAGE_KEYS = {
    enabled: "bridgeEnabled",
    allowedOrigins: "allowedOrigins",
} as const;

type PopupRequest =
    | { type: "popup_get_state"; currentOrigin?: string | null }
    | { type: "popup_set_enabled"; enabled: boolean }
    | { type: "popup_allow_origin"; origin: string }
    | { type: "popup_revoke_origin"; origin: string }
    | { type: "popup_resync" };

let bridgeEnabled = true;
let allowedOrigins: string[] = [];
let initialized = false;

let port: chrome.runtime.Port | null = null;
let companionConnected = false;
let companionSessionId: string | null = null;
let companionChromePid: number | null = null;
let lastNativeError: string | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;

let generation = 0;
let documentGeneration = 0;
let syncSequence = 0;
let currentSurface: SurfaceStateDescriptor | null = null;
let lastBoundWindowId: number | null = null;
let lastDeclineReason: string | null = null;
let recoveryTimer: ReturnType<typeof setTimeout> | null = null;

function clearRecoveryTimer(): void {
    if (recoveryTimer !== null) {
        clearTimeout(recoveryTimer);
        recoveryTimer = null;
    }
}

function scheduleViewportRecovery(): void {
    clearRecoveryTimer();
    if (!bridgeEnabled || allowedOrigins.length === 0) return;
    recoveryTimer = setTimeout(() => {
        recoveryTimer = null;
        void syncActiveSurface("viewport-recovery");
    }, 500);
}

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

async function loadState(): Promise<void> {
    if (initialized) return;
    const stored = await chrome.storage.local.get<{
        bridgeEnabled?: unknown;
        allowedOrigins?: unknown;
    }>([STORAGE_KEYS.enabled, STORAGE_KEYS.allowedOrigins]);
    bridgeEnabled = typeof stored.bridgeEnabled === "boolean" ? stored.bridgeEnabled : true;
    const rawOrigins = Array.isArray(stored.allowedOrigins) ? stored.allowedOrigins : [];
    allowedOrigins = Array.from(new Set(rawOrigins.filter(isValidOrigin))).sort();
    initialized = true;
}

async function saveState(): Promise<void> {
    await chrome.storage.local.set({
        [STORAGE_KEYS.enabled]: bridgeEnabled,
        [STORAGE_KEYS.allowedOrigins]: allowedOrigins,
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

async function isOriginAuthorized(origin: string): Promise<boolean> {
    if (!bridgeEnabled) return false;
    if (!isValidOrigin(origin)) return false;
    if (!allowedOrigins.includes(origin)) return false;
    return hasHostPermission(origin);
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
    if (!bridgeEnabled || allowedOrigins.length === 0) return;
    if (reconnectAttempts >= 5) return;
    const delayMs = Math.min(10_000, 500 * 2 ** reconnectAttempts);
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        ensureCompanionConnected();
    }, delayMs);
}

function disconnectCompanion(): void {
    clearReconnectTimer();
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

function ensureCompanionConnected(forceForStatus = false): boolean {
    if (!bridgeEnabled && !forceForStatus) return false;
    if (!forceForStatus && allowedOrigins.length === 0) return false;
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

function clearActiveSurface(reason: string, bumpDocument = false): void {
    const hadSurface = currentSurface !== null;
    currentSurface = null;
    lastDeclineReason = reason;
    if (reason !== "ambiguous_viewport") {
        clearRecoveryTimer();
    }
    if (hadSurface) {
        generation += 1;
        if (bumpDocument) documentGeneration += 1;
    }
    sendToCompanion({
        type: "surface_update",
        active: false,
        reason,
    });
}

async function runIsolatedProbe(tabId: number, input: ProbeInput): Promise<ProbeResult | null> {
    try {
        const results = await chrome.scripting.executeScript({
            target: { tabId },
            world: "ISOLATED",
            func: runDomHitTest,
            args: [input],
        });
        const first = results[0]?.result;
        if (!first || typeof first !== "object") return null;
        return first;
    } catch {
        return null;
    }
}

async function resolveForegroundWindow(): Promise<chrome.windows.Window | null> {
    try {
        const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
        if (!win || typeof win.id !== "number") return null;
        if (win.incognito || win.state === "minimized") return null;
        return win;
    } catch {
        return null;
    }
}

async function syncActiveSurface(reason: string, bumpDocument = false): Promise<void> {
    await loadState();
    const seq = ++syncSequence;

    if (!bridgeEnabled) {
        clearActiveSurface("paused", bumpDocument);
        disconnectCompanion();
        return;
    }

    if (allowedOrigins.length === 0) {
        clearActiveSurface("no-allowed-sites", bumpDocument);
        return;
    }

    const win = await resolveForegroundWindow();
    if (seq !== syncSequence) return;
    if (!win || typeof win.id !== "number") {
        clearActiveSurface("no-window", bumpDocument);
        return;
    }
    lastBoundWindowId = win.id;

    let activeTabs: chrome.tabs.Tab[];
    try {
        activeTabs = await chrome.tabs.query({ active: true, windowId: win.id });
    } catch {
        clearActiveSurface("tab-query-failed", bumpDocument);
        return;
    }
    if (seq !== syncSequence) return;

    const tab = activeTabs[0];
    if (!tab || typeof tab.id !== "number" || tab.incognito) {
        clearActiveSurface("no-eligible-tab", bumpDocument);
        return;
    }

    const cleanUrl = sanitizeDocumentUrl(tab.url);
    if (!cleanUrl) {
        clearActiveSurface("unsupported-url", bumpDocument);
        return;
    }

    const authorized = await isOriginAuthorized(cleanUrl.origin);
    if (seq !== syncSequence) return;
    if (!authorized) {
        clearActiveSurface("origin-not-allowed", bumpDocument);
        return;
    }

    let zoom = 1;
    try {
        const z = await chrome.tabs.getZoom(tab.id);
        if (Number.isFinite(z) && z > 0) zoom = z;
    } catch {
        zoom = 1;
    }
    if (seq !== syncSequence) return;

    const outerWindowBounds = extractWindowBounds(win);
    const measured = await runIsolatedProbe(tab.id, {
        mode: "measure",
        expectedOrigin: cleanUrl.origin,
        zoom,
        ...(outerWindowBounds ? { windowBounds: outerWindowBounds } : {}),
    });
    if (seq !== syncSequence) return;
    if (!measured || !measured.ok || measured.kind !== "measure") {
        const decline = measured && !measured.ok ? measured.reason : "measure-failed";
        clearActiveSurface(decline, bumpDocument);
        if (decline === "ambiguous_viewport") {
            scheduleViewportRecovery();
        }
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
        clearActiveSurface(validated.reason, bumpDocument);
        if (validated.reason === "ambiguous_viewport") {
            scheduleViewportRecovery();
        }
        return;
    }
    clearRecoveryTimer();
    lastDeclineReason = null;
    const frame = validated.frame;

    const prev = currentSurface;
    const sameDocument =
        prev !== null &&
        prev.chromeWindowId === win.id &&
        prev.tabId === tab.id &&
        prev.origin === measured.origin &&
        prev.pathname === measured.pathname;
    const sameGeometry =
        sameDocument &&
        prev !== null &&
        Math.abs(prev.frame.x - frame.x) < 1 &&
        Math.abs(prev.frame.y - frame.y) < 1 &&
        Math.abs(prev.frame.width - frame.width) < 1 &&
        Math.abs(prev.frame.height - frame.height) < 1 &&
        Math.abs(prev.zoom - zoom) < 0.001;

    if (sameGeometry && !bumpDocument && reason !== "companion-ready") {
        return;
    }

    generation += 1;
    if (!sameDocument || bumpDocument) {
        documentGeneration += 1;
    }

    const surface: SurfaceStateDescriptor = {
        surfaceId: `${SURFACE_ID_PREFIX}win-${win.id}-tab-${tab.id}`,
        generation,
        documentGeneration,
        chromeWindowId: win.id,
        tabId: tab.id,
        origin: measured.origin,
        pathname: measured.pathname,
        documentUrl: measured.documentUrl,
        label: "Chrome",
        windowBounds,
        frame,
        zoom,
    };
    currentSurface = surface;

    ensureCompanionConnected();
    sendToCompanion({
        type: "surface_update",
        active: true,
        surface,
    });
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
    if (!bridgeEnabled || !expected) {
        replyError("stale");
        return;
    }
    if (req.surfaceId !== expected.surfaceId || req.generation !== expected.generation) {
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
        clearActiveSurface("tab-missing", true);
        replyError("stale");
        return;
    }

    if (!tab.active || tab.windowId !== expected.chromeWindowId || tab.incognito || win.incognito) {
        clearActiveSurface("tab-inactive", true);
        replyError("stale");
        return;
    }
    if (win.state === "minimized") {
        clearActiveSurface("window-minimized");
        replyError("stale");
        return;
    }

    const liveUrl = sanitizeDocumentUrl(tab.url);
    if (!liveUrl || liveUrl.origin !== expected.origin || liveUrl.pathname !== expected.pathname) {
        clearActiveSurface("url-changed", true);
        void syncActiveSurface("url-changed", true);
        replyError("stale");
        return;
    }

    if (!(await isOriginAuthorized(expected.origin))) {
        clearActiveSurface("origin-revoked", true);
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
        clearActiveSurface("zoom-changed");
        void syncActiveSurface("zoom-changed");
        replyError("stale");
        return;
    }

    const liveWindowBounds = extractWindowBounds(win);
    if (liveWindowBounds && !viewportFramesMatch(liveWindowBounds, expected.windowBounds)) {
        clearActiveSurface("window-bounds-changed");
        void syncActiveSurface("window-bounds-changed");
        replyError("stale");
        return;
    }

    const result = await runIsolatedProbe(expected.tabId, {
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
        !currentSurface ||
        currentSurface.surfaceId !== expected.surfaceId ||
        currentSurface.generation !== expected.generation
    ) {
        replyError("stale");
        return;
    }

    if (!result) {
        replyError("error");
        return;
    }
    if (!result.ok) {
        if (result.reason === "ambiguous_viewport") {
            clearActiveSurface("ambiguous_viewport");
            scheduleViewportRecovery();
        } else if (result.reason === "stale") {
            clearActiveSurface("probe-stale", true);
            void syncActiveSurface("probe-stale", true);
        }
        replyError(result.reason);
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
            await syncActiveSurface("companion-ready");
            break;
        case "ping":
            sendToCompanion({ type: "pong", ts: typeof msg.ts === "number" ? msg.ts : Date.now() });
            break;
        case "hit_test_request":
            await handleHitTestRequest(msg);
            break;
        case "surface_ack":
            break;
    }
}

async function pruneRevokedOrigins(): Promise<void> {
    await loadState();
    const kept: string[] = [];
    let changed = false;
    for (const origin of allowedOrigins) {
        if (await hasHostPermission(origin)) {
            kept.push(origin);
        } else {
            changed = true;
        }
    }
    if (changed) {
        allowedOrigins = kept;
        await saveState();
    }
}

async function handlePopupMessage(request: PopupRequest): Promise<unknown> {
    await loadState();
    await pruneRevokedOrigins();

    switch (request.type) {
        case "popup_get_state": {
            if (bridgeEnabled && !port) {
                ensureCompanionConnected(true);
            }
            const currentOrigin =
                request.currentOrigin && isValidOrigin(request.currentOrigin)
                    ? request.currentOrigin
                    : null;
            const currentOriginAllowed = currentOrigin
                ? await isOriginAuthorized(currentOrigin)
                : false;
            return {
                bridgeEnabled,
                allowedOrigins,
                connected: companionConnected,
                lastError: lastNativeError,
                extensionId: chrome.runtime.id,
                activeSurface: currentSurface
                    ? {
                          origin: currentSurface.origin,
                          pathname: currentSurface.pathname,
                          generation: currentSurface.generation,
                      }
                    : null,
                declineReason: lastDeclineReason,
                currentOriginAllowed,
            };
        }
        case "popup_set_enabled": {
            bridgeEnabled = Boolean(request.enabled);
            await saveState();
            if (!bridgeEnabled) {
                clearActiveSurface("paused");
                disconnectCompanion();
            } else {
                ensureCompanionConnected(true);
                await syncActiveSurface("resumed");
            }
            return { ok: true, bridgeEnabled };
        }
        case "popup_allow_origin": {
            const origin = request.origin;
            if (!isValidOrigin(origin)) return { ok: false, error: "Unsupported site origin." };
            const granted = await hasHostPermission(origin);
            if (!granted) return { ok: false, error: "Site access was not granted." };
            if (!allowedOrigins.includes(origin)) {
                allowedOrigins = [...allowedOrigins, origin].sort();
                await saveState();
            }
            ensureCompanionConnected();
            await syncActiveSurface("origin-allowed", true);
            return { ok: true, allowedOrigins };
        }
        case "popup_revoke_origin": {
            const origin = request.origin;
            allowedOrigins = allowedOrigins.filter((item) => item !== origin);
            await saveState();
            const pattern = originPermissionPattern(origin);
            const stillUsedByAnotherPort =
                pattern !== null &&
                allowedOrigins.some((other) => originPermissionPattern(other) === pattern);
            if (pattern && !stillUsedByAnotherPort) {
                try {
                    await chrome.permissions.remove({ origins: [pattern] });
                } catch {
                    // Ignore already-removed permissions.
                }
            }
            if (currentSurface?.origin === origin) {
                clearActiveSurface("origin-revoked", true);
            }
            if (allowedOrigins.length === 0) {
                clearActiveSurface("no-allowed-sites", true);
            } else {
                await syncActiveSurface("origin-revoked");
            }
            return { ok: true, allowedOrigins };
        }
        case "popup_resync": {
            ensureCompanionConnected(true);
            await syncActiveSurface("manual-resync");
            return { ok: true };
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

chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return;
    if (currentSurface && currentSurface.chromeWindowId !== windowId) {
        clearActiveSurface("window-switched", true);
    }
    void syncActiveSurface("window-focus-changed", true);
});

chrome.windows.onBoundsChanged.addListener((win) => {
    if (typeof win.id !== "number") return;
    if (win.state === "minimized" && currentSurface?.chromeWindowId === win.id) {
        clearActiveSurface("window-minimized");
        return;
    }
    if (currentSurface?.chromeWindowId === win.id || lastBoundWindowId === win.id) {
        void syncActiveSurface("window-bounds-changed");
    }
});

chrome.windows.onRemoved.addListener((windowId) => {
    if (currentSurface?.chromeWindowId === windowId) {
        clearActiveSurface("window-closed", true);
    }
    void syncActiveSurface("window-closed", true);
});

chrome.tabs.onActivated.addListener((info) => {
    if (currentSurface && currentSurface.tabId !== info.tabId) {
        clearActiveSurface("tab-switched", true);
    }
    void syncActiveSurface("tab-activated", true);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const affectsCurrent = currentSurface?.tabId === tabId;
    if (affectsCurrent && (changeInfo.status === "loading" || changeInfo.url !== undefined)) {
        clearActiveSurface("navigating", true);
    }
    if (tab.active && (changeInfo.status === "complete" || changeInfo.url !== undefined)) {
        void syncActiveSurface("tab-updated", changeInfo.url !== undefined || changeInfo.status === "complete");
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    if (currentSurface?.tabId === tabId) {
        clearActiveSurface("tab-closed", true);
    }
    void syncActiveSurface("tab-closed", true);
});

chrome.tabs.onZoomChange.addListener((info) => {
    if (currentSurface?.tabId === info.tabId) {
        void syncActiveSurface("zoom-changed");
    }
});

chrome.permissions.onRemoved.addListener(() => {
    void pruneRevokedOrigins().then(() => syncActiveSurface("permission-removed", true));
});

chrome.permissions.onAdded.addListener(() => {
    void syncActiveSurface("permission-added");
});

chrome.runtime.onInstalled.addListener(() => {
    void loadState().then(() => pruneRevokedOrigins()).then(() => syncActiveSurface("installed"));
});

chrome.runtime.onStartup.addListener(() => {
    void loadState().then(() => pruneRevokedOrigins()).then(() => syncActiveSurface("startup"));
});

void loadState().then(() => pruneRevokedOrigins()).then(() => syncActiveSurface("boot"));
