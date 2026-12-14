import assert from "node:assert/strict";
import {
    cpSync,
    existsSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "../../../../packages/annotator/node_modules/playwright/index.mjs";
import {
    computeExtensionIdFromPath,
    installBridge,
} from "../../dist/companion/cli.mjs";

function resolveChromiumExecutable() {
    if (process.env.CHROME_EXECUTABLE_PATH && existsSync(process.env.CHROME_EXECUTABLE_PATH)) {
        return process.env.CHROME_EXECUTABLE_PATH;
    }
    const defaultExe = chromium.executablePath();
    if (defaultExe && existsSync(defaultExe)) return defaultExe;

    const cacheDirs = [
        join(homedir(), "Library", "Caches", "ms-playwright"),
        join(homedir(), ".cache", "ms-playwright"),
    ];
    for (const cacheDir of cacheDirs) {
        if (!existsSync(cacheDir)) continue;
        const dirs = readdirSync(cacheDir)
            .filter((name) => /^chromium-\d+$/.test(name))
            .sort()
            .reverse();
        for (const dir of dirs) {
            const candidates = [
                join(
                    cacheDir,
                    dir,
                    "chrome-mac-arm64",
                    "Google Chrome for Testing.app",
                    "Contents",
                    "MacOS",
                    "Google Chrome for Testing",
                ),
                join(
                    cacheDir,
                    dir,
                    "chrome-mac",
                    "Chromium.app",
                    "Contents",
                    "MacOS",
                    "Chromium",
                ),
                join(cacheDir, dir, "chrome-linux", "chrome"),
                join(cacheDir, dir, "chrome-linux64", "chrome"),
            ];
            for (const candidate of candidates) {
                if (existsSync(candidate)) return candidate;
            }
        }
    }
    throw new Error(
        "No full Chrome for Testing / Chromium binary found. Run `bunx playwright install chromium` or set CHROME_EXECUTABLE_PATH.",
    );
}

const chromeAppDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const repoRoot = resolve(chromeAppDir, "..", "..");
const webAnchorBundle = readFileSync(
    join(repoRoot, "packages", "annotator", "dist", "web-anchor.js"),
    "utf8",
);

function startSyntheticServer(routes) {
    return new Promise((resolvePromise, reject) => {
        const server = http.createServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            const handler = routes[url.pathname];
            if (!handler) {
                res.writeHead(404, { "Content-Type": "text/plain" });
                res.end("not found");
                return;
            }
            const html = typeof handler === "function" ? handler(url) : handler;
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(html);
        });
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            resolvePromise({
                port: addr.port,
                origin: `http://127.0.0.1:${addr.port}`,
                close: () => new Promise((r) => server.close(() => r())),
            });
        });
    });
}

