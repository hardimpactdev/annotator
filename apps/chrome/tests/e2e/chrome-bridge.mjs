import assert from "node:assert/strict";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    unlinkSync,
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
    uninstallBridge,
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
    try {
        const st = statSync(filePath);
        const data = JSON.parse(readFileSync(filePath, "utf8"));
        return { filePath, mode: st.mode & 0o777, data };
    } catch {
        return null;
    }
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
    const linuxManifestDirs = [
        join(tempHome, ".config", "chromium", "NativeMessagingHosts"),
        join(tempHome, ".config", "google-chrome", "NativeMessagingHosts"),
        join(tempHome, ".config", "google-chrome-for-testing", "NativeMessagingHosts"),
    ];
    const surfacesDir = join(tempRoot, "surfaces");

    // Simulate a Homebrew Cellar Node layout (24.1.0 -> upgraded to 24.2.0 and 24.1.0 deleted)
    // to prove Chrome Native Messaging survives routine Node runtime upgrades.
    const fakeCellarV1 = join(tempRoot, "runtime", "Cellar", "node", "24.1.0", "bin");
    const fakeCellarV2 = join(tempRoot, "runtime", "Cellar", "node", "24.2.0", "bin");
    const fakeStableBin = join(tempRoot, "runtime", "bin");
    mkdirSync(fakeCellarV1, { recursive: true });
    mkdirSync(fakeCellarV2, { recursive: true });
    mkdirSync(fakeStableBin, { recursive: true });
    symlinkSync(process.execPath, join(fakeCellarV1, "node"));
    symlinkSync(process.execPath, join(fakeCellarV2, "node"));
    symlinkSync(join(fakeCellarV1, "node"), join(fakeStableBin, "node"));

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
            nodePath: join(fakeCellarV1, "node"),
        });
        assert.equal(
            readFileSync(installed.launcherPath, "utf8").includes("24.1.0"),
            false,
            "Launcher must record stable bin/node rather than Cellar/node/24.1.0",
        );
        if (process.platform === "linux") {
            for (const dir of linuxManifestDirs) {
                installBridge({
                    sourceDir: join(chromeAppDir, "dist"),
                    installDir,
                    manifestDir: dir,
                    extensionPath: installed.extensionPath,
                    surfacesDir,
                    nodePath: join(fakeCellarV1, "node"),
                });
            }
        }

        const linuxSandboxArgs = process.platform === "linux" ? ["--no-sandbox"] : [];

        // Verify computed extension ID matches the actual ID Chromium assigns for the unpacked path.
        const launchArgs = [
            "--headless=new",
            ...linuxSandboxArgs,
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
        const installDir2 = join(tempRoot, "chrome-bridge-granted");
        const installed2 = installBridge({
            sourceDir: join(chromeAppDir, "dist"),
            installDir: installDir2,
            manifestDir: manifestDir2,
            extensionPath: grantedExtDir,
            surfacesDir,
            nodePath: join(fakeCellarV1, "node"),
        });
        if (process.platform === "linux") {
            for (const dir of linuxManifestDirs) {
                installBridge({
                    sourceDir: join(chromeAppDir, "dist"),
                    installDir: installDir2,
                    manifestDir: dir,
                    extensionPath: grantedExtDir,
                    surfacesDir,
                    nodePath: join(fakeCellarV1, "node"),
                });
            }
        }

        // Simulate routine Node upgrade BEFORE launching Chrome: repoint stable bin/node to 24.2.0 and DELETE 24.1.0!
        unlinkSync(join(fakeStableBin, "node"));
        symlinkSync(join(fakeCellarV2, "node"), join(fakeStableBin, "node"));
        rmSync(join(tempRoot, "runtime", "Cellar", "node", "24.1.0"), {
            recursive: true,
            force: true,
        });
        assert.equal(existsSync(join(fakeCellarV1, "node")), false);

        context = await chromium.launchPersistentContext(userDataDir2, {
            executablePath,
            headless: false,
            viewport: null, // Managed explicitly via chrome.windows.update + CDP Emulation.setDeviceMetricsOverride so outer window bounds stay deterministic on both Linux and macOS.
            env: launchEnv,
            args: [
                "--headless=new",
                ...linuxSandboxArgs,
                "--window-size=1000,700",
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
        const cdp = await context.newCDPSession(allowedPage);
        const getFocusedWindowBounds = () =>
            sw.evaluate(async () => {
                const w = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
                return { id: w.id, left: w.left, top: w.top, width: w.width, height: w.height };
            });
        const setOuterWindowSize = async (width, height) => {
            await sw.evaluate(
                async ({ width: w, height: h }) => {
                    const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
                    if (win?.id !== undefined) {
                        await chrome.windows.update(win.id, { width: w, height: h });
                    }
                },
                { width, height },
            );
            await waitFor(
                async () => {
                    const b = await getFocusedWindowBounds();
                    return b.width === width && b.height === height ? b : null;
                },
                { label: `outer Chrome window resized to ${width}x${height}` },
            );
        };
        const setViewportOnly = async (width, height) => {
            // Uses CDP Emulation directly so Linux --headless=new does NOT resize the real outer Chrome window.
            await cdp.send("Emulation.setDeviceMetricsOverride", {
                width,
                height,
                deviceScaleFactor: 1,
                mobile: false,
            });
            await waitFor(
                async () => {
                    const dims = await allowedPage.evaluate(() => ({
                        w: window.innerWidth,
                        h: window.innerHeight,
                    }));
                    return dims.w === width && dims.h === height ? dims : null;
                },
                { label: `viewport override ${width}x${height}` },
            );
        };

        await setOuterWindowSize(1000, 700);
        await setViewportOnly(1000, 612); // 88 pt realistic top browser chrome inside fixed 1000x700 window.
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

        // Wait for the REAL Native Messaging companion (launched via upgraded stable Node after 24.1.0 deletion!)
        // to publish the 0600 surface manifest!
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

        // Verify realistic 88 pt top browser chrome geometry and screen -> local coordinate mapping.
        const winGeometry = await getFocusedWindowBounds();
        assert.equal(winGeometry.width, 1000);
        assert.equal(winGeometry.height, 700);
        assert.equal(surface.frame.x, winGeometry.left);
        assert.equal(surface.frame.width, 1000);
        assert.equal(surface.frame.height, 612);
        assert.equal(surface.frame.y, winGeometry.top + 88);

        const postHit = async (localX, localY, overrideSurface = surface) => {
            const url = new URL(overrideSurface.hitTestUrl);
            const screenX = overrideSurface.frame.x + localX;
            const screenY = overrideSurface.frame.y + localY;
            return await httpPostRaw({
                url: overrideSurface.hitTestUrl,
                headers: {
                    Host: url.host,
                    Authorization: `Bearer ${overrideSurface.token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    surfaceId: overrideSurface.id,
                    x: screenX,
                    y: screenY,
                    screenX,
                    screenY,
                    localX: screenX - overrideSurface.frame.x,
                    localY: screenY - overrideSurface.frame.y,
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
        const afterZoomReset = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                return m && m.data.surfaces[0]?.generation > zoomedSurface.generation ? m : null;
            },
            { label: "manifest update after zoom reset" },
        );

        // Phase 7: Reflow proof — real window resize + DOM layout mutation + scroll,
        // verified by BOTH resolveWebAnchor replay AND a REAL SECOND BRIDGE HIT after reflow!
        const genBeforeReflowResize = afterZoomReset.data.surfaces[0].generation;
        await setOuterWindowSize(820, 640);
        await setViewportOnly(820, 552); // 88 pt realistic top browser chrome inside fixed 820x640 window.
        const reflowSurfaceManifest = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                const s = m?.data?.surfaces?.[0];
                return s && s.generation > genBeforeReflowResize && Math.abs(s.frame.width - 820) <= 2
                    ? m
                    : null;
            },
            { label: "refreshed manifest after window resize" },
        );
        const reflowSurface = reflowSurfaceManifest.data.surfaces[0];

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
                    liveRect: {
                        x: liveRect.x,
                        y: liveRect.y,
                        width: liveRect.width,
                        height: liveRect.height,
                    },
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

        // REAL SECOND BRIDGE HIT after reflow (proving live screen -> local -> CSS mapping on the moved element!).
        const secondHitRes = await postHit(
            reflowResult.resolvedX,
            reflowResult.resolvedY,
            reflowSurface,
        );
        assert.equal(
            secondHitRes.status,
            200,
            `Expected 200 second bridge hit after reflow, got ${secondHitRes.status}: ${secondHitRes.body}`,
        );
        const secondHit = JSON.parse(secondHitRes.body);
        assert.equal(secondHit.tag, "button");
        assert.equal(secondHit.selector, "#buy-plan");
        assert.equal(secondHit.webAnchor.selector, anchor.selector);
        assert.equal(secondHit.webAnchor.pathname, "/pricing");
        assert.ok(Math.abs(secondHit.webAnchor.fx - anchor.fx) < 0.01);
        assert.ok(Math.abs(secondHit.webAnchor.fy - anchor.fy) < 0.01);
        assert.ok(Math.abs(secondHit.webAnchor.boundingBox.x - reflowResult.liveRect.x) < 0.5);
        assert.ok(Math.abs(secondHit.webAnchor.boundingBox.y - reflowResult.liveRect.y) < 0.5);
        assert.ok(Math.abs(secondHit.frame.x - reflowResult.liveRect.x) < 0.5);
        assert.ok(Math.abs(secondHit.frame.y - reflowResult.liveRect.y) < 0.5);

        // Phase 7b: Ambiguous viewport opened AFTER publication (left side panel & bottom-docked DevTools)
        // with strictly fixed outer window bounds (820x640) must reject hits immediately (409 ambiguous_viewport),
        // clear manifest to AX fallback, and recover automatically when closed!
        const activeBeforeDock = reflowSurface;

        // 1) Simulate a 300 pt left side panel opened AFTER publication while outer window stays fixed at 820x640.
        await setViewportOnly(520, 552);
        const boundsDuringSidePanel = await getFocusedWindowBounds();
        assert.equal(boundsDuringSidePanel.width, 820, "Outer window width must remain fixed");
        assert.equal(boundsDuringSidePanel.height, 640, "Outer window height must remain fixed");
        const sidePanelHitRes = await postHit(
            reflowResult.resolvedX,
            reflowResult.resolvedY,
            activeBeforeDock,
        );
        assert.equal(
            sidePanelHitRes.status,
            409,
            `Hit after left side panel opened must be rejected as 409, got ${sidePanelHitRes.status}: ${sidePanelHitRes.body}`,
        );
        assert.equal(
            JSON.parse(sidePanelHitRes.body).error,
            "ambiguous_viewport",
            "Left side panel hit must fail specifically with ambiguous_viewport",
        );
        await waitFor(() => readChromeSurfaceManifest(surfacesDir) === null, {
            label: "manifest cleared when left side panel makes viewport ambiguous",
        });

        // Recover when side panel closes (no outer window resize!).
        await setViewportOnly(820, 552);
        const afterSidePanelRecovery = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                return m && m.data.surfaces[0]?.generation > activeBeforeDock.generation ? m : null;
            },
            { label: "automatic recovery after left side panel closes" },
        );
        const recoveredSideSurface = afterSidePanelRecovery.data.surfaces[0];
        const sideRecoverHit = await postHit(
            reflowResult.resolvedX,
            reflowResult.resolvedY,
            recoveredSideSurface,
        );
        assert.equal(sideRecoverHit.status, 200);
        assert.equal(JSON.parse(sideRecoverHit.body).selector, "#buy-plan");

        // 2) Simulate bottom-docked DevTools opened AFTER publication while outer window stays fixed at 820x640 (verticalInset = 300 > 152).
        await setViewportOnly(820, 340);
        const boundsDuringBottomDock = await getFocusedWindowBounds();
        assert.equal(boundsDuringBottomDock.width, 820, "Outer window width must remain fixed");
        assert.equal(boundsDuringBottomDock.height, 640, "Outer window height must remain fixed");
        const bottomDockHitRes = await postHit(
            reflowResult.resolvedX,
            reflowResult.resolvedY,
            recoveredSideSurface,
        );
        assert.equal(
            bottomDockHitRes.status,
            409,
            `Hit after bottom-docked DevTools opened must be rejected as 409, got ${bottomDockHitRes.status}: ${bottomDockHitRes.body}`,
        );
        assert.equal(
            JSON.parse(bottomDockHitRes.body).error,
            "ambiguous_viewport",
            "Bottom-docked DevTools hit must fail specifically with ambiguous_viewport",
        );
        await waitFor(() => readChromeSurfaceManifest(surfacesDir) === null, {
            label: "manifest cleared when bottom-docked DevTools makes viewport ambiguous",
        });

        // Recover when bottom-docked DevTools closes!
        await setViewportOnly(820, 552);
        const afterBottomRecovery = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                return m && m.data.surfaces[0]?.generation > recoveredSideSurface.generation
                    ? m
                    : null;
            },
            { label: "automatic recovery after bottom-docked DevTools closes" },
        );
        const recoveredBottomSurface = afterBottomRecovery.data.surfaces[0];
        const bottomRecoverHit = await postHit(
            reflowResult.resolvedX,
            reflowResult.resolvedY,
            recoveredBottomSurface,
        );
        assert.equal(bottomRecoverHit.status, 200);
        assert.equal(JSON.parse(bottomRecoverHit.body).selector, "#buy-plan");

        // Restore window & viewport to default (1000x700 / 1000x612) before opening additional tabs.
        await setOuterWindowSize(1000, 700);
        await setViewportOnly(1000, 612);
        const afterRestoreDefault = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                const s = m?.data?.surfaces?.[0];
                return s && s.generation > recoveredBottomSurface.generation && Math.abs(s.frame.width - 1000) <= 2
                    ? m
                    : null;
            },
            { label: "manifest after restoring default window size" },
        );

        // Phase 8: Unauthorized caller denial against the LIVE companion!
        const liveSurface = afterRestoreDefault.data.surfaces[0];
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

        // Verify stable extension ID and clean uninstall after Node runtime upgrade.
        assert.equal(computeExtensionIdFromPath(installed2.extensionPath), grantedExtId);
        const uninstalled = uninstallBridge({
            installDir: installDir2,
            manifestDir: manifestDir2,
            surfacesDir,
        });
        assert.equal(uninstalled.removedManifest, true);
        assert.equal(uninstalled.removedInstallDir, true);

        console.log(
            `Chrome bridge E2E passed (hit latency: ${latencyMs} ms, upgraded-node/88pt-chrome/zoom/reflow+2nd-hit/left-panel+bottom-dock+recovery/shadow/iframe/form-privacy/nav-invalidation/ungranted-fallback/auth-denial/uninstall verified)`,
        );
    } finally {
        if (context) await context.close().catch(() => {});
        await allowedServer.close();
        await ungrantedServer.close();
        rmSync(tempRoot, { recursive: true, force: true });
    }
}

await run();
