// Real Chrome for Testing with the built extension and the Rust native helper
// (`annotator-core` in Chrome helper mode). macOS only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "../../../../packages/annotator/node_modules/playwright/index.mjs";

function resolveChromiumExecutable() {
    if (process.env.CHROME_EXECUTABLE_PATH && existsSync(process.env.CHROME_EXECUTABLE_PATH)) {
        return process.env.CHROME_EXECUTABLE_PATH;
    }
    const defaultExe = chromium.executablePath();
    if (defaultExe && existsSync(defaultExe)) return defaultExe;

    const cacheDirs = [
        join(homedir(), "Library", "Caches", "ms-playwright"),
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
const builtExtension = join(chromeAppDir, "dist", "extension");
const coreBinary = resolve(
    process.env.ANNOTATOR_CORE_BIN ?? join(repoRoot, "apps", "mac", "build", "rust", "debug", "annotator"),
);
if (process.platform !== "darwin") {
    throw new Error("The Chrome helper end-to-end test runs on macOS only.");
}
for (const required of [join(builtExtension, "manifest.json"), coreBinary]) {
    if (!existsSync(required)) {
        throw new Error(`Missing ${required}. Build the extension and the Rust core first.`);
    }
}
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
                originIp: `http://127.0.0.1:${addr.port}`,
                originLocalhost: `http://localhost:${addr.port}`,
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
        const raw = readFileSync(filePath, "utf8");
        const data = JSON.parse(raw);
        return { filePath, mode: st.mode & 0o777, raw, data };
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

const dashboardHtml = `<!doctype html>
<html>
<head><meta charset="utf-8" /><title>Unrelated Dashboard</title></head>
<body style="margin:0;padding:24px;font-family:sans-serif">
  <button id="deploy-btn" data-testid="deploy-action" style="width:210px;height:42px">Deploy Release</button>
</body>
</html>`;

/** Chromium's ID for an unpacked extension: SHA-256 of the real path, nibbles mapped to a-p. */
function computeExtensionIdFromPath(dirPath) {
    const digest = createHash("sha256").update(realpathSync(dirPath), "utf8").digest();
    let id = "";
    for (let i = 0; i < 16; i += 1) {
        id += String.fromCharCode(97 + (digest[i] >> 4), 97 + (digest[i] & 0x0f));
    }
    return id;
}

/**
 * Writes the same files as Settings > Chrome extension > Set up (`chrome_setup.rs`): the built
 * extension in a fixed folder, and a native messaging manifest that points straight at
 * annotator-core and allows only that folder's extension ID.
 */
function setUpHelper({ extensionPath, manifestDir }) {
    rmSync(extensionPath, { recursive: true, force: true });
    cpSync(builtExtension, extensionPath, { recursive: true });
    const extensionId = computeExtensionIdFromPath(extensionPath);
    const manifestPath = join(manifestDir, "com.nckrtl.annotator.chrome.json");
    mkdirSync(manifestDir, { recursive: true });
    writeFileSync(
        manifestPath,
        `${JSON.stringify(
            {
                name: "com.nckrtl.annotator.chrome",
                description: "Annotator Chrome helper",
                path: coreBinary,
                type: "stdio",
                allowed_origins: [`chrome-extension://${extensionId}/`],
            },
            null,
            2,
        )}\n`,
    );
    return { extensionPath: realpathSync(extensionPath), extensionId, manifestPath };
}

// The helper gives Chrome 350 ms for an activation and 120 ms for a hit test. Annotator itself
// waits 400 ms and 150 ms (apps/mac/docs/surfaces.md). A shared CI machine can freeze for longer
// than that at any call, so a late call gets a few more tries. Every scenario, also one that
// expects a refusal, still needs one reply in time: a call that is always late fails the test.
const MAX_ATTEMPTS = 5;
const ACTIVATION = {
    limitMs: 400,
    timedOut: (res) => res.status === 200 && JSON.parse(res.body).reason === "timeout",
};
const HIT = { limitMs: 150, timedOut: (res) => res.status === 504 };

async function retryLate(label, kind, send, beforeRetry = async () => {}) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        if (attempt > 1) {
            await new Promise((r) => setTimeout(r, (attempt - 1) * 500));
            await beforeRetry();
        }
        const startedAt = Date.now();
        const res = await send();
        const elapsedMs = Date.now() - startedAt;
        if (!kind.timedOut(res) && elapsedMs < kind.limitMs) return res;
        console.log(
            `${label}: attempt ${attempt} of ${MAX_ATTEMPTS} was late (${elapsedMs} ms, ${res.status} ${res.body.slice(0, 200)})`,
        );
    }
    throw new Error(`${label}: no reply in time in ${MAX_ATTEMPTS} attempts`);
}

async function run() {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "annotator-chrome-e2e-")));
    const userDataDir = join(tempRoot, "chrome-profile");
    const installDir = join(tempRoot, "chrome-bridge");
    // Chrome for Testing reads user-level native messaging hosts from its profile folder.
    const manifestDir = join(userDataDir, "NativeMessagingHosts");
    const surfacesDir = join(tempRoot, "surfaces");

    const siteAServer = await startSyntheticServer({
        "/pricing": pricingHtml,
        "/pricing/details": pricingHtml,
        "/embed": embedHtml,
        "/checkout": checkoutHtml,
    });
    const siteBServer = await startSyntheticServer({
        "/dashboard": dashboardHtml,
    });

    const siteAOrigin = siteAServer.originIp;
    const siteBOrigin = siteBServer.originLocalhost;

    let context = null;
    let upgradeContext = null;
    try {
        // Set up the shipped extension unchanged in an isolated folder.
        const installed = setUpHelper({ extensionPath: join(installDir, "extension"), manifestDir });

        // Chrome passes its environment to the helper. Keep surface files out of the real home.
        const launchEnv = { ...process.env, ANNOTATOR_SURFACES_DIR: surfacesDir };
        const executablePath = resolveChromiumExecutable();

        const launchArgs = [
            "--headless=new",
            "--window-size=1000,700",
            `--disable-extensions-except=${installed.extensionPath}`,
            `--load-extension=${installed.extensionPath}`,
            "--no-first-run",
            "--no-default-browser-check",
        ];

        context = await chromium.launchPersistentContext(userDataDir, {
            executablePath,
            headless: false, // Driven by --headless=new so MV3 extensions & Native Messaging run without stealing desktop focus.
            viewport: null,
            env: launchEnv,
            args: launchArgs,
        });

        let [sw] = context.serviceWorkers();
        if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 10_000 });

        const actualExtId = await sw.evaluate(() => chrome.runtime.id);
        assert.equal(actualExtId, installed.extensionId);
        assert.equal(actualExtId, computeExtensionIdFromPath(installed.extensionPath));

        // Instrument chrome.scripting.executeScript in the SW to count every measure vs hit probe per tab.
        await sw.evaluate(() => {
            const orig = chrome.scripting.executeScript.bind(chrome.scripting);
            globalThis.__probeStats = { total: 0, measure: 0, hit: 0, byTab: {} };
            globalThis.__probesRunning = 0;
            chrome.scripting.executeScript = (...args) => {
                const targetTabId = args[0]?.target?.tabId;
                const input = args[0]?.args?.[0];
                globalThis.__probeStats.total += 1;
                if (input?.mode === "measure") globalThis.__probeStats.measure += 1;
                else if (input?.mode === "hit") globalThis.__probeStats.hit += 1;
                if (typeof targetTabId === "number") {
                    globalThis.__probeStats.byTab[targetTabId] =
                        (globalThis.__probeStats.byTab[targetTabId] ?? 0) + 1;
                }
                globalThis.__probesRunning += 1;
                return orig(...args).finally(() => {
                    globalThis.__probesRunning -= 1;
                });
            };
        });
        const readProbeStats = () =>
            sw.evaluate(() => ({
                total: globalThis.__probeStats.total,
                measure: globalThis.__probeStats.measure,
                hit: globalThis.__probeStats.hit,
                byTab: { ...globalThis.__probeStats.byTab },
            }));

        // Retries a late call. The late attempt may still probe, so let it finish and take its
        // probes out of the counts. The counts then cover only the attempt that got its reply.
        // `prepare` sets the scenario up again when the late attempt used it up.
        const retryUncounted = async (label, kind, send, prepare = async () => {}) => {
            const before = await readProbeStats();
            return retryLate(label, kind, send, async () => {
                let lastTotal = -1;
                await waitFor(
                    async () => {
                        const { total, running } = await sw.evaluate(() => ({
                            total: globalThis.__probeStats.total,
                            running: globalThis.__probesRunning,
                        }));
                        const quiet = running === 0 && total === lastTotal;
                        lastTotal = total;
                        return quiet;
                    },
                    { intervalMs: 250, label: `late probes of ${label} to finish` },
                );
                await prepare();
                await sw.evaluate((stats) => {
                    globalThis.__probeStats = stats;
                }, before);
            });
        };

        // Wait for idle manifest (surfaces: [], control: {...}) — NO allowlist, NO popup click!
        const idleManifest = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                return m && m.data.control ? m : null;
            },
            { label: "idle companion control manifest" },
        );
        assert.equal(idleManifest.mode, 0o600, "Manifest must be mode 0600");
        assert.deepEqual(idleManifest.data.surfaces, [], "Idle manifest must advertise zero surfaces");
        assert.equal(idleManifest.data.control.surfaceKind, "browser");
        assert.match(
            idleManifest.data.control.activateUrl,
            /^http:\/\/127\.0\.0\.1:\d+\/capture\/activate$/,
        );
        assert.match(
            idleManifest.data.control.deactivateUrl,
            /^http:\/\/127\.0\.0\.1:\d+\/capture\/deactivate$/,
        );

        const control = idleManifest.data.control;
        const controlHost = new URL(control.activateUrl).host;
        const postControl = (url, bodyObj) =>
            httpPostRaw({
                url,
                headers: {
                    Host: controlHost,
                    Authorization: `Bearer ${control.token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(bodyObj),
            });
        const activateCapture = async (captureId, windows = []) => {
            const res = await retryUncounted(
                `activation ${captureId}`,
                ACTIVATION,
                () =>
                    postControl(control.activateUrl, {
                        captureId,
                        callerPid: process.pid,
                        windows,
                    }),
            );
            assert.equal(res.status, 200, `activate failed: ${res.status} ${res.body}`);
            return JSON.parse(res.body);
        };
        const deactivateCapture = async (captureId) => {
            const res = await postControl(control.deactivateUrl, { captureId });
            assert.equal(res.status, 200, `deactivate failed: ${res.status} ${res.body}`);
            return JSON.parse(res.body);
        };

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
        const setViewportOnly = async (cdpSession, page, width, height) => {
            await cdpSession.send("Emulation.setDeviceMetricsOverride", {
                width,
                height,
                deviceScaleFactor: 1,
                mobile: false,
            });
            await waitFor(
                async () => {
                    const dims = await page.evaluate(() => ({
                        w: window.innerWidth,
                        h: window.innerHeight,
                    }));
                    return dims.w === width && dims.h === height ? dims : null;
                },
                { label: `viewport override ${width}x${height}` },
            );
        };

        // Phase 1: Browse TWO fresh unrelated sites while IDLE.
        // Prove ZERO executeScript probes, ZERO ambient globals, ZERO URLs sent out while idle.
        const pageA = context.pages()[0] ?? (await context.newPage());
        const cdpA = await context.newCDPSession(pageA);
        await setOuterWindowSize(1000, 700);
        await setViewportOnly(cdpA, pageA, 1000, 612); // 88 pt realistic top browser chrome.
        await pageA.goto(
            `${siteAOrigin}/pricing?token=supersecret&code=oauth123&page=2#private-hash`,
            { waitUntil: "networkidle" },
        );

        const pageB = await context.newPage();
        const cdpB = await context.newCDPSession(pageB);
        await setViewportOnly(cdpB, pageB, 1000, 612);
        await pageB.goto(`${siteBOrigin}/dashboard?api_key=leakme#secret-section`, {
            waitUntil: "networkidle",
        });

        await pageA.bringToFront();
        await new Promise((r) => setTimeout(r, 300));

        const idleStats = await readProbeStats();
        assert.deepEqual(
            { total: idleStats.total, measure: idleStats.measure, hit: idleStats.hit },
            { total: 0, measure: 0, hit: 0 },
            "ZERO executeScript probes may run before capture activation",
        );
        const manifestWhileIdle = readChromeSurfaceManifest(surfacesDir);
        assert.deepEqual(manifestWhileIdle.data.surfaces, []);
        assert.equal(manifestWhileIdle.raw.includes("/pricing"), false, "No idle URL may leave Chrome");
        assert.equal(manifestWhileIdle.raw.includes("/dashboard"), false, "No idle URL may leave Chrome");
        assert.equal(manifestWhileIdle.raw.includes("supersecret"), false);
        assert.equal(manifestWhileIdle.raw.includes("leakme"), false);

        const ambientGlobals = await pageA.evaluate(() =>
            Object.getOwnPropertyNames(window).filter((k) =>
                /annotator|chromeBridge|surfaceHit/i.test(k),
            ),
        );
        assert.deepEqual(ambientGlobals, [], "No ambient page bridge globals may exist");

        // Hit-test while idle must fail with 409 and trigger ZERO probes.
        const idleHitRes = await httpPostRaw({
            url: control.activateUrl.replace("/capture/activate", "/hit-test"),
            headers: {
                Host: controlHost,
                Authorization: `Bearer ${control.token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                surfaceId: "chrome-win-1-tab-1",
                x: 50,
                y: 120,
                localX: 50,
                localY: 32,
            }),
        });
        assert.equal(idleHitRes.status, 409);
        const idleHitStats = await readProbeStats();
        assert.deepEqual(
            { total: idleHitStats.total, measure: idleHitStats.measure, hit: idleHitStats.hit },
            { total: 0, measure: 0, hit: 0 },
        );

        // Phase 2: Activate capture on Site A (NO allowlist, NO popup clicks!).
        const winBoundsA = await getFocusedWindowBounds();
        const actA = await activateCapture("cap-site-a", [
            {
                windowId: 7001,
                focused: true,
                frame: {
                    x: winBoundsA.left,
                    y: winBoundsA.top,
                    width: winBoundsA.width,
                    height: winBoundsA.height,
                },
            },
        ]);
        assert.equal(actA.active, true, `Site A activation must succeed: ${JSON.stringify(actA)}`);
        assert.equal(actA.windowId, 7001);

        const statsAfterActivate = await readProbeStats();
        assert.equal(statsAfterActivate.measure, 1, "Activation runs measure only");
        assert.equal(statsAfterActivate.hit, 0, "Activation must NOT run element hit probes yet");

        const publishedA = readChromeSurfaceManifest(surfacesDir);
        assert.equal(publishedA.mode, 0o600);
        assert.equal(publishedA.data.surfaces.length, 1);
        const surfaceA = publishedA.data.surfaces[0];
        assert.equal(surfaceA.windowId, 7001);
        assert.equal(surfaceA.surfaceKind, "browser");
        assert.equal(surfaceA.frame.x, winBoundsA.left);
        assert.equal(surfaceA.frame.y, winBoundsA.top + 88);
        assert.equal(surfaceA.frame.width, 1000);
        assert.equal(surfaceA.frame.height, 612);

        const sendHit = async (localX, localY, overrideSurface) => {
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
        const postHit = (localX, localY, surface) =>
            retryUncounted(
                `hit test ${surface.id} at ${Math.round(localX)},${Math.round(localY)}`,
                HIT,
                () => sendHit(localX, localY, surface),
            );

        // Hit #buy-plan at exact fractional coordinates (fx = 0.25, fy = 0.75).
        const buyBox = await pageA.locator("#buy-plan").boundingBox();
        const startedAt = Date.now();
        const buyRes = await postHit(
            buyBox.x + buyBox.width * 0.25,
            buyBox.y + buyBox.height * 0.75,
            surfaceA,
        );
        const latencyMs = Date.now() - startedAt;
        assert.equal(buyRes.status, 200, `Expected 200 hit, got ${buyRes.status}: ${buyRes.body}`);
        const buyHit = JSON.parse(buyRes.body);
        assert.equal(buyHit.tag, "button");
        assert.equal(buyHit.selector, "#buy-plan");
        assert.equal(buyHit.a11yId, "buy-cta");
        assert.equal(buyHit.text, "Buy Pro Plan");
        assert.equal(buyHit.html, undefined, "No raw HTML may leave Chrome");
        assert.equal(buyHit.documentUrl, `${siteAOrigin}/pricing`, "Query and fragment must be stripped");
        assert.equal(buyHit.sessionId, surfaceA.sessionId);
        assert.equal(buyHit.generation, surfaceA.generation);
        assert.equal(buyHit.frameCoordinateSpace, "surface");
        const anchor = buyHit.webAnchor;
        assert.equal(anchor.version, 1);
        assert.equal(anchor.pathname, "/pricing");
        assert.equal(anchor.selector, "#buy-plan");
        assert.equal(anchor.fx, 0.25);
        assert.equal(anchor.fy, 0.75);
        assert.deepEqual(anchor.connAnchor, { v: 1, selector: "#buy-plan", fx: 0.25, fy: 0.75 });

        // Shadow DOM hit (#card >>> #shadow-cta).
        const shadowPoint = await pageA.evaluate(() => {
            const btn = document.getElementById("card").shadowRoot.getElementById("shadow-cta");
            const r = btn.getBoundingClientRect();
            return { x: r.x + r.width * 0.5, y: r.y + r.height * 0.5 };
        });
        const shadowHit = JSON.parse((await postHit(shadowPoint.x, shadowPoint.y, surfaceA)).body);
        assert.deepEqual(shadowHit.webAnchor.shadowPath, ["#card"]);
        assert.equal(shadowHit.webAnchor.selector, "#shadow-cta");
        assert.equal(shadowHit.webAnchor.connAnchor.selector, "#card >>> #shadow-cta");

        // Same-origin iframe hit (#embed-frame -> #frame-btn).
        const framePoint = await pageA.evaluate(() => {
            const frame = document.getElementById("embed-frame");
            const fr = frame.getBoundingClientRect();
            const btn = frame.contentDocument.getElementById("frame-btn");
            const br = btn.getBoundingClientRect();
            return {
                x: fr.x + frame.clientLeft + br.x + br.width * 0.5,
                y: fr.y + frame.clientTop + br.y + br.height * 0.5,
            };
        });
        const frameHit = JSON.parse((await postHit(framePoint.x, framePoint.y, surfaceA)).body);
        assert.deepEqual(frameHit.webAnchor.framePath, ["#embed-frame"]);
        assert.equal(frameHit.webAnchor.selector, "#frame-btn");
        assert.equal(frameHit.webAnchor.connAnchor, undefined);

        // Sensitive data redaction (password, textarea, contenteditable).
        for (const selector of ["#pw", "#notes", "#draft"]) {
            const box = await pageA.locator(selector).boundingBox();
            const secretRes = await postHit(box.x + 10, box.y + 10, surfaceA);
            assert.equal(secretRes.status, 200, selector);
            assert.equal(secretRes.body.includes("TOP_SECRET_PW"), false, selector);
            assert.equal(secretRes.body.includes("PRIVATE_NOTE_VALUE"), false, selector);
            assert.equal(secretRes.body.includes("SECRET_DRAFT_CONTENT"), false, selector);
            const parsed = JSON.parse(secretRes.body);
            assert.equal(parsed.text, undefined, `${selector} must omit text`);
            assert.equal(parsed.html, undefined, `${selector} must omit html`);
            assert.equal(parsed.webAnchor?.text, undefined, `${selector} anchor must omit text`);
        }

        // Phase 3: Dismiss capture (POST /capture/deactivate) -> prove ZERO further probes!
        await deactivateCapture("cap-site-a");
        assert.deepEqual(readChromeSurfaceManifest(surfacesDir).data.surfaces, []);
        const staleAfterDismiss = await postHit(buyBox.x + 10, buyBox.y + 10, surfaceA);
        assert.equal(staleAfterDismiss.status, 409, "Post-dismissal hit must be rejected");

        const statsAfterDismissA = await readProbeStats();

        // Phase 4: Switch to fresh UNRELATED Site B while idle -> prove ZERO probes while idle,
        // then activate capture WITHOUT any allowlist or popup click and pin #deploy-btn!
        await pageB.bringToFront();
        await new Promise((r) => setTimeout(r, 250));
        assert.deepEqual(
            await readProbeStats(),
            statsAfterDismissA,
            "Switching tabs while dismissed must run ZERO probes",
        );
        assert.deepEqual(readChromeSurfaceManifest(surfacesDir).data.surfaces, []);

        const actB = await activateCapture("cap-site-b");
        assert.equal(actB.active, true, `Site B activation must succeed: ${JSON.stringify(actB)}`);
        const surfaceB = readChromeSurfaceManifest(surfacesDir).data.surfaces[0];
        assert.ok(surfaceB.generation > surfaceA.generation);
        const deployBox = await pageB.locator("#deploy-btn").boundingBox();
        const deployRes = await postHit(
            deployBox.x + deployBox.width * 0.5,
            deployBox.y + deployBox.height * 0.5,
            surfaceB,
        );
        assert.equal(deployRes.status, 200);
        const deployHit = JSON.parse(deployRes.body);
        assert.equal(deployHit.selector, "#deploy-btn");
        assert.equal(deployHit.a11yId, "deploy-action");
        assert.equal(deployHit.text, "Deploy Release");
        assert.equal(deployHit.documentUrl, `${siteBOrigin}/dashboard`);
        assert.equal(deployHit.documentUrl.includes("api_key"), false);
        assert.ok(deployHit.documentGeneration > buyHit.documentGeneration);

        await deactivateCapture("cap-site-b");
        assert.deepEqual(readChromeSurfaceManifest(surfacesDir).data.surfaces, []);

        // Phase 4b: Identical-bounds multi-window identity proof + negative security checks!
        // Open a SECOND normal Chrome window (newer, Site B) with IDENTICAL outer bounds to W1 (older, Site A).
        await pageA.bringToFront();
        const w1Info = await sw.evaluate(async () => {
            const w = await chrome.windows.getLastFocused();
            await chrome.windows.update(w.id, { left: 100, top: 40, width: 1000, height: 700 });
            const [tab] = await chrome.tabs.query({ active: true, windowId: w.id });
            const refreshed = await chrome.windows.get(w.id);
            return {
                winId: refreshed.id,
                tabId: tab.id,
                frame: {
                    x: refreshed.left,
                    y: refreshed.top,
                    width: refreshed.width,
                    height: refreshed.height,
                },
            };
        });
        await setViewportOnly(cdpA, pageA, 1000, 612);

        const win2PagePromise = context.waitForEvent("page");
        const w2Created = await sw.evaluate(
            async ({ url, frame }) => {
                const created = await chrome.windows.create({
                    url,
                    left: frame.x,
                    top: frame.y,
                    width: frame.width,
                    height: frame.height,
                    focused: true,
                });
                await chrome.windows.update(created.id, {
                    left: frame.x,
                    top: frame.y,
                    width: frame.width,
                    height: frame.height,
                });
                const refreshed = await chrome.windows.get(created.id);
                const [tab] = await chrome.tabs.query({ active: true, windowId: created.id });
                return {
                    winId: refreshed.id,
                    tabId: tab.id,
                    frame: {
                        x: refreshed.left,
                        y: refreshed.top,
                        width: refreshed.width,
                        height: refreshed.height,
                    },
                };
            },
            { url: `${siteBOrigin}/dashboard?secret=twin`, frame: w1Info.frame },
        );
        const win2Page = await win2PagePromise;
        await win2Page.waitForLoadState("networkidle");
        const cdpWin2 = await context.newCDPSession(win2Page);
        await setViewportOnly(cdpWin2, win2Page, 1000, 612);

        // Verify both real Chrome windows have IDENTICAL bounds, and older W1 is listed first in getAll().
        const twinCheck = await sw.evaluate(async () => {
            const all = await chrome.windows.getAll({ windowTypes: ["normal"] });
            const last = await chrome.windows.getLastFocused();
            return {
                ids: all.map((w) => w.id),
                bounds: all.map((w) => ({ x: w.left, y: w.top, width: w.width, height: w.height })),
                lastId: last.id,
            };
        });
        assert.deepEqual(twinCheck.ids, [w1Info.winId, w2Created.winId]);
        assert.deepEqual(twinCheck.bounds[0], twinCheck.bounds[1]);
        assert.equal(twinCheck.lastId, w2Created.winId, "Newer W2 must be front/lastFocused");

        // 1) Front is newer W2 (identical bounds to older W1): MUST bind W2 (Site B) and NEVER probe older W1!
        const probesBeforeW2 = await readProbeStats();
        const actTwinW2 = await activateCapture("cap-twin-w2", [
            { windowId: 7102, frame: w2Created.frame, focused: true },
            { windowId: 7101, frame: w1Info.frame, focused: false },
        ]);
        assert.equal(actTwinW2.active, true, `Twin W2 must activate: ${JSON.stringify(actTwinW2)}`);
        assert.equal(actTwinW2.windowId, 7102);
        const surfaceTwinW2 = readChromeSurfaceManifest(surfacesDir).data.surfaces[0];
        const twinDeployBox = await win2Page.locator("#deploy-btn").boundingBox();
        const twinW2HitRes = await postHit(
            twinDeployBox.x + twinDeployBox.width / 2,
            twinDeployBox.y + twinDeployBox.height / 2,
            surfaceTwinW2,
        );
        assert.equal(twinW2HitRes.status, 200);
        const twinW2Hit = JSON.parse(twinW2HitRes.body);
        assert.equal(twinW2Hit.selector, "#deploy-btn");
        assert.equal(twinW2Hit.documentUrl, `${siteBOrigin}/dashboard`);
        const probesAfterW2 = await readProbeStats();
        assert.equal(
            probesAfterW2.byTab[w1Info.tabId] ?? 0,
            probesBeforeW2.byTab[w1Info.tabId] ?? 0,
            "Older hidden W1 must receive ZERO probes when newer W2 is in front",
        );
        await deactivateCapture("cap-twin-w2");

        // 2) Switch frontmost focus back to older W1 while W2 stays open with IDENTICAL bounds!
        await sw.evaluate(
            async ({ winId, frame }) => {
                await chrome.windows.update(winId, { state: "minimized" });
                await chrome.windows.update(winId, {
                    state: "normal",
                    left: frame.x,
                    top: frame.y,
                    width: frame.width,
                    height: frame.height,
                    focused: true,
                });
            },
            { winId: w1Info.winId, frame: w1Info.frame },
        );
        const switchedLast = await sw.evaluate(async () => (await chrome.windows.getLastFocused()).id);
        assert.equal(switchedLast, w1Info.winId, "Focus must switch back to older W1");

        const probesBeforeW1 = await readProbeStats();
        const actTwinW1 = await activateCapture("cap-twin-w1", [
            { windowId: 7101, frame: w1Info.frame, focused: true },
            { windowId: 7102, frame: w2Created.frame, focused: false },
        ]);
        assert.equal(actTwinW1.active, true, `Switched W1 must activate: ${JSON.stringify(actTwinW1)}`);
        assert.equal(actTwinW1.windowId, 7101);
        const surfaceTwinW1 = readChromeSurfaceManifest(surfacesDir).data.surfaces[0];
        const twinBuyBox = await pageA.locator("#buy-plan").boundingBox();
        const twinW1HitRes = await postHit(
            twinBuyBox.x + twinBuyBox.width / 2,
            twinBuyBox.y + twinBuyBox.height / 2,
            surfaceTwinW1,
        );
        assert.equal(twinW1HitRes.status, 200);
        const twinW1Hit = JSON.parse(twinW1HitRes.body);
        assert.equal(twinW1Hit.selector, "#buy-plan");
        assert.equal(twinW1Hit.documentUrl, `${siteAOrigin}/pricing`);
        const probesAfterW1 = await readProbeStats();
        assert.equal(
            probesAfterW1.byTab[w2Created.tabId] ?? 0,
            probesBeforeW1.byTab[w2Created.tabId] ?? 0,
            "Background W2 must receive ZERO probes when W1 is switched to front",
        );
        await deactivateCapture("cap-twin-w1");

        // 3) Real Chrome non-normal popup window focused in front with IDENTICAL bounds -> MUST decline!
        const popupWin = await sw.evaluate(
            async (frame) => {
                const w = await chrome.windows.create({
                    url: "about:blank",
                    type: "popup",
                    left: frame.x,
                    top: frame.y,
                    width: frame.width,
                    height: frame.height,
                    focused: true,
                });
                return w.id;
            },
            w1Info.frame,
        );
        const probesBeforePopup = await readProbeStats();
        const actPopup = await activateCapture("cap-popup-front", [
            { windowId: 7999, frame: w1Info.frame, focused: true },
        ]);
        assert.equal(actPopup.active, false);
        assert.equal(actPopup.reason, "non-normal-window");
        assert.deepEqual(readChromeSurfaceManifest(surfacesDir).data.surfaces, []);
        assert.deepEqual(
            await readProbeStats(),
            probesBeforePopup,
            "Popup in front must trigger ZERO hidden DOM probes",
        );
        await sw.evaluate((id) => chrome.windows.remove(id), popupWin);

        // Close W2 so ONLY ONE normal window (W1) remains for the single-matching-normal-behind-incognito checks!
        await sw.evaluate((id) => chrome.windows.remove(id), w2Created.winId);
        await waitFor(
            async () => (await sw.evaluate(() => chrome.windows.getAll({ windowTypes: ["normal"] }))).length === 1,
            { label: "single remaining normal window W1" },
        );

        // 4) Mismatched front hint with matching lower hint -> MUST decline without trying lower hint!
        const probesBeforeMismatch = await readProbeStats();
        const actMismatch = await activateCapture("cap-front-mismatch", [
            { windowId: 8888, frame: { x: 500, y: 200, width: 600, height: 500 }, focused: true },
            { windowId: 7101, frame: w1Info.frame, focused: false },
        ]);
        assert.equal(actMismatch.active, false);
        assert.equal(actMismatch.reason, "window-bounds-mismatch");
        assert.deepEqual(readChromeSurfaceManifest(surfacesDir).data.surfaces, []);
        assert.deepEqual(await readProbeStats(), probesBeforeMismatch);

        // 5) Unfocused front hint (Chrome behind another app) -> MUST decline with ZERO probes!
        const actUnfocusedHint = await activateCapture("cap-unfocused-hint", [
            { windowId: 7101, frame: w1Info.frame, focused: false },
        ]);
        assert.equal(actUnfocusedHint.active, false);
        assert.equal(actUnfocusedHint.reason, "window-not-focused");
        assert.deepEqual(readChromeSurfaceManifest(surfacesDir).data.surfaces, []);
        assert.deepEqual(await readProbeStats(), probesBeforeMismatch);

        // 6) Deterministic SW fixture for hidden Incognito in front (single normal window W1 behind it,
        //    identical bounds, focused: false), no-focus across two identical-bounds windows, and
        //    contradictory/ambiguous focus -> ALL must decline with ZERO probes, ZERO URLs, 409 hits!
        const installWindowFixture = async (mode) => {
            await sw.evaluate((fixtureMode) => {
                if (!globalThis.__origGetLastFocused) {
                    globalThis.__origGetLastFocused = chrome.windows.getLastFocused.bind(chrome.windows);
                    globalThis.__origGetAll = chrome.windows.getAll.bind(chrome.windows);
                }
                if (fixtureMode === "restore") {
                    chrome.windows.getLastFocused = globalThis.__origGetLastFocused;
                    chrome.windows.getAll = globalThis.__origGetAll;
                    return;
                }
                chrome.windows.getLastFocused = async (...args) => {
                    const real = await globalThis.__origGetLastFocused(...args);
                    if (fixtureMode === "hidden-incognito" || fixtureMode === "no-focus-two") {
                        return { ...real, focused: false };
                    }
                    if (fixtureMode === "ambiguous") {
                        return { ...real, focused: true };
                    }
                    return real;
                };
                chrome.windows.getAll = async (...args) => {
                    const real = await globalThis.__origGetAll(...args);
                    if (fixtureMode === "hidden-incognito") {
                        // Only ONE normal window exists, identical bounds to Incognito in front, NOT focused!
                        return [{ ...real[0], focused: false }];
                    }
                    if (fixtureMode === "no-focus-two") {
                        return [
                            { ...real[0], focused: false },
                            { ...real[0], id: real[0].id + 1000, focused: false },
                        ];
                    }
                    if (fixtureMode === "ambiguous") {
                        // Contradicts lastFocused.focused === true.
                        return [{ ...real[0], focused: false }];
                    }
                    return real;
                };
            }, mode);
        };

        try {
            // 6a. Hidden Incognito in front leaving ONLY ONE normal window with identical bounds (not focused).
            await installWindowFixture("hidden-incognito");
            const probesBeforeIncognito = await readProbeStats();
            const actIncognito = await activateCapture("cap-hidden-incognito", [
                { windowId: 8001, frame: w1Info.frame, focused: true },
            ]);
            assert.equal(actIncognito.active, false);
            assert.equal(actIncognito.reason, "window-not-focused");
            const manifestInc = readChromeSurfaceManifest(surfacesDir);
            assert.deepEqual(manifestInc.data.surfaces, []);
            assert.equal(manifestInc.raw.includes("/pricing"), false);
            assert.deepEqual(await readProbeStats(), probesBeforeIncognito);
            assert.equal((await postHit(40, 40, surfaceTwinW1)).status, 409);

            // 6b. No focus across two identical-bounds normal windows.
            await installWindowFixture("no-focus-two");
            const actNoFocus = await activateCapture("cap-no-focus-two", [
                { windowId: 8002, frame: w1Info.frame, focused: true },
            ]);
            assert.equal(actNoFocus.active, false);
            assert.equal(actNoFocus.reason, "window-not-focused");
            assert.deepEqual(readChromeSurfaceManifest(surfacesDir).data.surfaces, []);
            assert.deepEqual(await readProbeStats(), probesBeforeIncognito);

            // 6c. Ambiguous/contradictory focus between getLastFocused and getAll.
            await installWindowFixture("ambiguous");
            const actAmbiguous = await activateCapture("cap-ambiguous", [
                { windowId: 8003, frame: w1Info.frame, focused: true },
            ]);
            assert.equal(actAmbiguous.active, false);
            assert.equal(actAmbiguous.reason, "window-ambiguous");
            assert.deepEqual(readChromeSurfaceManifest(surfacesDir).data.surfaces, []);
            assert.deepEqual(await readProbeStats(), probesBeforeIncognito);
        } finally {
            await installWindowFixture("restore");
        }

        // Phase 5: Page zoom (1.25x), reflow + second bridge hit, and ambiguous viewports on Site A.
        await pageA.bringToFront();
        await sw.evaluate(async () => {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            if (tab?.id !== undefined) await chrome.tabs.setZoom(tab.id, 1.25);
        });
        const actZoom = await activateCapture("cap-zoom");
        assert.equal(actZoom.active, true);
        const zoomedSurface = readChromeSurfaceManifest(surfacesDir).data.surfaces[0];
        const zoomedBox = await pageA.evaluate(() => {
            const r = document.getElementById("buy-plan").getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
        });
        const zoomedRes = await postHit(
            (zoomedBox.x + zoomedBox.width * 0.5) * 1.25,
            (zoomedBox.y + zoomedBox.height * 0.5) * 1.25,
            zoomedSurface,
        );
        assert.equal(zoomedRes.status, 200);
        const zoomedHit = JSON.parse(zoomedRes.body);
        assert.equal(zoomedHit.selector, "#buy-plan");
        assert.ok(Math.abs(zoomedHit.webAnchor.boundingBox.width - zoomedBox.width) < 0.5);
        assert.ok(Math.abs(zoomedHit.frame.width - zoomedBox.width * 1.25) < 0.5);

        // Reset zoom while active -> mid-capture invalidation clears active surface cleanly.
        await sw.evaluate(async () => {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            if (tab?.id !== undefined) await chrome.tabs.setZoom(tab.id, 1.0);
        });
        await waitFor(() => readChromeSurfaceManifest(surfacesDir)?.data?.surfaces?.length === 0, {
            label: "zoom change invalidates active surface",
        });

        // Reflow: resize window + mutate layout + scroll -> activate -> verify replay + second hit.
        await setOuterWindowSize(820, 640);
        await setViewportOnly(cdpA, pageA, 820, 552);
        const reflowResult = await pageA.evaluate(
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
                };
            },
            { bundle: webAnchorBundle, capturedAnchor: anchor },
        );
        assert.equal(reflowResult.quality, "exact");
        assert.equal(reflowResult.sameElement, true);

        const actReflow = await activateCapture("cap-reflow");
        assert.equal(actReflow.active, true);
        const reflowSurface = readChromeSurfaceManifest(surfacesDir).data.surfaces[0];
        const secondHitRes = await postHit(
            reflowResult.resolvedX,
            reflowResult.resolvedY,
            reflowSurface,
        );
        assert.equal(secondHitRes.status, 200);
        const secondHit = JSON.parse(secondHitRes.body);
        assert.equal(secondHit.selector, "#buy-plan");
        assert.ok(Math.abs(secondHit.webAnchor.fx - anchor.fx) < 0.01);
        assert.ok(Math.abs(secondHit.webAnchor.fy - anchor.fy) < 0.01);
        assert.ok(Math.abs(secondHit.frame.x - reflowResult.liveRect.x) < 0.5);
        assert.ok(Math.abs(secondHit.frame.y - reflowResult.liveRect.y) < 0.5);

        // Ambiguous viewport (left side panel opened during capture -> 409 ambiguous_viewport,
        // and activation declined until closed).
        await setViewportOnly(cdpA, pageA, 520, 552);
        // The refusal ends the capture, also when it comes too late. Another hit on that surface
        // only gets `stale_surface`, so each new attempt needs a valid viewport and capture first.
        let sidePanelSurface = reflowSurface;
        let sidePanelCaptures = 0;
        const sidePanelHit = await retryUncounted(
            "hit test with a side panel",
            {
                ...HIT,
                timedOut: (res) =>
                    HIT.timedOut(res) ||
                    (res.status === 409 && JSON.parse(res.body).error === "stale_surface"),
            },
            () => sendHit(reflowResult.resolvedX, reflowResult.resolvedY, sidePanelSurface),
            async () => {
                await setViewportOnly(cdpA, pageA, 820, 552);
                sidePanelCaptures += 1;
                const again = await activateCapture(`cap-side-panel-${sidePanelCaptures}`);
                assert.equal(again.active, true);
                sidePanelSurface = readChromeSurfaceManifest(surfacesDir).data.surfaces[0];
                await setViewportOnly(cdpA, pageA, 520, 552);
            },
        );
        assert.equal(sidePanelHit.status, 409);
        assert.equal(JSON.parse(sidePanelHit.body).error, "ambiguous_viewport");
        await waitFor(() => readChromeSurfaceManifest(surfacesDir)?.data?.surfaces?.length === 0, {
            label: "manifest reverts to idle on left side panel",
        });
        const sideDeclined = await activateCapture("cap-side-declined");
        assert.equal(sideDeclined.active, false);
        assert.equal(sideDeclined.reason, "ambiguous_viewport");

        // Bottom-docked DevTools (vertical inset 300 > 152) -> declined on activation.
        await setViewportOnly(cdpA, pageA, 820, 340);
        const bottomDeclined = await activateCapture("cap-bottom-declined");
        assert.equal(bottomDeclined.active, false);
        assert.equal(bottomDeclined.reason, "ambiguous_viewport");

        // Restore viewport -> next activation recovers immediately!
        await setOuterWindowSize(1000, 700);
        await setViewportOnly(cdpA, pageA, 1000, 612);
        assert.equal((await activateCapture("cap-recovered")).active, true);
        const liveSurface = readChromeSurfaceManifest(surfacesDir).data.surfaces[0];

        // Phase 6: Unauthorized caller denial on LIVE companion (/hit-test AND /capture/activate).
        const liveUrl = new URL(liveSurface.hitTestUrl);
        const samplePayload = JSON.stringify({
            surfaceId: liveSurface.id,
            x: liveSurface.frame.x + 20,
            y: liveSurface.frame.y + 20,
            localX: 20,
            localY: 20,
        });
        for (const targetUrl of [liveSurface.hitTestUrl, control.activateUrl, control.deactivateUrl]) {
            assert.equal(
                (
                    await httpPostRaw({
                        url: targetUrl,
                        headers: { Host: liveUrl.host, "Content-Type": "application/json" },
                        body: samplePayload,
                    })
                ).status,
                401,
            );
            assert.equal(
                (
                    await httpPostRaw({
                        url: targetUrl,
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
                        url: targetUrl,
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
                        url: targetUrl,
                        method: "GET",
                        headers: {
                            Host: liveUrl.host,
                            Authorization: `Bearer ${liveSurface.token}`,
                        },
                    })
                ).status,
                405,
            );
        }

        // Phase 7: Navigation invalidation during active capture (SPA pushState + full navigation).
        await pageA.evaluate(() => {
            history.pushState({}, "", "/pricing/details?secret=999#frag");
        });
        await waitFor(() => readChromeSurfaceManifest(surfacesDir)?.data?.surfaces?.length === 0, {
            label: "SPA pushState invalidates active surface",
        });
        assert.equal((await postHit(20, 20, liveSurface)).status, 409);

        assert.equal((await activateCapture("cap-spa")).active, true);
        const spaSurface = readChromeSurfaceManifest(surfacesDir).data.surfaces[0];
        await pageA.goto(`${siteAOrigin}/checkout`, { waitUntil: "networkidle" });
        await waitFor(() => readChromeSurfaceManifest(surfacesDir)?.data?.surfaces?.length === 0, {
            label: "full navigation invalidates active surface",
        });
        assert.equal((await postHit(20, 20, spaSurface)).status, 409);

        assert.equal((await activateCapture("cap-checkout")).active, true);
        const checkoutSurface = readChromeSurfaceManifest(surfacesDir).data.surfaces[0];
        const orderBox = await pageA.locator("#place-order").boundingBox();
        const checkoutRes = await postHit(
            orderBox.x + orderBox.width / 2,
            orderBox.y + orderBox.height / 2,
            checkoutSurface,
        );
        assert.equal(checkoutRes.status, 200);
        const checkoutHit = JSON.parse(checkoutRes.body);
        assert.equal(checkoutHit.selector, "#place-order");
        assert.equal(checkoutHit.documentUrl, `${siteAOrigin}/checkout`);
        await deactivateCapture("cap-checkout");

        // Phase 8: Restricted pages fallback (about:blank, chrome://version, extension page).
        const restrictedPage = await context.newPage();
        for (const restrictedUrl of [
            "about:blank",
            "chrome://version/",
            `chrome-extension://${actualExtId}/popup.html`,
        ]) {
            await restrictedPage.goto(restrictedUrl);
            await restrictedPage.bringToFront();
            const restrictedAct = await activateCapture(`cap-restricted-${restrictedUrl}`);
            assert.equal(
                restrictedAct.active,
                false,
                `Restricted URL ${restrictedUrl} must decline activation`,
            );
            assert.deepEqual(readChromeSurfaceManifest(surfacesDir).data.surfaces, []);
        }
        await restrictedPage.close();

        // Phase 9: Per-site withholding / revocation by Chrome (shipped manifest UNCHANGED!).
        // Configure Chrome's real site access via chrome://extensions/?id=<id> or Preferences
        // withholding so Site A stays allowed while Site B is withheld.
        await pageB.bringToFront();
        const extSettingsPage = await context.newPage();
        await extSettingsPage.goto(`chrome://extensions/?id=${actualExtId}`, {
            waitUntil: "domcontentloaded",
        });
        const restrictedViaChrome = await extSettingsPage.evaluate(
            async ({ extId, allowedOriginPattern }) => {
                if (!chrome.developerPrivate?.updateExtensionConfiguration) return false;
                await chrome.developerPrivate.updateExtensionConfiguration({
                    extensionId: extId,
                    hostAccess: "ON_SPECIFIC_SITES",
                });
                await chrome.developerPrivate.addHostPermission(extId, allowedOriginPattern);
                return true;
            },
            { extId: actualExtId, allowedOriginPattern: "http://127.0.0.1/*" },
        );
        await extSettingsPage.close();
        assert.equal(
            restrictedViaChrome,
            true,
            "Must exercise real Chrome developerPrivate per-site withholding on shipped manifest",
        );

        // Site B (localhost) is now withheld by Chrome -> activation MUST fail with permission_denied and ZERO probes!
        await pageB.bringToFront();
        const statsBeforeWithheld = await readProbeStats();
        const withheldAct = await activateCapture("cap-withheld-site-b");
        assert.equal(withheldAct.active, false);
        assert.equal(withheldAct.reason, "permission_denied");
        assert.deepEqual(readChromeSurfaceManifest(surfacesDir).data.surfaces, []);
        assert.deepEqual(
            await readProbeStats(),
            statsBeforeWithheld,
            "Withheld site must trigger ZERO executeScript probes",
        );

        // Site A (127.0.0.1) is still granted by Chrome -> activation MUST succeed!
        await pageA.bringToFront();
        const stillAllowedAct = await activateCapture("cap-allowed-site-a");
        assert.equal(stillAllowedAct.active, true);
        await deactivateCapture("cap-allowed-site-a");

        // Restore ON_ALL_SITES for remaining pause/resume checks.
        const extRestorePage = await context.newPage();
        await extRestorePage.goto(`chrome://extensions/?id=${actualExtId}`, {
            waitUntil: "domcontentloaded",
        });
        await extRestorePage.evaluate(async (extId) => {
            await chrome.developerPrivate.updateExtensionConfiguration({
                extensionId: extId,
                hostAccess: "ON_ALL_SITES",
            });
        }, actualExtId);
        await extRestorePage.close();

        // Phase 10: Optional pause toggle removes manifest completely & resume restores idle control.
        const popupPage = await context.newPage();
        await popupPage.goto(`chrome-extension://${actualExtId}/popup.html`);
        const paused = await popupPage.evaluate(() =>
            chrome.runtime.sendMessage({ type: "popup_set_enabled", enabled: false }),
        );
        assert.equal(paused.ok, true);
        await popupPage.close();
        await waitFor(() => readChromeSurfaceManifest(surfacesDir) === null, {
            label: "manifest removed when bridge paused",
        });

        const popupPage2 = await context.newPage();
        await popupPage2.goto(`chrome-extension://${actualExtId}/popup.html`);
        const resumed = await popupPage2.evaluate(() =>
            chrome.runtime.sendMessage({ type: "popup_set_enabled", enabled: true }),
        );
        assert.equal(resumed.ok, true);
        await popupPage2.close();
        const resumedManifest = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(surfacesDir);
                return m && m.data.control ? m : null;
            },
            { label: "idle manifest restored after resume" },
        );
        assert.deepEqual(resumedManifest.data.surfaces, []);

        // Close Chrome -> clean exit removes manifest.
        await context.close();
        context = null;
        await waitFor(() => readChromeSurfaceManifest(surfacesDir) === null, {
            label: "manifest cleaned up on Chrome exit",
        });

        // Remove, like Settings: the manifest and the folder go.
        rmSync(installed.manifestPath);
        rmSync(installDir, { recursive: true, force: true });

        // Phase 11: an existing unpacked 0.1.0 extension upgrades in place, in the same folder, with the same ID.
        const upgradeUserDataDir = join(tempRoot, "upgrade-profile");
        const upgradeInstallDir = join(tempRoot, "upgrade-bridge");
        const upgradeManifestDir = join(upgradeUserDataDir, "NativeMessagingHosts");
        const upgradeSurfacesDir = join(tempRoot, "upgrade-surfaces");
        const upgradeEnv = { ...process.env, ANNOTATOR_SURFACES_DIR: upgradeSurfacesDir };
        const stableExtDir = join(upgradeInstallDir, "extension");
        mkdirSync(stableExtDir, { recursive: true });

        // Seed a 0.1.0 unpacked extension at the stable install path with legacy optional_host_permissions.
        writeFileSync(
            join(stableExtDir, "manifest.json"),
            JSON.stringify(
                {
                    manifest_version: 3,
                    name: "Annotator Chrome Bridge",
                    version: "0.1.0",
                    description: "Optional opt-in DOM anchor bridge for Annotator on macOS.",
                    permissions: ["activeTab", "nativeMessaging", "scripting", "storage"],
                    optional_host_permissions: ["http://*/*", "https://*/*"],
                    incognito: "not_allowed",
                    background: { service_worker: "background.js", type: "module" },
                },
                null,
                2,
            ),
        );
        writeFileSync(
            join(stableExtDir, "background.js"),
            `chrome.storage.local.set({ bridgeEnabled: true, allowedOrigins: ["http://legacy.example"] });\n`,
        );
        const expectedUpgradeExtId = computeExtensionIdFromPath(stableExtDir);

        upgradeContext = await chromium.launchPersistentContext(upgradeUserDataDir, {
            executablePath,
            headless: false,
            viewport: null,
            env: upgradeEnv,
            args: [
                "--headless=new",
                    "--window-size=1000,700",
                `--disable-extensions-except=${stableExtDir}`,
                `--load-extension=${stableExtDir}`,
                "--no-first-run",
                "--no-default-browser-check",
            ],
        });
        let [sw01] = upgradeContext.serviceWorkers();
        if (!sw01) sw01 = await upgradeContext.waitForEvent("serviceworker", { timeout: 10_000 });
        assert.equal(await sw01.evaluate(() => chrome.runtime.id), expectedUpgradeExtId);
        assert.equal(await sw01.evaluate(() => chrome.runtime.getManifest().version), "0.1.0");
        await waitFor(
            async () => {
                const stored = await sw01.evaluate(() => chrome.storage.local.get(null));
                return Array.isArray(stored.allowedOrigins) && stored.allowedOrigins.length === 1;
            },
            { label: "0.1.0 legacy storage seeded" },
        );

        // The app updates the setup while Chrome is running: same folder, new files.
        const upgraded = setUpHelper({ extensionPath: stableExtDir, manifestDir: upgradeManifestDir });
        assert.equal(
            upgraded.extensionId,
            expectedUpgradeExtId,
            "Upgraded 0.2.0 must keep the exact same unpacked Extension ID",
        );

        // Click Reload on chrome://extensions (developerPrivate.reload) with Developer mode enabled
        // — exact existing unpacked 0.1.0 user upgrade action!
        const upgradeExtPage = await upgradeContext.newPage();
        await upgradeExtPage.goto(`chrome://extensions/?id=${expectedUpgradeExtId}`, {
            waitUntil: "domcontentloaded",
        });
        await upgradeExtPage.evaluate(async (extId) => {
            await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
            await chrome.developerPrivate.reload(extId, { failQuietly: false });
        }, expectedUpgradeExtId);
        const upgradeExtInfo = await waitFor(
            async () => {
                const info = await upgradeExtPage.evaluate(async (extId) => {
                    const i = await chrome.developerPrivate.getExtensionInfo(extId);
                    return {
                        id: i.id,
                        version: i.version,
                        state: i.state,
                        hostAccess: i.permissions?.runtimeHostPermissions?.hostAccess,
                        hasAllHosts: i.permissions?.runtimeHostPermissions?.hasAllHosts,
                        disableReasons: i.disableReasons,
                    };
                }, expectedUpgradeExtId);
                return info.version === "0.2.0" && !info.disableReasons?.reloading ? info : null;
            },
            { label: "0.2.0 extension active after live reload" },
        );
        await upgradeExtPage.close();
        assert.equal(upgradeExtInfo.id, expectedUpgradeExtId);
        assert.equal(upgradeExtInfo.version, "0.2.0");
        assert.equal(upgradeExtInfo.state, "ENABLED");
        assert.equal(upgradeExtInfo.hostAccess, "ON_ALL_SITES");
        assert.equal(upgradeExtInfo.hasAllHosts, true);

        const upgradeIdle = await waitFor(
            () => {
                const m = readChromeSurfaceManifest(upgradeSurfacesDir);
                return m && m.data.control ? m : null;
            },
            { label: "upgraded 0.2.0 idle manifest after live reload" },
        );
        const sw02 = await waitFor(
            async () => {
                for (const worker of upgradeContext.serviceWorkers()) {
                    try {
                        const v = await worker.evaluate(() => chrome.runtime.getManifest().version);
                        if (v === "0.2.0") return worker;
                    } catch {
                        // Ignore shutting-down 0.1.0 worker.
                    }
                }
                return null;
            },
            { label: "reloaded 0.2.0 service worker" },
        );
        const migratedStorage = await sw02.evaluate(() => chrome.storage.local.get(null));
        assert.equal(
            migratedStorage.allowedOrigins,
            undefined,
            "Legacy 0.1.0 allowedOrigins must be cleared on upgrade",
        );

        // Fresh Site B works immediately on the reloaded 0.2.0 extension with zero popup clicks!
        const upgPage = upgradeContext.pages()[0] ?? (await upgradeContext.newPage());
        const upgCdp = await upgradeContext.newCDPSession(upgPage);
        await setViewportOnly(upgCdp, upgPage, 1000, 612);
        await upgPage.goto(`${siteBOrigin}/dashboard`, { waitUntil: "networkidle" });
        const upgActRes = await retryLate(
            "activation cap-upgrade-site-b",
            ACTIVATION,
            () =>
                httpPostRaw({
                    url: upgradeIdle.data.control.activateUrl,
                    headers: {
                        Host: new URL(upgradeIdle.data.control.activateUrl).host,
                        Authorization: `Bearer ${upgradeIdle.data.control.token}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({ captureId: "cap-upgrade-site-b" }),
                }),
        );
        assert.equal(upgActRes.status, 200);
        assert.equal(JSON.parse(upgActRes.body).active, true);
        const upgSurface = readChromeSurfaceManifest(upgradeSurfacesDir).data.surfaces[0];
        const upgBtnBox = await upgPage.locator("#deploy-btn").boundingBox();
        const upgHitRes = await retryLate(
            "hit test after the upgrade",
            HIT,
            () =>
                sendHit(
                    upgBtnBox.x + upgBtnBox.width / 2,
                    upgBtnBox.y + upgBtnBox.height / 2,
                    upgSurface,
                ),
        );
        assert.equal(upgHitRes.status, 200);
        assert.equal(JSON.parse(upgHitRes.body).selector, "#deploy-btn");

        await upgradeContext.close();
        upgradeContext = null;

        console.log(
            `Chrome bridge E2E passed (hit latency: ${latencyMs} ms, shipped-manifest-unchanged/2-unrelated-sites/identical-bounds-twin-switch+incognito+popup+mismatch+ambiguous-negative-proofs/0-idle-probes/0-idle-urls/88pt-chrome/zoom/reflow+2nd-hit/ambiguous-viewport/shadow/iframe/redaction/nav-invalidation/restricted+withheld-fallback/pause+resume/0.1.0->0.2.0-upgrade[${upgradeExtInfo.state},${upgradeExtInfo.hostAccess}]/auth-denial/uninstall verified)`,
        );
    } finally {
        if (context) await context.close().catch(() => {});
        if (upgradeContext) await upgradeContext.close().catch(() => {});
        await siteAServer.close();
        await siteBServer.close();
        rmSync(tempRoot, { recursive: true, force: true });
    }
}

try {
    await run();
} catch (error) {
    if (process.env.GITHUB_ACTIONS === "true") {
        // Show the cause on the check itself. The required check is a gate without this log.
        const text = String(error?.stack ?? error).slice(0, 2000);
        const escaped = text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
        console.log(`::error title=Chrome end-to-end test::${escaped}`);
    }
    throw error;
}