function httpPostRaw({ url, method = "POST", headers = {}, body = "" }) {
    const parsed = new URL(url);
    return new Promise((resolvePromise, reject) => {
        const req = http.request(
            {
                host: parsed.hostname,
                port: Number(parsed.port),
                path: `${parsed.pathname}${parsed.search}`,
                method,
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

function readChromeSurfaceManifest(surfacesDir) {
    if (!existsSync(surfacesDir)) return null;
    const files = readdirSync(surfacesDir).filter((f) => /^\d+\.json$/.test(f));
    if (files.length === 0) return null;
    const filePath = join(surfacesDir, files[0]);
    const st = statSync(filePath);
    const data = JSON.parse(readFileSync(filePath, "utf8"));
    return { filePath, mode: st.mode & 0o777, data };
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 50, label = "condition" } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await predicate();
        if (value) return value;
        await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timed out waiting for ${label}`);
}

const pricingHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Synthetic Pricing</title>
<style>
  html, body { margin: 0; padding: 0; height: 2200px; width: 1400px; font-family: sans-serif; }
  #spacer { height: 0px; }
  #layout { display: flex; flex-direction: column; align-items: flex-start; padding: 20px; gap: 16px; }
  #buy-plan { width: 200px; height: 40px; border: 0; background: #111; color: #fff; }
  #card { width: 220px; height: 60px; }
  #embed-frame { width: 260px; height: 80px; border: 2px solid #999; }
  #pw, #notes, #draft { width: 200px; height: 32px; display: block; }
</style>
</head>
<body>
  <div id="spacer"></div>
  <main id="layout">
    <button id="buy-plan" data-testid="buy-cta" class="btn primary">Buy Pro Plan</button>
    <div id="card"></div>
    <iframe id="embed-frame" src="/embed"></iframe>
    <form id="secret-form">
      <input id="pw" type="password" value="TOP_SECRET_PW" />
      <textarea id="notes">PRIVATE_NOTE_VALUE</textarea>
      <div id="draft" contenteditable="true">SECRET_DRAFT_CONTENT</div>
    </form>
  </main>
  <script>
    const host = document.getElementById("card");
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = '<button id="shadow-cta" style="width:180px;height:40px">Shadow Action</button>';
  </script>
</body>
</html>`;

const embedHtml = `<!doctype html>
<html>
<body style="margin:0;padding:10px">
  <button id="frame-btn" style="width:140px;height:36px">Inside Frame</button>
</body>
</html>`;

const checkoutHtml = `<!doctype html>
<html>
<body style="margin:0;padding:24px">
  <button id="place-order" style="width:200px;height:44px">Place Order</button>
</body>
</html>`;

const privateBankHtml = `<!doctype html>
<html>
<body style="margin:0;padding:24px">
  <div id="account-balance">$999,999 SECRET ACCOUNT</div>
</body>
</html>`;

async function run() {
    const tempRoot = mkdtempSync(join(tmpdir(), "annotator-chrome-e2e-"));
    const tempHome = join(tempRoot, "home");
    const userDataDir = join(tempRoot, "chrome-profile");
    const installDir = join(tempRoot, "chrome-bridge");
    const manifestDir = join(userDataDir, "NativeMessagingHosts");
    const linuxManifestDir = join(tempHome, ".config", "chromium", "NativeMessagingHosts");
    const surfacesDir = join(tempRoot, "surfaces");

    const allowedServer = await startSyntheticServer({
        "/pricing": pricingHtml,
        "/pricing/details": pricingHtml,
        "/embed": embedHtml,
        "/checkout": checkoutHtml,
    });
    const ungrantedServer = await startSyntheticServer({
        "/private-bank": privateBankHtml,
    });

    let context = null;
    try {
        const installed = installBridge({
            sourceDir: join(chromeAppDir, "dist"),
            installDir,
            manifestDir,
            surfacesDir,
        });
        if (process.platform === "linux") {
            installBridge({
                sourceDir: join(chromeAppDir, "dist"),
                installDir,
                manifestDir: linuxManifestDir,
                extensionPath: installed.extensionPath,
                surfacesDir,
            });
        }

        // Verify computed extension ID matches the actual ID Chromium assigns for the unpacked path.
        const launchArgs = [
            "--headless=new",
            `--disable-extensions-except=${installed.extensionPath}`,
            `--load-extension=${installed.extensionPath}`,
            "--no-first-run",
            "--no-default-browser-check",
        ];

        const launchEnv =
            process.platform === "linux"
                ? { ...process.env, HOME: tempHome, XDG_CONFIG_HOME: join(tempHome, ".config") }
                : process.env;

        const executablePath = resolveChromiumExecutable();
        const launchIsolated = () =>
            chromium.launchPersistentContext(userDataDir, {
                executablePath,
                headless: false, // Driven by --headless=new so MV3 extensions & Native Messaging run without stealing desktop focus.
                viewport: { width: 1000, height: 700 },
                env: launchEnv,
                args: launchArgs,
            });

        // Phase 1: Default opt-in check (ZERO sites granted yet).
        context = await launchIsolated();
        let [sw] = context.serviceWorkers();
        if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 10_000 });

        const actualExtId = await sw.evaluate(() => chrome.runtime.id);
        assert.equal(
            actualExtId,
            installed.extensionId,
            "Chromium unpacked extension ID must match GenerateIdForPath",
        );
        assert.equal(actualExtId, computeExtensionIdFromPath(installed.extensionPath));

        const page = context.pages()[0] ?? (await context.newPage());
        const mainWindowKeysBefore = await page.evaluate(() => Object.getOwnPropertyNames(window).sort());
        await page.goto(
            `${allowedServer.origin}/pricing?token=supersecret&code=oauth123&page=2#private-hash`,
            { waitUntil: "networkidle" },
        );
        await new Promise((r) => setTimeout(r, 300));

        // Before opt-in: ZERO surface manifest written (standalone macOS Accessibility fallback preserved).
        assert.equal(
            readChromeSurfaceManifest(surfacesDir),
            null,
            "Must not write surface manifest before explicit site opt-in",
        );

        // Verify zero ambient bridge globals on the page MAIN world.
        const hasAmbientBridge = await page.evaluate(() => {
            const suspicious = Object.getOwnPropertyNames(window).filter((k) =>
                /annotator|chromeBridge|surfaceHit/i.test(k),
            );
            return suspicious;
        });
        assert.deepEqual(hasAmbientBridge, [], "No ambient page bridge globals may exist");

        // Close Phase 1 profile (shipped least-privilege extension verified verbatim).
        await context.close();
        context = null;

        // Phase 2: Simulate the user clicking "Allow" on Chrome's native site-access prompt for ONLY
        // `http://127.0.0.1/*` inside a temporary isolated copy of the built extension (never modifying dist/).
        // Keep `http://localhost:<portB>` completely ungranted by Chrome AND `http://127.0.0.1:<portB>`
        // absent from the extension's per-origin allowlist so both layers are verified!
        const grantedExtDir = join(tempRoot, "granted-extension-copy");
        cpSync(installed.extensionPath, grantedExtDir, { recursive: true });
        const copyManifestPath = join(grantedExtDir, "manifest.json");
        const copyManifest = JSON.parse(readFileSync(copyManifestPath, "utf8"));
        copyManifest.host_permissions = ["http://127.0.0.1/*"];
        writeFileSync(copyManifestPath, `${JSON.stringify(copyManifest, null, 2)}\n`);

        const userDataDir2 = join(tempRoot, "chrome-profile-granted");
        const manifestDir2 = join(userDataDir2, "NativeMessagingHosts");
        const installed2 = installBridge({
            sourceDir: join(chromeAppDir, "dist"),
            installDir: join(tempRoot, "chrome-bridge-granted"),
            manifestDir: manifestDir2,
            extensionPath: grantedExtDir,
            surfacesDir,
        });
        if (process.platform === "linux") {
            installBridge({
                sourceDir: join(chromeAppDir, "dist"),
                installDir: join(tempRoot, "chrome-bridge-granted"),
                manifestDir: linuxManifestDir,
                extensionPath: grantedExtDir,
                surfacesDir,
            });
        }

        context = await chromium.launchPersistentContext(userDataDir2, {
            executablePath,
            headless: false,
            viewport: { width: 1000, height: 700 },
            env: launchEnv,
            args: [
                "--headless=new",
                `--disable-extensions-except=${installed2.extensionPath}`,
                `--load-extension=${installed2.extensionPath}`,
                "--no-first-run",
                "--no-default-browser-check",
            ],
        });
        [sw] = context.serviceWorkers();
        if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 10_000 });
        const grantedExtId = await sw.evaluate(() => chrome.runtime.id);
        assert.equal(grantedExtId, installed2.extensionId);

        const grantedCheck = await sw.evaluate(async () => ({
            ok: await chrome.permissions.contains({ origins: ["http://127.0.0.1/*"] }),
            bad: await chrome.permissions.contains({ origins: ["http://localhost/*"] }),
        }));
        assert.deepEqual(grantedCheck, { ok: true, bad: false });

        const allowedPage = context.pages()[0] ?? (await context.newPage());
        await allowedPage.goto(
            `${allowedServer.origin}/pricing?token=supersecret&code=oauth123&page=2#private-hash`,
            { waitUntil: "networkidle" },
        );

        // Even with host permission present, ZERO surface manifest exists until the user explicitly opts in via popup!
        await new Promise((r) => setTimeout(r, 250));
        assert.equal(
            readChromeSurfaceManifest(surfacesDir),
            null,
            "Must require explicit per-origin opt-in even when host permission exists",
        );

        // Opt-in via the extension's popup control path (popup.html -> background.ts) for ONLY allowedServer.origin.
        const popupPage = await context.newPage();
        await popupPage.goto(`chrome-extension://${grantedExtId}/popup.html`);
        const allowResult = await popupPage.evaluate(async (origin) => {
            return await chrome.runtime.sendMessage({ type: "popup_allow_origin", origin });
        }, allowedServer.origin);
        assert.equal(allowResult.ok, true);
        await popupPage.close();

        await allowedPage.bringToFront();

        // Wait for the REAL Native Messaging companion to start and publish the 0600 surface manifest!
        const published = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                return m && m.data.surfaces.length === 1 ? m : null;
            },
            { label: "native companion surface manifest" },
        );
        assert.equal(published.mode, 0o600, "Surface manifest must be mode 0600");
        const surface = published.data.surfaces[0];
        assert.ok(published.data.pid > 0);
        assert.equal(surface.surfaceKind, "browser");
        assert.ok(surface.sessionId && surface.sessionId.length > 8);
        assert.ok(surface.generation >= 1);
        assert.match(surface.hitTestUrl, /^http:\/\/127\.0\.0\.1:\d+\/hit-test$/);

        const postHit = async (localX, localY, overrideSurface = surface) => {
            const url = new URL(overrideSurface.hitTestUrl);
            return await httpPostRaw({
                url: overrideSurface.hitTestUrl,
                headers: {
                    Host: url.host,
                    Authorization: `Bearer ${overrideSurface.token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    surfaceId: overrideSurface.id,
                    x: overrideSurface.frame.x + localX,
                    y: overrideSurface.frame.y + localY,
                    screenX: overrideSurface.frame.x + localX,
                    screenY: overrideSurface.frame.y + localY,
                    localX,
                    localY,
                }),
            });
        };

        // Phase 3: Hit #buy-plan at exact fractional coordinates (fx = 0.25, fy = 0.75).
        const buyBox = await allowedPage.locator("#buy-plan").boundingBox();
        assert.ok(buyBox);
        const clickX = buyBox.x + buyBox.width * 0.25;
        const clickY = buyBox.y + buyBox.height * 0.75;
        const startedAt = Date.now();
        const buyRes = await postHit(clickX, clickY);
        const latencyMs = Date.now() - startedAt;
        assert.equal(buyRes.status, 200, `Expected 200 hit, got ${buyRes.status}: ${buyRes.body}`);
        const buyHit = JSON.parse(buyRes.body);

        assert.equal(buyHit.tag, "button");
        assert.equal(buyHit.selector, "#buy-plan");
        assert.equal(buyHit.a11yId, "buy-cta");
        assert.equal(buyHit.text, "Buy Pro Plan");
        assert.equal(buyHit.html, undefined, "No raw HTML may leave Chrome");
        assert.equal(
            buyHit.documentUrl,
            `${allowedServer.origin}/pricing`,
            "Query parameters and fragments must be stripped",
        );
        assert.equal(buyHit.sessionId, surface.sessionId);
        assert.equal(buyHit.generation, surface.generation);
        assert.equal(buyHit.frameCoordinateSpace, "surface");

        // Verify 8A2 webAnchor v1 contract & exact fractional coordinates.
        const anchor = buyHit.webAnchor;
        assert.ok(anchor);
        assert.equal(anchor.version, 1);
        assert.equal(anchor.pathname, "/pricing");
        assert.equal(anchor.selector, "#buy-plan");
        assert.equal(anchor.fx, 0.25);
        assert.equal(anchor.fy, 0.75);
        assert.deepEqual(anchor.connAnchor, {
            v: 1,
            selector: "#buy-plan",
            fx: 0.25,
            fy: 0.75,
        });

        // Phase 4: Shadow DOM hit (#card >>> #shadow-cta).
        const shadowPoint = await allowedPage.evaluate(() => {
            const btn = document.getElementById("card").shadowRoot.getElementById("shadow-cta");
            const r = btn.getBoundingClientRect();
            return { x: r.x + r.width * 0.5, y: r.y + r.height * 0.5 };
        });
        const shadowRes = await postHit(shadowPoint.x, shadowPoint.y);
        assert.equal(shadowRes.status, 200);
        const shadowHit = JSON.parse(shadowRes.body);
        assert.deepEqual(shadowHit.webAnchor.shadowPath, ["#card"]);
        assert.equal(shadowHit.webAnchor.selector, "#shadow-cta");
        assert.equal(shadowHit.webAnchor.connAnchor.selector, "#card >>> #shadow-cta");

        // Phase 5: Same-origin iframe hit (#embed-frame -> #frame-btn).
        const framePoint = await allowedPage.evaluate(() => {
            const frame = document.getElementById("embed-frame");
            const fr = frame.getBoundingClientRect();
            const btn = frame.contentDocument.getElementById("frame-btn");
            const br = btn.getBoundingClientRect();
            return {
                x: fr.x + frame.clientLeft + br.x + br.width * 0.5,
                y: fr.y + frame.clientTop + br.y + br.height * 0.5,
            };
        });
        const frameRes = await postHit(framePoint.x, framePoint.y);
        assert.equal(frameRes.status, 200);
        const frameHit = JSON.parse(frameRes.body);
        assert.deepEqual(frameHit.webAnchor.framePath, ["#embed-frame"]);
        assert.equal(frameHit.webAnchor.selector, "#frame-btn");
        assert.equal(frameHit.webAnchor.connAnchor, undefined);

        // Phase 6: Form secret protection (password, textarea, contenteditable).
        for (const selector of ["#pw", "#notes", "#draft"]) {
            const box = await allowedPage.locator(selector).boundingBox();
            const secretRes = await postHit(box.x + 10, box.y + 10);
            assert.equal(secretRes.status, 200, selector);
            const rawText = secretRes.body;
            assert.equal(rawText.includes("TOP_SECRET_PW"), false, selector);
            assert.equal(rawText.includes("PRIVATE_NOTE_VALUE"), false, selector);
            assert.equal(rawText.includes("SECRET_DRAFT_CONTENT"), false, selector);
            const parsed = JSON.parse(rawText);
            assert.equal(parsed.text, undefined, `${selector} must omit text`);
            assert.equal(parsed.html, undefined, `${selector} must omit html`);
            assert.equal(parsed.webAnchor?.text, undefined, `${selector} anchor must omit text`);
        }

        // Confirm STILL zero ambient globals on MAIN world after all probes!
        const mainGlobalsAfter = await allowedPage.evaluate(() =>
            Object.getOwnPropertyNames(window).filter((k) =>
                /annotator|chromeBridge|surfaceHit/i.test(k),
            ),
        );
        assert.deepEqual(mainGlobalsAfter, []);

        // Phase 6b: Page zoom scaling (1.25x) keeps webAnchor in CSS px while SurfaceHit.frame scales to surface DIPs.
        const genBeforeZoom = surface.generation;
        await sw.evaluate(async () => {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            if (tab?.id !== undefined) await chrome.tabs.setZoom(tab.id, 1.25);
        });
        const zoomedManifest = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                return m && m.data.surfaces[0]?.generation > genBeforeZoom ? m : null;
            },
            { label: "manifest update after zoom change" },
        );
        const zoomedSurface = zoomedManifest.data.surfaces[0];
        const zoomedBox = await allowedPage.evaluate(() => {
            const r = document.getElementById("buy-plan").getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
        });
        const zoomedClickLocalX = (zoomedBox.x + zoomedBox.width * 0.5) * 1.25;
        const zoomedClickLocalY = (zoomedBox.y + zoomedBox.height * 0.5) * 1.25;
        const zoomedRes = await postHit(zoomedClickLocalX, zoomedClickLocalY, zoomedSurface);
        assert.equal(zoomedRes.status, 200);
        const zoomedHit = JSON.parse(zoomedRes.body);
        assert.equal(zoomedHit.selector, "#buy-plan");
        assert.ok(Math.abs(zoomedHit.webAnchor.boundingBox.width - zoomedBox.width) < 0.5);
        assert.ok(Math.abs(zoomedHit.frame.width - zoomedBox.width * 1.25) < 0.5);
        assert.ok(Math.abs(zoomedHit.webAnchor.fx - 0.5) < 0.02);
        assert.ok(Math.abs(zoomedHit.webAnchor.fy - 0.5) < 0.02);

        // Reset zoom to 1.0 before reflow phase.
        await sw.evaluate(async () => {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            if (tab?.id !== undefined) await chrome.tabs.setZoom(tab.id, 1.0);
        });
        await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                return m && m.data.surfaces[0]?.generation > zoomedSurface.generation ? m : null;
            },
            { label: "manifest update after zoom reset" },
        );

        // Phase 7: Reflow proof — mutate layout, resize viewport, scroll, and resolve the SAME captured webAnchor!
        await allowedPage.setViewportSize({ width: 780, height: 520 });
        const reflowResult = await allowedPage.evaluate(
            async ({ bundle, capturedAnchor }) => {
                document.getElementById("spacer").style.height = "340px";
                const layout = document.getElementById("layout");
                layout.style.paddingLeft = "180px";
                const btn = document.getElementById("buy-plan");
                btn.style.width = "320px";
                btn.style.height = "60px";
                window.scrollTo(0, 120);

                const blobUrl = URL.createObjectURL(
                    new Blob([bundle], { type: "text/javascript" }),
                );
                const { resolveWebAnchor } = await import(blobUrl);
                URL.revokeObjectURL(blobUrl);

                const resolved = resolveWebAnchor(capturedAnchor);
                const liveRect = btn.getBoundingClientRect();
                return {
                    quality: resolved.quality,
                    sameElement: resolved.quality === "exact" && resolved.element === btn,
                    resolvedX: resolved.x,
                    resolvedY: resolved.y,
                    expectedX: liveRect.x + capturedAnchor.fx * liveRect.width,
                    expectedY: liveRect.y + capturedAnchor.fy * liveRect.height,
                    movedDeltaY: Math.abs(liveRect.y - capturedAnchor.boundingBox.y),
                    movedDeltaX: Math.abs(liveRect.x - capturedAnchor.boundingBox.x),
                };
            },
            { bundle: webAnchorBundle, capturedAnchor: anchor },
        );
        assert.equal(reflowResult.quality, "exact");
        assert.equal(reflowResult.sameElement, true);
        assert.ok(reflowResult.movedDeltaY > 100, "Element must have reflowed vertically");
        assert.ok(reflowResult.movedDeltaX > 100, "Element must have reflowed horizontally");
        assert.ok(Math.abs(reflowResult.resolvedX - reflowResult.expectedX) < 0.01);
        assert.ok(Math.abs(reflowResult.resolvedY - reflowResult.expectedY) < 0.01);

        // Phase 8: Unauthorized caller denial against the LIVE companion!
        const liveManifest = await waitFor(() => readChromeSurfaceManifest(surfacesDir), {
            label: "refreshed manifest after resize",
        });
        const liveSurface = liveManifest.data.surfaces[0];
        const liveUrl = new URL(liveSurface.hitTestUrl);
        const samplePayload = JSON.stringify({
            surfaceId: liveSurface.id,
            x: liveSurface.frame.x + 20,
            y: liveSurface.frame.y + 20,
            localX: 20,
            localY: 20,
        });
        assert.equal(
            (
                await httpPostRaw({
                    url: liveSurface.hitTestUrl,
                    headers: { Host: liveUrl.host, "Content-Type": "application/json" },
                    body: samplePayload,
                })
            ).status,
            401,
        );
        assert.equal(
            (
                await httpPostRaw({
                    url: liveSurface.hitTestUrl,
                    headers: {
                        Host: liveUrl.host,
                        Authorization: "Bearer wrong",
                        "Content-Type": "application/json",
                    },
                    body: samplePayload,
                })
            ).status,
            401,
        );
        assert.equal(
            (
                await httpPostRaw({
                    url: liveSurface.hitTestUrl,
                    headers: {
                        Host: liveUrl.host,
                        Authorization: `Bearer ${liveSurface.token}`,
                        Origin: "https://evil.test",
                        "Content-Type": "application/json",
                    },
                    body: samplePayload,
                })
            ).status,
            403,
        );
        assert.equal(
            (
                await httpPostRaw({
                    url: liveSurface.hitTestUrl,
                    headers: {
                        Host: `evil.test:${liveUrl.port}`,
                        Authorization: `Bearer ${liveSurface.token}`,
                        "Content-Type": "application/json",
                    },
                    body: samplePayload,
                })
            ).status,
            403,
        );
        assert.equal(
            (
                await httpPostRaw({
                    url: liveSurface.hitTestUrl,
                    method: "GET",
                    headers: {
                        Host: liveUrl.host,
                        Authorization: `Bearer ${liveSurface.token}`,
                    },
                })
            ).status,
            405,
        );

        // Phase 9: Navigation invalidation (SPA pushState + full navigation).
        const genBeforeSpa = liveSurface.generation;
        await allowedPage.evaluate(() => {
            history.pushState({}, "", "/pricing/details?secret=999#frag");
        });
        const afterSpa = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                return m && m.data.surfaces[0]?.generation > genBeforeSpa ? m : null;
            },
            { label: "manifest generation bump after SPA pushState" },
        );
        const spaSurface = afterSpa.data.surfaces[0];
        assert.ok(spaSurface.generation > genBeforeSpa);

        const genBeforeFullNav = spaSurface.generation;
        await allowedPage.goto(`${allowedServer.origin}/checkout`, { waitUntil: "networkidle" });
        const afterFullNav = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                return m && m.data.surfaces[0]?.generation > genBeforeFullNav ? m : null;
            },
            { label: "manifest generation bump after full navigation" },
        );
        const checkoutSurface = afterFullNav.data.surfaces[0];
        assert.ok(checkoutSurface.generation > genBeforeFullNav);

        const orderBox = await allowedPage.locator("#place-order").boundingBox();
        const checkoutRes = await postHit(
            orderBox.x + orderBox.width / 2,
            orderBox.y + orderBox.height / 2,
            checkoutSurface,
        );
        assert.equal(checkoutRes.status, 200);
        const checkoutHit = JSON.parse(checkoutRes.body);
        assert.equal(checkoutHit.selector, "#place-order");
        assert.equal(checkoutHit.documentUrl, `${allowedServer.origin}/checkout`);
        assert.equal(checkoutHit.generation, checkoutSurface.generation);
        assert.ok(checkoutHit.documentGeneration > buyHit.documentGeneration);

        // Confirm a stale surfaceId against the live companion is rejected (409).
        const staleSurfaceRes = await postHit(20, 20, {
            ...checkoutSurface,
            id: "chrome-win-999-tab-999",
        });
        assert.equal(staleSurfaceRes.status, 409);

        // Phase 10: Unrelated / ungranted tab (different port on 127.0.0.1 AND ungranted host localhost) & unsupported page fallback.
        const bankPage = await context.newPage();
        await bankPage.goto(`${ungrantedServer.origin}/private-bank`, { waitUntil: "networkidle" });
        await bankPage.bringToFront();
        await waitFor(() => readChromeSurfaceManifest(surfacesDir) === null, {
            label: "manifest cleared on unallowed port origin",
        });

        await bankPage.goto(`http://localhost:${ungrantedServer.port}/private-bank`, {
            waitUntil: "networkidle",
        });
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(readChromeSurfaceManifest(surfacesDir), null);

        await bankPage.goto("about:blank");
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(readChromeSurfaceManifest(surfacesDir), null);
        await bankPage.close();

        // Switch back to allowed tab -> manifest returns with fresh higher generation.
        await allowedPage.bringToFront();
        const restored = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                return m && m.data.surfaces[0]?.generation > checkoutSurface.generation ? m : null;
            },
            { label: "manifest restored on return to allowed tab" },
        );
        assert.ok(restored.data.surfaces[0].generation > checkoutSurface.generation);

        // Phase 11: Pause / disable bridge -> manifest removed & standalone fallback preserved.
        const popup2 = await context.newPage();
        await popup2.goto(`chrome-extension://${grantedExtId}/popup.html`);
        const paused = await popup2.evaluate(async () => {
            return await chrome.runtime.sendMessage({ type: "popup_set_enabled", enabled: false });
        });
        assert.equal(paused.ok, true);
        await popup2.close();
        await waitFor(() => readChromeSurfaceManifest(surfacesDir) === null, {
            label: "manifest cleared when bridge paused",
        });

        // Re-enable briefly, then close Chrome and verify clean exit removes manifest.
        const popup3 = await context.newPage();
        await popup3.goto(`chrome-extension://${grantedExtId}/popup.html`);
        await popup3.evaluate(async () => {
            await chrome.runtime.sendMessage({ type: "popup_set_enabled", enabled: true });
        });
        await popup3.close();
        await allowedPage.bringToFront();
        await waitFor(() => readChromeSurfaceManifest(surfacesDir) !== null, {
            label: "manifest re-created after resume",
        });

        await context.close();
        context = null;
        await waitFor(() => readChromeSurfaceManifest(surfacesDir) === null, {
            label: "manifest cleaned up on Chrome exit",
        });

        console.log(
            `Chrome bridge E2E passed (hit latency: ${latencyMs} ms, reflow: exact, shadow/iframe/form-privacy/nav-invalidation/ungranted-fallback/auth-denial/teardown verified)`,
        );
    } finally {
        if (context) await context.close().catch(() => {});
        await allowedServer.close();
        await ungrantedServer.close();
        rmSync(tempRoot, { recursive: true, force: true });
    }
}

await run();
