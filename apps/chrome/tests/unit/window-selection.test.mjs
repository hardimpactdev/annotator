import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import { attachNativeReader, writeNativeMessage } from "../../src/companion/framing.ts";
import { NativeCompanionHost } from "../../src/companion/host.ts";
import { selectTargetWindow } from "../../src/shared/window-selection.ts";

const SAME_BOUNDS = { x: 100, y: 40, width: 1000, height: 700 };
const OTHER_BOUNDS = { x: 420, y: 120, width: 820, height: 640 };

function postJson(url, token, body) {
    const parsed = new URL(url);
    const data = JSON.stringify(body);
    return new Promise((resolvePromise, reject) => {
        const req = http.request(
            {
                host: parsed.hostname,
                port: Number(parsed.port),
                path: parsed.pathname,
                method: "POST",
                headers: {
                    Host: parsed.host,
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                },
            },
            (res) => {
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () =>
                    resolvePromise({
                        status: res.statusCode,
                        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
                    }),
                );
            },
        );
        req.on("error", reject);
        req.write(data);
        req.end();
    });
}

describe("Window identity selection", () => {
    it("selects the newer focused window over an older hidden window with identical bounds and follows focus switches", () => {
        const olderW1 = {
            id: 101,
            focused: false,
            incognito: false,
            type: "normal",
            state: "normal",
            bounds: SAME_BOUNDS,
        };
        const newerW2 = {
            id: 102,
            focused: true,
            incognito: false,
            type: "normal",
            state: "normal",
            bounds: SAME_BOUNDS,
        };

        // Newer W2 is focused in front; getAll lists older W1 first.
        const resW2 = selectTargetWindow({
            targetWindows: [
                { windowId: 7002, frame: SAME_BOUNDS, focused: true },
                { windowId: 7001, frame: SAME_BOUNDS, focused: false },
            ],
            lastFocused: newerW2,
            normalWindows: [olderW1, newerW2],
        });
        assert.deepEqual(resW2, { ok: true, windowId: 102, matchedCgWindowId: 7002 });

        // User switches focus back to older W1 (identical bounds).
        const focusedW1 = { ...olderW1, focused: true };
        const unfocusedW2 = { ...newerW2, focused: false };
        const resW1 = selectTargetWindow({
            targetWindows: [
                { windowId: 7001, frame: SAME_BOUNDS, focused: true },
                { windowId: 7002, frame: SAME_BOUNDS, focused: false },
            ],
            lastFocused: focusedW1,
            normalWindows: [focusedW1, unfocusedW2],
        });
        assert.deepEqual(resW1, { ok: true, windowId: 101, matchedCgWindowId: 7001 });
    });

    it("declines hidden Incognito in front even when ONLY ONE normal window matches the identical bounds", () => {
        const hiddenOnlyNormal = {
            id: 201,
            focused: false,
            incognito: false,
            type: "normal",
            state: "normal",
            bounds: SAME_BOUNDS,
        };
        const res = selectTargetWindow({
            targetWindows: [{ windowId: 8001, frame: SAME_BOUNDS, focused: true }],
            lastFocused: hiddenOnlyNormal,
            normalWindows: [hiddenOnlyNormal],
        });
        assert.deepEqual(res, { ok: false, reason: "window-not-focused" });
    });

    it("never silently falls through to lower native hints when the frontmost hint mismatches", () => {
        const focusedNormal = {
            id: 301,
            focused: true,
            incognito: false,
            type: "normal",
            state: "normal",
            bounds: SAME_BOUNDS,
        };
        const res = selectTargetWindow({
            targetWindows: [
                { windowId: 9001, frame: OTHER_BOUNDS, focused: true },
                { windowId: 7001, frame: SAME_BOUNDS, focused: false },
            ],
            lastFocused: focusedNormal,
            normalWindows: [focusedNormal],
        });
        assert.deepEqual(res, { ok: false, reason: "window-bounds-mismatch" });
    });

    it("declines when the frontmost native hint is unfocused", () => {
        const normal = {
            id: 401,
            focused: true,
            incognito: false,
            type: "normal",
            state: "normal",
            bounds: SAME_BOUNDS,
        };
        const res = selectTargetWindow({
            targetWindows: [
                { windowId: 7001, frame: SAME_BOUNDS, focused: false },
                { windowId: 7002, frame: SAME_BOUNDS, focused: true },
            ],
            lastFocused: normal,
            normalWindows: [normal],
        });
        assert.deepEqual(res, { ok: false, reason: "window-not-focused" });
    });

    it("declines non-normal focused windows (popup/devtools), minimized windows, no-focus, and contradictory window lists", () => {
        const normal = {
            id: 501,
            focused: false,
            incognito: false,
            type: "normal",
            state: "normal",
            bounds: SAME_BOUNDS,
        };

        assert.deepEqual(
            selectTargetWindow({
                targetWindows: [{ windowId: 7501, frame: SAME_BOUNDS, focused: true }],
                lastFocused: {
                    id: 502,
                    focused: true,
                    incognito: false,
                    type: "popup",
                    state: "normal",
                    bounds: SAME_BOUNDS,
                },
                normalWindows: [normal],
            }),
            { ok: false, reason: "non-normal-window" },
        );

        assert.deepEqual(
            selectTargetWindow({
                targetWindows: [{ windowId: 7501, frame: SAME_BOUNDS, focused: true }],
                lastFocused: {
                    id: 503,
                    focused: true,
                    incognito: false,
                    type: "devtools",
                    state: "normal",
                    bounds: SAME_BOUNDS,
                },
                normalWindows: [normal],
            }),
            { ok: false, reason: "non-normal-window" },
        );

        assert.deepEqual(
            selectTargetWindow({
                targetWindows: [{ windowId: 7501, frame: SAME_BOUNDS, focused: true }],
                lastFocused: {
                    id: 501,
                    focused: true,
                    incognito: false,
                    type: "normal",
                    state: "minimized",
                    bounds: SAME_BOUNDS,
                },
                normalWindows: [normal],
            }),
            { ok: false, reason: "window-minimized" },
        );

        assert.deepEqual(
            selectTargetWindow({
                targetWindows: [{ windowId: 7501, frame: SAME_BOUNDS, focused: true }],
                lastFocused: null,
                normalWindows: [normal],
            }),
            { ok: false, reason: "no-window" },
        );

        // Contradictory focus between lastFocused and normalWindows -> ambiguous.
        assert.deepEqual(
            selectTargetWindow({
                targetWindows: [{ windowId: 7501, frame: SAME_BOUNDS, focused: true }],
                lastFocused: { ...normal, focused: true },
                normalWindows: [{ ...normal, focused: false }],
            }),
            { ok: false, reason: "window-ambiguous" },
        );
    });

    it("companion host rejects unfocused front hints before messaging Chrome and never falls through to lower hints", async () => {
        const surfacesDir = mkdtempSync(join(tmpdir(), "annotator-chrome-winhint-"));
        const extToHost = new PassThrough();
        const hostToExt = new PassThrough();
        const host = new NativeCompanionHost({
            stdin: extToHost,
            stdout: hostToExt,
            surfacesDir,
            chromePid: 54888,
            windowIdResolver: async () => 9999,
        });

        let activateMessages = 0;
        let lastTargetWindows = null;
        attachNativeReader(hostToExt, {
            onMessage: (msg) => {
                if (msg.type === "capture_activate") {
                    activateMessages += 1;
                    lastTargetWindows = msg.targetWindows ?? null;
                    // Simulate a buggy extension replying with OTHER_BOUNDS (matching lower hint, NOT front hint).
                    writeNativeMessage(extToHost, {
                        type: "capture_activated",
                        requestId: msg.requestId,
                        captureId: msg.captureId,
                        active: true,
                        matchedWindowId: 7002,
                        surface: {
                            surfaceId: "chrome-win-2-tab-1",
                            generation: 1,
                            documentGeneration: 1,
                            chromeWindowId: 2,
                            tabId: 1,
                            origin: "https://hidden.test",
                            pathname: "/secret",
                            documentUrl: "https://hidden.test/secret",
                            label: "Chrome",
                            windowBounds: OTHER_BOUNDS,
                            frame: { x: 420, y: 208, width: 820, height: 552 },
                            zoom: 1,
                        },
                    });
                }
            },
            onError: () => {},
            onEnd: () => {},
        });

        try {
            await host.start();
            const idle = JSON.parse(readFileSync(host.manifestPath, "utf8"));

            // 1. Unfocused front hint must decline immediately without even messaging Chrome.
            const rUnfocused = await postJson(idle.control.activateUrl, idle.control.token, {
                captureId: "cap-unfocused",
                windows: [
                    { windowId: 7001, frame: SAME_BOUNDS, focused: false },
                    { windowId: 7002, frame: OTHER_BOUNDS, focused: true },
                ],
            });
            assert.equal(rUnfocused.status, 200);
            assert.equal(rUnfocused.body.active, false);
            assert.equal(rUnfocused.body.reason, "window-not-focused");
            assert.equal(activateMessages, 0, "Must not send capture_activate when front hint is unfocused");

            // 2. Front hint bounds mismatch against extension reply must reject and never bind lower hint or JXA.
            const rMismatch = await postJson(idle.control.activateUrl, idle.control.token, {
                captureId: "cap-mismatch",
                windows: [
                    { windowId: 7001, frame: SAME_BOUNDS, focused: true },
                    { windowId: 7002, frame: OTHER_BOUNDS, focused: false },
                ],
            });
            assert.equal(rMismatch.status, 200);
            assert.equal(rMismatch.body.active, false);
            assert.equal(rMismatch.body.reason, "invalid_surface");
            assert.equal(activateMessages, 1);
            assert.equal(lastTargetWindows.length, 1, "Companion must forward ONLY the single frontmost hint");
            assert.equal(lastTargetWindows[0].windowId, 7001);
            assert.deepEqual(JSON.parse(readFileSync(host.manifestPath, "utf8")).surfaces, []);
        } finally {
            await host.stop();
            rmSync(surfacesDir, { recursive: true, force: true });
        }
    });

    it("requires Chrome positive focus and normal bounds when native hint omits focused (frontmost-CG fallback)", () => {
        const focusedNormal = {
            id: 401,
            focused: true,
            incognito: false,
            type: "normal",
            state: "normal",
            bounds: SAME_BOUNDS,
        };
        const unfocusedNormal = { ...focusedNormal, focused: false };
        const focusedPopup = { ...focusedNormal, id: 402, type: "popup" };
        const focusedIncognito = { ...focusedNormal, id: 403, incognito: true };

        // Positive confirmation: Chrome reports matching focused normal window.
        assert.deepEqual(
            selectTargetWindow({
                targetWindows: [{ windowId: 7001, frame: SAME_BOUNDS }],
                lastFocused: focusedNormal,
                normalWindows: [focusedNormal],
            }),
            { ok: true, windowId: 401, matchedCgWindowId: 7001 },
        );

        // Negative guards: unfocused (e.g. invisible Incognito in front), popup, visible Incognito, bounds mismatch.
        assert.deepEqual(
            selectTargetWindow({
                targetWindows: [{ windowId: 7001, frame: SAME_BOUNDS }],
                lastFocused: unfocusedNormal,
                normalWindows: [unfocusedNormal],
            }),
            { ok: false, reason: "window-not-focused" },
        );
        assert.deepEqual(
            selectTargetWindow({
                targetWindows: [{ windowId: 7001, frame: SAME_BOUNDS }],
                lastFocused: focusedPopup,
                normalWindows: [unfocusedNormal],
            }),
            { ok: false, reason: "non-normal-window" },
        );
        assert.deepEqual(
            selectTargetWindow({
                targetWindows: [{ windowId: 7001, frame: SAME_BOUNDS }],
                lastFocused: focusedIncognito,
                normalWindows: [unfocusedNormal],
            }),
            { ok: false, reason: "incognito-window" },
        );
        assert.deepEqual(
            selectTargetWindow({
                targetWindows: [{ windowId: 7001, frame: OTHER_BOUNDS }],
                lastFocused: focusedNormal,
                normalWindows: [focusedNormal],
            }),
            { ok: false, reason: "window-bounds-mismatch" },
        );
    });
});
