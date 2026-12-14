import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
    sanitizeDocumentUrl,
    originPermissionPattern,
    isValidOrigin,
} from "../../src/shared/sanitize.ts";
import {
    attachNativeReader,
    encodeNativeMessage,
    writeNativeMessage,
} from "../../src/companion/framing.ts";
import { SurfaceManifestWriter } from "../../src/companion/surface-manifest.ts";
import { LoopbackHitTestServer, sanitizeCompanionHit } from "../../src/companion/server.ts";
import { NativeCompanionHost } from "../../src/companion/host.ts";
import {
    buildTrustedNodeCandidates,
    computeExtensionIdFromPath,
    installBridge,
    readBridgeStatus,
    resolveStableNodePath,
    uninstallBridge,
} from "../../src/companion/cli.ts";

const chromeAppDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));

function httpRequest({ port, method = "POST", path = "/hit-test", headers = {}, body = "" }) {
    return new Promise((resolvePromise, reject) => {
        const req = http.request(
            {
                host: "127.0.0.1",
                port,
                method,
                path,
                headers,
            },
            (res) => {
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => {
                    resolvePromise({
                        status: res.statusCode,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString("utf8"),
                    });
                });
            },
        );
        req.on("error", reject);
        if (body) req.write(body);
        req.end();
    });
}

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

describe("Native Messaging framing", () => {
    it("decodes chunked length-prefixed JSON messages", async () => {
        const stream = new PassThrough();
        const received = [];
        let ended = false;
        attachNativeReader(stream, {
            onMessage: (m) => received.push(m),
            onError: (e) => assert.fail(`Unexpected error: ${e.message}`),
            onEnd: () => {
                ended = true;
            },
        });

        const frame1 = encodeNativeMessage({ type: "hello", version: 1 });
        const frame2 = encodeNativeMessage({ type: "pong", ts: 42 });
        const combined = Buffer.concat([frame1, frame2]);
        for (let i = 0; i < combined.length; i += 1) {
            stream.write(combined.subarray(i, i + 1));
        }
        stream.end();
        await new Promise((r) => setImmediate(r));

        assert.deepEqual(received, [
            { type: "hello", version: 1 },
            { type: "pong", ts: 42 },
        ]);
        assert.equal(ended, true);
    });

    it("rejects oversized and zero-length frames", () => {
        for (const badLength of [0, 65 * 1024]) {
            const stream = new PassThrough();
            let err = null;
            attachNativeReader(
                stream,
                {
                    onMessage: () => assert.fail("Should not deliver invalid frame"),
                    onError: (e) => {
                        err = e;
                    },
                    onEnd: () => {},
                },
                64 * 1024,
            );
            const hdr = Buffer.alloc(4);
            hdr.writeUInt32LE(badLength, 0);
            stream.write(hdr);
            assert.ok(err, `Expected error for frame length ${badLength}`);
        }
    });
});

