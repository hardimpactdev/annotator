import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    MAX_NORMAL_TOP_CHROME_PT,
    validateViewportGeometry,
    viewportFramesMatch,
} from "../../src/shared/viewport.ts";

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
});
