import { originPermissionPattern, sanitizeDocumentUrl } from "../shared/sanitize";

type PopupState = {
    bridgeEnabled: boolean;
    allowedOrigins: string[];
    connected: boolean;
    lastError: string | null;
    extensionId: string;
    activeSurface: { origin: string; pathname: string; generation: number } | null;
    declineReason?: string | null;
    currentOriginAllowed: boolean;
};

const statusBadge = document.getElementById("status-badge") as HTMLElement;
const statusText = document.getElementById("status-text") as HTMLElement;
const bridgeToggle = document.getElementById("bridge-toggle") as HTMLInputElement;
const siteOriginEl = document.getElementById("site-origin") as HTMLElement;
const siteActionBtn = document.getElementById("site-action") as HTMLButtonElement;
const siteNoteEl = document.getElementById("site-note") as HTMLElement;
const allowedListEl = document.getElementById("allowed-list") as HTMLElement;
const extensionIdEl = document.getElementById("extension-id") as HTMLElement;

let currentTabOrigin: string | null = null;
let currentTabUnsupportedReason: string | null = null;

async function inspectCurrentTab(): Promise<void> {
    currentTabOrigin = null;
    currentTabUnsupportedReason = null;
    try {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!tab) {
            currentTabUnsupportedReason = "No active tab.";
            return;
        }
        if (tab.incognito) {
            currentTabUnsupportedReason = "Incognito tabs are not supported.";
            return;
        }
        const clean = sanitizeDocumentUrl(tab.url);
        if (!clean) {
            currentTabUnsupportedReason = "Only http:// and https:// pages are supported.";
            return;
        }
        currentTabOrigin = clean.origin;
    } catch {
        currentTabUnsupportedReason = "Could not inspect the active tab.";
    }
}

function renderAllowedList(origins: string[]): void {
    allowedListEl.textContent = "";
    if (origins.length === 0) {
        const empty = document.createElement("p");
        empty.className = "muted";
        empty.textContent = "No sites allowed yet.";
        allowedListEl.append(empty);
        return;
    }

    for (const origin of origins) {
        const row = document.createElement("div");
        row.className = "origin-row";

        const label = document.createElement("span");
        label.className = "origin-name";
        label.textContent = origin;

        const revoke = document.createElement("button");
        revoke.type = "button";
        revoke.className = "ghost";
        revoke.textContent = "Revoke";
        revoke.addEventListener("click", async () => {
            revoke.disabled = true;
            await chrome.runtime.sendMessage({ type: "popup_revoke_origin", origin });
            await refresh();
        });

        row.append(label, revoke);
        allowedListEl.append(row);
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

    if (!state.bridgeEnabled) {
        statusBadge.dataset.state = "paused";
        statusBadge.textContent = "Paused";
        statusText.textContent = "Bridge paused. Annotator uses macOS Accessibility.";
    } else if (state.connected) {
        statusBadge.dataset.state = "connected";
        statusBadge.textContent = "Connected";
        statusText.textContent = state.activeSurface
            ? `Active on ${state.activeSurface.origin}${state.activeSurface.pathname}`
            : state.declineReason === "ambiguous_viewport"
              ? "Side panel or docked DevTools active; using macOS Accessibility."
              : "Companion ready. Allow a site to enable DOM anchors.";
    } else {
        statusBadge.dataset.state = "disconnected";
        statusBadge.textContent = "Disconnected";
        statusText.textContent = state.lastError
            ? `Companion unavailable: ${state.lastError}`
            : "Run the companion installer to connect Annotator.";
    }

    if (currentTabOrigin) {
        siteOriginEl.textContent = currentTabOrigin;
        siteActionBtn.hidden = false;
        siteActionBtn.disabled = false;
        if (state.currentOriginAllowed) {
            siteActionBtn.textContent = "Disable on this site";
            siteActionBtn.className = "secondary";
            siteNoteEl.textContent = "DOM hit testing is enabled for this origin.";
        } else {
            siteActionBtn.textContent = "Allow this site";
            siteActionBtn.className = "primary";
            siteNoteEl.textContent = "Annotator uses macOS Accessibility until you allow this site.";
        }
        siteActionBtn.onclick = async () => {
            siteActionBtn.disabled = true;
            if (state.currentOriginAllowed) {
                await chrome.runtime.sendMessage({
                    type: "popup_revoke_origin",
                    origin: currentTabOrigin,
                });
            } else {
                const pattern = originPermissionPattern(currentTabOrigin);
                if (!pattern) return;
                const granted = await chrome.permissions.request({ origins: [pattern] });
                if (granted) {
                    await chrome.runtime.sendMessage({
                        type: "popup_allow_origin",
                        origin: currentTabOrigin,
                    });
                }
            }
            await refresh();
        };
    } else {
        siteOriginEl.textContent = "Unsupported page";
        siteActionBtn.hidden = true;
        siteNoteEl.textContent = currentTabUnsupportedReason ?? "Annotator uses macOS Accessibility here.";
    }

    renderAllowedList(state.allowedOrigins);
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