describe("Surface manifest writer", () => {
    it("writes atomic 0600 manifests and clears only its own session", () => {
        const dir = mkdtempSync(join(tmpdir(), "annotator-chrome-manifest-"));
        try {
            const w1 = new SurfaceManifestWriter({
                directory: dir,
                chromePid: 43210,
                sessionId: "sess-1",
            });
            w1.write({
                id: "chrome-win-1-tab-2",
                label: "Chrome",
                windowId: 77,
                frame: { x: 100, y: 120, width: 1000, height: 700 },
                hitTestUrl: "http://127.0.0.1:45678/hit-test",
                token: "synthetic-token",
                sessionId: "sess-1",
                generation: 3,
                surfaceKind: "browser",
            });

            const st = statSync(w1.filePath);
            assert.equal(st.mode & 0o777, 0o600);
            const data = JSON.parse(readFileSync(w1.filePath, "utf8"));
            assert.equal(data.pid, 43210);
            assert.equal(data.surfaces.length, 1);
            assert.equal(data.surfaces[0].windowId, 77);
            assert.equal(data.surfaces[0].generation, 3);
            assert.equal(data.surfaces[0].surfaceKind, "browser");

            // Newer session overwrites the file; older session must NOT delete it.
            const w2 = new SurfaceManifestWriter({
                directory: dir,
                chromePid: 43210,
                sessionId: "sess-2",
            });
            w2.write({
                id: "chrome-win-1-tab-2",
                frame: { x: 100, y: 120, width: 1000, height: 700 },
                hitTestUrl: "http://127.0.0.1:45679/hit-test",
                token: "synthetic-token-2",
                sessionId: "sess-2",
                generation: 1,
                surfaceKind: "browser",
            });
            assert.equal(w1.clear(), false);
            assert.equal(existsSync(w2.filePath), true);
            assert.equal(w2.clear(), true);
            assert.equal(existsSync(w2.filePath), false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("Loopback hit-test server security and stale-hit denial", () => {
    it("denies unauthorized callers, browser origins, DNS rebinding, bad methods, oversized bodies, and stale generations", async () => {
        const token = "test-bearer-token-999";
        let active = {
            surfaceId: "chrome-win-1-tab-1",
            generation: 5,
            documentGeneration: 2,
            origin: "https://example.test",
            pathname: "/pricing",
            documentUrl: "https://example.test/pricing",
        };
        let mutateDuringDispatch = false;

        const server = new LoopbackHitTestServer({
            token,
            sessionId: "sess-sec",
            getActiveSurface: () => active,
            dispatchHitTest: async () => {
                if (mutateDuringDispatch) {
                    active = { ...active, generation: active.generation + 1 };
                }
                return {
                    ok: true,
                    hit: {
                        tag: "button",
                        selector: "#buy",
                        html: "<button value='secret'>RAW</button>",
                        documentUrl:
                            "https://user:pass@example.test/pricing?token=leak&page=1#frag",
                        frame: { x: 10, y: 20, width: 100, height: 40 },
                        frameCoordinateSpace: "surface",
                        surfaceKind: "browser",
                    },
                };
            },
        });
        const port = await server.start();
        try {
            const validBody = JSON.stringify({
                surfaceId: "chrome-win-1-tab-1",
                x: 200,
                y: 200,
                screenX: 200,
                screenY: 200,
                localX: 50,
                localY: 30,
            });
            const authHeaders = {
                Host: `127.0.0.1:${port}`,
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
            };

            // 1. Missing bearer -> 401
            assert.equal(
                (
                    await httpRequest({
                        port,
                        headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
                        body: validBody,
                    })
                ).status,
                401,
            );

            // 2. Wrong bearer -> 401
            assert.equal(
                (
                    await httpRequest({
                        port,
                        headers: { ...authHeaders, Authorization: "Bearer wrong-token" },
                        body: validBody,
                    })
                ).status,
                401,
            );

            // 3. Browser Origin header -> 403 (even with valid bearer)
            assert.equal(
                (
                    await httpRequest({
                        port,
                        headers: { ...authHeaders, Origin: "https://evil.example" },
                        body: validBody,
                    })
                ).status,
                403,
            );

            // 4. Sec-Fetch-Site header -> 403
            assert.equal(
                (
                    await httpRequest({
                        port,
                        headers: { ...authHeaders, "Sec-Fetch-Site": "cross-site" },
                        body: validBody,
                    })
                ).status,
                403,
            );

            // 5. Wrong Host header (DNS rebinding) -> 403
            assert.equal(
                (
                    await httpRequest({
                        port,
                        headers: { ...authHeaders, Host: `evil.test:${port}` },
                        body: validBody,
                    })
                ).status,
                403,
            );

            // 6. GET method -> 405
            assert.equal(
                (await httpRequest({ port, method: "GET", headers: authHeaders })).status,
                405,
            );

            // 7. Unknown path or query string -> 404
            assert.equal(
                (
                    await httpRequest({
                        port,
                        path: "/hit-test?debug=1",
                        headers: authHeaders,
                        body: validBody,
                    })
                ).status,
                404,
            );

            // 8. Oversized body (>4 KiB) -> 413
            assert.equal(
                (
                    await httpRequest({
                        port,
                        headers: authHeaders,
                        body: "x".repeat(5000),
                    })
                ).status,
                413,
            );

            // 9. Stale surfaceId -> 409
            assert.equal(
                (
                    await httpRequest({
                        port,
                        headers: authHeaders,
                        body: JSON.stringify({
                            surfaceId: "chrome-win-9-tab-9",
                            x: 10,
                            y: 10,
                            localX: 10,
                            localY: 10,
                        }),
                    })
                ).status,
                409,
            );

            // 10. Valid authorized hit strips raw html and strips query/fragment/userinfo
            const okRes = await httpRequest({ port, headers: authHeaders, body: validBody });
            assert.equal(okRes.status, 200);
            const hit = JSON.parse(okRes.body);
            assert.equal(hit.tag, "button");
            assert.equal(hit.html, undefined);
            assert.equal(hit.documentUrl, "https://example.test/pricing");
            assert.equal(hit.sessionId, "sess-sec");
            assert.equal(hit.generation, 5);
            assert.equal(hit.documentGeneration, 2);

            // 11. In-flight generation change invalidates response -> 409
            mutateDuringDispatch = true;
            const staleRes = await httpRequest({ port, headers: authHeaders, body: validBody });
            assert.equal(staleRes.status, 409);
        } finally {
            await server.stop();
        }
    });

    it("rejects cross-origin hit responses in defense-in-depth sanitizer", () => {
        const result = sanitizeCompanionHit(
            {
                tag: "button",
                documentUrl: "https://other.test/pricing",
                frame: { x: 1, y: 1, width: 50, height: 20 },
                frameCoordinateSpace: "surface",
                surfaceKind: "browser",
            },
            "sess-1",
            {
                surfaceId: "chrome-win-1-tab-1",
                generation: 1,
                documentGeneration: 1,
                origin: "https://example.test",
                pathname: "/pricing",
                documentUrl: "https://example.test/pricing",
            },
        );
        assert.equal(result, null);
    });
});

describe("Native companion stdio round-trip and clean teardown", () => {
    it("publishes manifest, proxies hit tests, and removes manifest on EOF", async () => {
        const surfacesDir = mkdtempSync(join(tmpdir(), "annotator-chrome-host-"));
        const extToHost = new PassThrough();
        const hostToExt = new PassThrough();
        const host = new NativeCompanionHost({
            stdin: extToHost,
            stdout: hostToExt,
            surfacesDir,
            chromePid: 54321,
            windowIdResolver: async () => 9001,
        });

        const hostMessages = [];
        attachNativeReader(hostToExt, {
            onMessage: (msg) => {
                hostMessages.push(msg);
                if (msg.type === "hit_test_request") {
                    writeNativeMessage(extToHost, {
                        type: "hit_test_response",
                        requestId: msg.requestId,
                        ok: true,
                        hit: {
                            tag: "button",
                            selector: "#cta",
                            documentUrl: "https://example.test/demo",
                            frame: { x: 20, y: 30, width: 120, height: 36 },
                            frameCoordinateSpace: "surface",
                            surfaceKind: "browser",
                        },
                    });
                }
            },
            onError: () => {},
            onEnd: () => {},
        });

        try {
            await host.start();
            assert.equal(hostMessages[0].type, "ready");
            assert.equal(hostMessages[0].chromePid, 54321);
            assert.equal("token" in hostMessages[0], false, "Bearer token must never be sent to extension");

            writeNativeMessage(extToHost, {
                type: "surface_update",
                active: true,
                surface: {
                    surfaceId: "chrome-win-1-tab-2",
                    generation: 1,
                    documentGeneration: 1,
                    chromeWindowId: 1,
                    tabId: 2,
                    origin: "https://example.test",
                    pathname: "/demo",
                    documentUrl: "https://example.test/demo",
                    label: "Chrome",
                    windowBounds: { x: 0, y: 25, width: 1200, height: 800 },
                    frame: { x: 0, y: 113, width: 1200, height: 712 },
                    zoom: 1,
                },
            });

            await new Promise((r) => setTimeout(r, 30));
            assert.equal(existsSync(host.manifestPath), true);
            const manifest = JSON.parse(readFileSync(host.manifestPath, "utf8"));
            assert.equal(manifest.surfaces[0].windowId, 9001);

            const url = new URL(manifest.surfaces[0].hitTestUrl);
            const res = await httpRequest({
                port: Number(url.port),
                headers: {
                    Host: url.host,
                    Authorization: `Bearer ${manifest.surfaces[0].token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    surfaceId: "chrome-win-1-tab-2",
                    x: 40,
                    y: 150,
                    screenX: 40,
                    screenY: 150,
                    localX: 40,
                    localY: 37,
                }),
            });
            assert.equal(res.status, 200);
            const hit = JSON.parse(res.body);
            assert.equal(hit.selector, "#cta");
            assert.equal(hit.sessionId, host.sessionId);
            assert.equal(hit.generation, 1);

            extToHost.end();
            await new Promise((r) => setTimeout(r, 30));
            assert.equal(existsSync(host.manifestPath), false);
        } finally {
            await host.stop();
            rmSync(surfacesDir, { recursive: true, force: true });
        }
    });

    it("preserves 409 ambiguous_viewport and clears manifest when hit_test_response and surface_update(active:false) coalesce in one chunk", async () => {
        const surfacesDir = mkdtempSync(join(tmpdir(), "annotator-chrome-coalesce-"));
        const extToHost = new PassThrough();
        const hostToExt = new PassThrough();
        const host = new NativeCompanionHost({
            stdin: extToHost,
            stdout: hostToExt,
            surfacesDir,
            chromePid: 54322,
            windowIdResolver: async () => 9002,
        });

        try {
            attachNativeReader(hostToExt, {
                onMessage: (msg) => {
                    if (msg.type === "hit_test_request") {
                        // Deliver both frames in a single Buffer write to force synchronous coalescing
                        // before server.ts's post-await microtask checks activeAfter.
                        const coalesced = Buffer.concat([
                            encodeNativeMessage({
                                type: "hit_test_response",
                                requestId: msg.requestId,
                                ok: false,
                                reason: "ambiguous_viewport",
                            }),
                            encodeNativeMessage({
                                type: "surface_update",
                                active: false,
                                reason: "ambiguous_viewport",
                            }),
                        ]);
                        extToHost.write(coalesced);
                    }
                },
                onError: (e) => assert.fail(e.message),
                onEnd: () => {},
            });

            await host.start();
            writeNativeMessage(extToHost, {
                type: "surface_update",
                active: true,
                surface: {
                    surfaceId: "chrome-win-1-tab-2",
                    generation: 1,
                    documentGeneration: 1,
                    chromeWindowId: 1,
                    tabId: 2,
                    origin: "https://example.test",
                    pathname: "/demo",
                    documentUrl: "https://example.test/demo",
                    label: "Chrome",
                    windowBounds: { x: 0, y: 25, width: 1200, height: 800 },
                    frame: { x: 0, y: 113, width: 1200, height: 712 },
                    zoom: 1,
                },
            });

            await new Promise((r) => setTimeout(r, 30));
            assert.equal(existsSync(host.manifestPath), true);
            const manifest = JSON.parse(readFileSync(host.manifestPath, "utf8"));
            const url = new URL(manifest.surfaces[0].hitTestUrl);

            const res = await httpRequest({
                port: Number(url.port),
                headers: {
                    Host: url.host,
                    Authorization: `Bearer ${manifest.surfaces[0].token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    surfaceId: "chrome-win-1-tab-2",
                    x: 40,
                    y: 150,
                    screenX: 40,
                    screenY: 150,
                    localX: 40,
                    localY: 37,
                }),
            });
            assert.equal(res.status, 409);
            assert.equal(JSON.parse(res.body).error, "ambiguous_viewport");
            assert.equal(
                existsSync(host.manifestPath),
                false,
                "Coalesced surface_update(active:false) must still clear the manifest",
            );
        } finally {
            await host.stop();
            rmSync(surfacesDir, { recursive: true, force: true });
        }
    });
});

describe("Install, status, uninstall, and versioned packaging", () => {
    it("installs from versioned package, locks allowed_origins, and uninstalls without touching non-Chrome surfaces", () => {
        const tempRoot = mkdtempSync(join(tmpdir(), "annotator-chrome-install-"));
        const installDir = join(tempRoot, "chrome-bridge");
        const manifestDir = join(tempRoot, "NativeMessagingHosts");
        const surfacesDir = join(tempRoot, "surfaces");
        try {
            const pkgVersion = JSON.parse(
                readFileSync(join(chromeAppDir, "package.json"), "utf8"),
            ).version;
            const versionedDir = join(
                chromeAppDir,
                "dist",
                "packages",
                `annotator-chrome-v${pkgVersion}`,
            );
            assert.equal(existsSync(join(versionedDir, "package-meta.json")), true);

            const installed = installBridge({
                sourceDir: versionedDir,
                installDir,
                manifestDir,
                surfacesDir,
            });
            assert.match(installed.extensionId, /^[a-p]{32}$/);
            assert.equal(
                installed.extensionId,
                computeExtensionIdFromPath(installed.extensionPath),
            );
            assert.equal(statSync(installed.launcherPath).mode & 0o111, 0o111);

            const nativeManifest = JSON.parse(readFileSync(installed.manifestPath, "utf8"));
            assert.deepEqual(nativeManifest.allowed_origins, [
                `chrome-extension://${installed.extensionId}/`,
            ]);
            assert.equal(nativeManifest.path, installed.launcherPath);

            // Seed one Chrome surface and one non-Chrome surface.
            new SurfaceManifestWriter({
                directory: surfacesDir,
                chromePid: 11111,
                sessionId: "s-chrome",
            }).write({
                id: "chrome-win-1-tab-1",
                frame: { x: 0, y: 0, width: 400, height: 300 },
                hitTestUrl: "http://127.0.0.1:40000/hit-test",
                token: "super-secret-do-not-print",
                sessionId: "s-chrome",
                generation: 1,
                surfaceKind: "browser",
            });
            const nonChromePath = join(surfacesDir, "22222.json");
            writeFileSync(
                nonChromePath,
                JSON.stringify({
                    pid: 22222,
                    surfaces: [
                        {
                            id: "electron-panel-1",
                            frame: { x: 0, y: 0, width: 400, height: 300 },
                            hitTestUrl: "http://127.0.0.1:40001/hit-test",
                            token: "other",
                        },
                    ],
                }),
            );

            const status = readBridgeStatus({ manifestDir, surfacesDir });
            assert.equal(status.installed, true);
            assert.equal(status.activeChromeSurfaces.length, 1);
            assert.equal(JSON.stringify(status).includes("super-secret"), false);

            const removed = uninstallBridge({ installDir, manifestDir, surfacesDir });
            assert.equal(removed.removedManifest, true);
            assert.equal(removed.removedInstallDir, true);
            assert.equal(removed.removedSurfaceFiles.length, 1);
            assert.equal(existsSync(nonChromePath), true, "Must preserve non-Chrome surfaces");
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it("resolves stable upgrade-resilient Node paths, survives original version removal, resists shell injection, and ignores untrusted PATH", async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), "annotator-chrome-upgrade-"));
        const realNode = process.execPath;
        try {
            // 1. Simulate Homebrew Cellar layout + Vite+ js_runtime layout.
            const cellarV1 = join(tempRoot, "Cellar", "node", "24.1.0", "bin");
            const cellarV2 = join(tempRoot, "Cellar", "node", "24.2.0", "bin");
            const stableBin = join(tempRoot, "bin");
            mkdirSync(cellarV1, { recursive: true });
            mkdirSync(cellarV2, { recursive: true });
            mkdirSync(stableBin, { recursive: true });
            symlinkSync(realNode, join(cellarV1, "node"));
            symlinkSync(realNode, join(cellarV2, "node"));
            symlinkSync(join(cellarV1, "node"), join(stableBin, "node"));

            const viteRuntimeV1 = join(tempRoot, ".vite-plus", "js_runtime", "node", "24.22.1", "bin");
            const viteStableBin = join(tempRoot, ".vite-plus", "bin");
            mkdirSync(viteRuntimeV1, { recursive: true });
            mkdirSync(viteStableBin, { recursive: true });
            symlinkSync(realNode, join(viteRuntimeV1, "node"));
            symlinkSync(realNode, join(viteStableBin, "node"));

            assert.equal(
                resolveStableNodePath(join(cellarV1, "node")),
                join(stableBin, "node"),
            );
            assert.equal(
                resolveStableNodePath(join(viteRuntimeV1, "node")),
                join(viteStableBin, "node"),
            );

            // Install into a path containing spaces, single quotes, and shell metacharacters.
            const markerFile = join(tempRoot, "pwned");
            const trickyInstallDir = join(
                tempRoot,
                `bridge 'dir' $(touch ${markerFile})`,
            );
            const manifestDir = join(tempRoot, "NativeMessagingHosts");
            const surfacesDir = join(tempRoot, "surfaces");

            // Also seed a fake Node 18 candidate to verify version check skips <22 cleanly.
            const oldNodePath = join(tempRoot, "old-node-18");
            writeFileSync(oldNodePath, "#!/bin/sh\nprintf '18\\n'\n", { mode: 0o755 });
            chmodSync(oldNodePath, 0o755);

            const installed = installBridge({
                sourceDir: join(chromeAppDir, "dist"),
                installDir: trickyInstallDir,
                manifestDir,
                surfacesDir,
                nodePath: join(cellarV1, "node"),
                fallbackNodePaths: [oldNodePath, join(viteStableBin, "node")],
            });

            const launcherText = readFileSync(installed.launcherPath, "utf8");
            assert.equal(
                launcherText.includes("24.1.0"),
                false,
                "Launcher must not hardcode version-specific Cellar path",
            );
            assert.equal(
                launcherText.includes(join(stableBin, "node")),
                true,
                "Launcher must record stable symlink path",
            );

            // Simulate routine Node upgrade: repoint stable bin/node -> 24.2.0 and DELETE 24.1.0!
            unlinkSync(join(stableBin, "node"));
            symlinkSync(join(cellarV2, "node"), join(stableBin, "node"));
            rmSync(join(tempRoot, "Cellar", "node", "24.1.0"), { recursive: true, force: true });
            assert.equal(existsSync(join(cellarV1, "node")), false);

            // Create a poisoned PATH directory with a malicious `node` binary to prove PATH is ignored.
            const poisonedPathDir = join(tempRoot, "evil-path");
            mkdirSync(poisonedPathDir, { recursive: true });
            writeFileSync(
                join(poisonedPathDir, "node"),
                `#!/bin/sh\ntouch '${markerFile}'\nexit 99\n`,
                { mode: 0o755 },
            );
            chmodSync(join(poisonedPathDir, "node"), 0o755);

            const runLauncherCheck = (extraEnv = {}) =>
                new Promise((resolvePromise, rejectPromise) => {
                    const child = spawn(installed.launcherPath, [], {
                        stdio: ["pipe", "pipe", "pipe"],
                        env: {
                            HOME: tempRoot,
                            PATH: `${poisonedPathDir}:/usr/bin:/bin`,
                            ANNOTATOR_CHROME_PID: "55111",
                            ANNOTATOR_DISABLE_CGWINDOW_LOOKUP: "1",
                            ...extraEnv,
                        },
                    });
                    let gotReady = null;
                    attachNativeReader(child.stdout, {
                        onMessage: (msg) => {
                            if (msg.type === "ready") {
                                gotReady = msg;
                                child.stdin.end();
                            }
                        },
                        onError: rejectPromise,
                        onEnd: () => {},
                    });
                    let stderr = "";
                    child.stderr.on("data", (d) => {
                        stderr += d.toString("utf8");
                    });
                    child.on("exit", (code) => {
                        resolvePromise({ code, gotReady, stderr });
                    });
                });

            // Run 1: Original 24.1.0 deleted, upgraded 24.2.0 behind stable bin/node works!
            const r1 = await runLauncherCheck();
            assert.equal(r1.code, 0, `Expected clean exit, stderr: ${r1.stderr}`);
            assert.equal(r1.gotReady?.type, "ready");
            assert.equal(existsSync(markerFile), false, "Must not execute shell injection or poisoned PATH node");

            // Run 2: Even if stable bin/node is also removed, skips oldNode18 and falls back to viteStableBin!
            unlinkSync(join(stableBin, "node"));
            const r2 = await runLauncherCheck();
            assert.equal(r2.code, 0, `Expected fallback exit 0, stderr: ${r2.stderr}`);
            assert.equal(r2.gotReady?.type, "ready");
            assert.equal(existsSync(markerFile), false);

            // Extension ID stays stable and uninstall cleans up completely.
            const idBeforeUninstall = computeExtensionIdFromPath(installed.extensionPath);
            assert.equal(idBeforeUninstall, installed.extensionId);
            const removed = uninstallBridge({
                installDir: trickyInstallDir,
                manifestDir,
                surfacesDir,
            });
            assert.equal(removed.removedManifest, true);
            assert.equal(removed.removedInstallDir, true);

            // buildTrustedNodeCandidates excludes control chars and relative paths.
            const cands = buildTrustedNodeCandidates({
                nodePath: "/opt/homebrew/bin/node",
                fallbackNodePaths: ["relative/node", "/tmp/bad\nnode"],
                home: "/Users/test",
            });
            assert.equal(cands.includes("relative/node"), false);
            assert.equal(cands.some((c) => c.includes("\n")), false);
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });
});

describe("Self-contained probe bundle integrity", () => {
    it("exports a zero-free-variable runDomHitTest function for executeScript", async () => {
        const { runDomHitTest } = await import("../../dist/probe-runner.mjs");
        assert.equal(typeof runDomHitTest, "function");
        const reconstructed = new Function(`return (${runDomHitTest.toString()})`)();
        assert.equal(typeof reconstructed, "function");

        // Verify least-privilege MV3 manifest invariants.
        const manifest = JSON.parse(
            readFileSync(join(chromeAppDir, "dist", "extension", "manifest.json"), "utf8"),
        );
        assert.equal(manifest.manifest_version, 3);
        assert.equal(manifest.incognito, "not_allowed");
        assert.equal(manifest.host_permissions, undefined);
        assert.equal(manifest.content_scripts, undefined);
        assert.equal(manifest.externally_connectable, undefined);
        assert.equal(manifest.web_accessible_resources, undefined);
        assert.equal(manifest.permissions.includes("tabs"), false);
        assert.deepEqual(manifest.optional_host_permissions, ["http://*/*", "https://*/*"]);
    });
});
