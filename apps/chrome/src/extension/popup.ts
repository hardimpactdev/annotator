import { sanitizeDocumentUrl } from "../shared/sanitize";

type PopupState = {
    bridgeEnabled: boolean;
    connected: boolean;
    captureActive: boolean;
    lastError: string | null;
    extensionId: string;
    extensionVersion: string;
    declineReason?: string | null;
    currentOriginPermitted: boolean;
};

const statusBadge = document.getElementById("status-badge") as HTMLElement;
const statusText = document.getElementById("status-text") as HTMLElement;
const bridgeToggle = document.getElementById("bridge-toggle") as HTMLInputElement;
const siteOriginEl = document.getElementById("site-origin") as HTMLElement;
const siteNoteEl = document.getElementById("site-note") as HTMLElement;
const extensionIdEl = document.getElementById("extension-id") as HTMLElement;
const extensionVersionEl = document.getElementById("extension-version") as HTMLElement;

let currentTabOrigin: string | null = null;
let currentTabReason: string | null = null;

async function inspectCurrentTab(): Promise<void> {
    currentTabOrigin = null;
    currentTabReason = null;
    try {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!tab) {
            currentTabReason = "No active tab.";
            return;
        }
        if (tab.incognito) {
            currentTabReason = "Incognito tabs are not supported.";
            return;
        }
        if (typeof tab.url !== "string" || !tab.url.trim()) {
            currentTabReason =
                "Site access is withheld in Chrome settings or restricted on this page.";
            return;
        }
        const clean = sanitizeDocumentUrl(tab.url);
        if (!clean) {
            currentTabReason = "Only http:// and https:// pages are supported.";
            return;
        }
        currentTabOrigin = clean.origin;
    } catch {
        currentTabReason = "Could not inspect the active tab.";
    }
}

async function refresh(): Promise<void> {
    await inspectCurrentTab();
    const state = await chrome.runtime.sendMessage<PopupState>({
        type: "popup_get_state",
        currentOrigin: currentTabOrigin,
    });

    bridgeToggle.checked = state.bridgeEnabled;
    extensionIdEl.textContent = state.extensionId;
    extensionVersionEl.textContent = `v${state.extensionVersion}`;

    if (!state.bridgeEnabled) {
        statusBadge.dataset.state = "paused";
        statusBadge.textContent = "Paused";
        statusText.textContent = "Bridge paused. Annotator uses macOS Accessibility.";
    } else if (state.connected) {
        statusBadge.dataset.state = "connected";
        statusBadge.textContent = state.captureActive ? "Active" : "Ready";
        statusText.textContent = state.captureActive
            ? "Capture active. Inspecting the current tab for Annotator."
            : "Idle until you press ⌥⌘A in Annotator. No background page inspection.";
    } else {
        statusBadge.dataset.state = "disconnected";
        statusBadge.textContent = "Disconnected";
        statusText.textContent = state.lastError
            ? `Companion unavailable: ${state.lastError}`
            : "Run the companion installer to connect Annotator.";
    }

    if (currentTabOrigin) {
        siteOriginEl.textContent = currentTabOrigin;
        if (!state.bridgeEnabled) {
            siteNoteEl.textContent = "Resume the bridge to capture DOM anchors on ⌥⌘A.";
        } else if (state.currentOriginPermitted) {
            siteNoteEl.textContent =
                "Ready for ⌥⌘A. Manage per-site access in Chrome extension settings.";
        } else {
            siteNoteEl.textContent =
                "Site access is withheld in Chrome settings. Annotator uses macOS Accessibility here.";
        }
    } else {
        siteOriginEl.textContent = "Unavailable on this page";
        siteNoteEl.textContent =
            currentTabReason ?? "Annotator uses macOS Accessibility on this page.";
    }
}

bridgeToggle.addEventListener("change", async () => {
    bridgeToggle.disabled = true;
    await chrome.runtime.sendMessage({
        type: "popup_set_enabled",
        enabled: bridgeToggle.checked,
    });
    bridgeToggle.disabled = false;
    await refresh();
});

void refresh();
