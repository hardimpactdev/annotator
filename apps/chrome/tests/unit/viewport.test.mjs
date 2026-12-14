import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import {
    MAX_NORMAL_TOP_CHROME_PT,
    validateViewportGeometry,
    viewportFramesMatch,
} from "../../src/shared/viewport.ts";
import { attachNativeReader, writeNativeMessage } from "../../src/companion/framing.ts";
import { NativeCompanionHost } from "../../src/companion/host.ts";

describe("Viewport geometry validation", () => {
    it("accepts normal macOS Chrome top chrome and realistic zoom factors with exact screen->local mapping", () => {
        const cases = [
            { label: "fullscreen/headless 1x", winH: 700, top: 0, zoom: 1.0 },
            { label: "normal tab+toolbar 1x", winH: 800, top: 88, zoom: 1.0 },
            { label: "normal + bookmarks bar 1x", winH: 800, top: 118, zoom: 1.0 },
            { label: "normal + bookmarks bar 1.25x", winH: 800, top: 118, zoom: 1.25 },
            { label: "normal 1.5x", winH: 800, top: 88, zoom: 1.5 },
            { label: "normal 0.9x", winH: 800, top: 88, zoom: 0.9 },
            { label: "top chrome at cap", winH: 800, top: MAX_NORMAL_TOP_CHROME_PT, zoom: 1.0 },
        ];

        for (const c of cases) {
            const winW = 1200;
            const innerWidth = Math.round(winW / c.zoom);
            const innerHeight = Math.round((c.winH - c.top) / c.zoom);
            const res = validateViewportGeometry({
                windowBounds: { x: 140, y: 44, width: winW, height: c.winH },
                innerWidth,
                innerHeight,
                zoom: c.zoom,
                visualViewportScale: 1,
            });
            assert.equal(res.ok, true, c.label);
            assert.equal(res.frame.x, 140, c.label);
            assert.ok(Math.abs(res.frame.y - (44 + c.top)) <= 2, c.label);

            // Verify screen -> local -> CSS mapping round-trip.
            const elementCssX = 120;
            const elementCssY = 80;
            const screenX = res.frame.x + elementCssX * c.zoom;
            const screenY = res.frame.y + elementCssY * c.zoom;
            const localX = screenX - res.frame.x;
            const localY = screenY - res.frame.y;
            assert.ok(Math.abs(localX / c.zoom - elementCssX) < 0.001, c.label);
            assert.ok(Math.abs(localY / c.zoom - elementCssY) < 0.001, c.label);
        }
    });

    it("declines left/right side panels and horizontally docked DevTools", () => {
        for (const panelWidth of [240, 320, 420]) {
            const res = validateViewportGeometry({
                windowBounds: { x: 100, y: 40, width: 1200, height: 800 },
                innerWidth: 1200 - panelWidth,
                innerHeight: 712,
                zoom: 1,
            });
            assert.equal(res.ok, false);
            assert.equal(res.reason, "ambiguous_viewport");
            assert.equal(res.detail, "horizontal_inset");
        }
    });

    it("declines bottom-docked DevTools", () => {
        for (const bottomDock of [100, 220, 340]) {
            const res = validateViewportGeometry({
                windowBounds: { x: 100, y: 40, width: 1200, height: 800 },
                innerWidth: 1200,
                innerHeight: 800 - 88 - bottomDock,
                zoom: 1,
            });
            assert.equal(res.ok, false);
            assert.equal(res.reason, "ambiguous_viewport");
            assert.equal(res.detail, "excessive_vertical_inset");
        }
    });

    it("declines pinch-zoomed viewports", () => {
        const res = validateViewportGeometry({
            windowBounds: { x: 0, y: 25, width: 1200, height: 800 },
            innerWidth: 1200,
            innerHeight: 712,
            zoom: 1,
            visualViewportScale: 1.4,
        });
        assert.equal(res.ok, false);
        assert.equal(res.reason, "ambiguous_viewport");
        assert.equal(res.detail, "pinch_zoom");
    });

    it("detects post-publication viewport drift and recovers when restored", () => {
        const published = { x: 100, y: 128, width: 1000, height: 700 };
        assert.equal(viewportFramesMatch(published, { x: 100, y: 128, width: 1000, height: 700 }), true);
        assert.equal(viewportFramesMatch({ x: 100, y: 128, width: 1000, height: 680 }, published), false);
        assert.equal(viewportFramesMatch({ x: 100, y: 158, width: 1000, height: 670 }, published), false);
    });

    it("companion host rejects ambiguous capture_activated frames as defense in depth", async () => {
        const surfacesDir = mkdtempSync(join(tmpdir(), "annotator-chrome-ambig-"));
        const extToHost = new PassThrough();
        const hostToExt = new PassThrough();
        const host = new NativeCompanionHost({
            stdin: extToHost,
            stdout: hostToExt,
            surfacesDir,
            chromePid: 54999,
            windowIdResolver: async () => 123,
        });

        let mode = "horizontal";
        attachNativeReader(hostToExt, {
            onMessage: (msg) => {
                if (msg.type === "capture_activate") {
                    const frame =
                        mode === "horizontal"
                            ? { x: 0, y: 128, width: 880, height: 712 } // left side panel
                            : { x: 0, y: 340, width: 1200, height: 500 }; // bottom dock (gap 300 > 152)
                    writeNativeMessage(extToHost, {
                        type: "capture_activated",
                        requestId: msg.requestId,
                        captureId: msg.captureId,
                        active: true,
                        surface: {
                            surfaceId: "chrome-win-1-tab-1",
                            generation: mode === "horizontal" ? 1 : 2,
                            documentGeneration: 1,
                            chromeWindowId: 1,
                            tabId: 1,
                            origin: "https://example.test",
                            pathname: "/pricing",
                            documentUrl: "https://example.test/pricing",
                            label: "Chrome",
                            windowBounds: { x: 0, y: 40, width: 1200, height: 800 },
                            frame,
                            zoom: 1,
                        },
                    });
                }
            },
            onError: () => {},
            onEnd: () => {},
        });

        const postActivate = (activateUrl, token, captureId) =>
            new Promise((resolvePromise, reject) => {
                const parsed = new URL(activateUrl);
                const body = JSON.stringify({ captureId });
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
                req.write(body);
                req.end();
            });

        try {
            await host.start();
            const idle = JSON.parse(readFileSync(host.manifestPath, "utf8"));
            assert.deepEqual(idle.surfaces, []);

            // Horizontal inset (left side panel) -> companion must decline and keep surfaces: [].
            mode = "horizontal";
            const r1 = await postActivate(idle.control.activateUrl, idle.control.token, "cap-horiz");
            assert.equal(r1.status, 200);
            assert.equal(r1.body.active, false);
            assert.equal(r1.body.reason, "invalid_surface");
            assert.deepEqual(JSON.parse(readFileSync(host.manifestPath, "utf8")).surfaces, []);

            // Bottom dock (vertical gap 300 > 152) -> companion must decline and keep surfaces: [].
            mode = "bottom";
            const r2 = await postActivate(idle.control.activateUrl, idle.control.token, "cap-bottom");
            assert.equal(r2.status, 200);
            assert.equal(r2.body.active, false);
            assert.equal(r2.body.reason, "invalid_surface");
            assert.deepEqual(JSON.parse(readFileSync(host.manifestPath, "utf8")).surfaces, []);
        } finally {
            await host.stop();
            rmSync(surfacesDir, { recursive: true, force: true });
        }
    });
});
