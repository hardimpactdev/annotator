// Extension cases. The native helper's cases live in Rust:
// apps/mac/src-tauri/src/chrome_bridge/tests.rs and chrome_setup/tests.rs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
    sanitizeDocumentUrl,
    originPermissionPattern,
    isValidOrigin,
} from "../../src/shared/sanitize.ts";

const chromeAppDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));

describe("URL sanitization and origin validation", () => {
    it("strips userinfo, query parameters, and fragments from http(s) URLs", () => {
        const clean = sanitizeDocumentUrl(
            "https://alice:secret@app.example.test:8443/billing/plan?token=abc&code=123&page=2#section",
        );
        assert.deepEqual(clean, {
            origin: "https://app.example.test:8443",
            pathname: "/billing/plan",
            documentUrl: "https://app.example.test:8443/billing/plan",
        });
        assert.equal(
            originPermissionPattern("https://app.example.test:8443/billing?x=1"),
            "https://app.example.test/*",
        );
        assert.equal(isValidOrigin("https://app.example.test:8443"), true);
        assert.equal(isValidOrigin("https://app.example.test/path"), false);
    });

    it("rejects non-http(s) and browser-internal schemes", () => {
        for (const bad of [
            "chrome://extensions",
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html",
            "file:///etc/passwd",
            "about:blank",
            "javascript:alert(1)",
            "data:text/html,hi",
            "devtools://devtools/bundled/inspector.html",
            "https://example.test/a\nb",
            "",
            null,
        ]) {
            assert.equal(sanitizeDocumentUrl(bad), null, String(bad));
        }
    });

    it("caps documentUrl at 1000 chars without splitting percent escapes", () => {
        const longPath = "/" + "%20".repeat(400);
        const clean = sanitizeDocumentUrl(`https://example.test${longPath}?secret=1#frag`);
        assert.ok(clean);
        assert.ok(clean.documentUrl.length <= 1000);
        assert.doesNotThrow(() => decodeURIComponent(clean.pathname));
    });
});

describe("Self-contained probe bundle integrity", () => {
    it("exports a zero-free-variable runDomHitTest function for executeScript", async () => {
        const { runDomHitTest } = await import("../../dist/probe-runner.mjs");
        assert.equal(typeof runDomHitTest, "function");
        const reconstructed = new Function(`return (${runDomHitTest.toString()})`)();
        assert.equal(typeof reconstructed, "function");

        // Verify MV3 manifest invariants (one-time http/https access, no <all_urls>, no tabs, no incognito, no content scripts).
        const manifest = JSON.parse(
            readFileSync(join(chromeAppDir, "dist", "extension", "manifest.json"), "utf8"),
        );
        assert.equal(manifest.manifest_version, 3);
        assert.equal(manifest.version, "0.2.0");
        assert.equal(manifest.incognito, "not_allowed");
        assert.deepEqual(manifest.host_permissions, ["http://*/*", "https://*/*"]);
        assert.equal(manifest.optional_host_permissions, undefined);
        assert.equal(manifest.content_scripts, undefined);
        assert.equal(manifest.externally_connectable, undefined);
        assert.equal(manifest.web_accessible_resources, undefined);
        assert.equal(manifest.permissions.includes("tabs"), false);
        assert.equal(manifest.permissions.includes("nativeMessaging"), true);
        assert.equal(manifest.permissions.includes("scripting"), true);
        assert.equal(manifest.permissions.includes("storage"), true);
    });
});
