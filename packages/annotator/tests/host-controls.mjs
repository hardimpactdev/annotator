import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
const browser = await chromium.launch();
try {
    const page = await browser.newPage();
    const errors = [];
    let stored = [];
    const deletes = [];
    let removesWebPages = true;
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("https://host.test/**", async (route) => {
        if (route.request().url().endsWith("/index.js")) {
            await route.fulfill({
                contentType: "text/javascript",
                body: await readFile(new URL("../dist/index.js", import.meta.url)),
            });
        } else if (new URL(route.request().url()).pathname.startsWith("/annotations")) {
            const url = new URL(route.request().url());
            if (route.request().method() === "DELETE") {
                deletes.push([url.pathname, Object.fromEntries(url.searchParams)]);
                const id = url.pathname.split("/")[2];
                stored = stored.filter((a) =>
                    id ? a.id !== id : a.pathname !== url.searchParams.get("pathname"),
                );
            }
            await route.fulfill({
                json: { data: stored, meta: { removesBySite: true, removesWebPages } },
            });
        } else {
            await route.fulfill({
                contentType: "text/html",
                body: '<h1>Host toolbar</h1><script type="module">import * as api from "/index.js"; window.api=api; window.handle=api.mountAnnotation({floatingControl:false,dictation:{provider:"none"}});</script>',
            });
        }
    });
    await page.goto("https://host.test");
    await page.waitForFunction(() => window.api);
    assert.equal(await page.locator("[data-annotation-fab]").count(), 0);
    const result = await page.evaluate(() => {
        const api = window.api;
        const first = api.getAnnotationState();
        const stable = first === api.getAnnotationState();
        let notifications = 0;
        const stop = api.subscribeAnnotationState(() => notifications++);
        api.setAnnotationMode(true);
        const active = api.getAnnotationState().active;
        stop();
        const before = notifications;
        api.setAnnotationMode(false);
        api.saveAnnotationSettings({ mode: "server", serviceUrl: "/annotations" });
        window.handle.destroy();
        window.handle = api.mountAnnotation({
            floatingControl: false,
            dictation: { provider: "none" },
        });
        return {
            stable,
            active,
            notified: before > 0,
            unsubscribed: notifications === before,
            settings: api.getAnnotationSettings(),
        };
    });
    assert.deepEqual(result, {
        stable: true,
        active: true,
        notified: true,
        unsubscribed: true,
        settings: { mode: "server", serviceUrl: "/annotations" },
    });
    // Removing the page's annotations keeps the annotations of other pages.
    stored = [
        { id: "here", comment: "Fix the title", status: "todo", revision: 1, pathname: "/" },
        {
            id: "other-page",
            comment: "Fix the menu",
            status: "todo",
            revision: 1,
            pathname: "/other",
        },
    ];
    await page.evaluate(() =>
        window.api.saveAnnotationSettings({ mode: "server", serviceUrl: "/annotations" }),
    );
    await page.waitForFunction(() => window.api.getAnnotationState().pageCount === 1);
    await page.evaluate(() => window.api.clearPageAnnotations());
    await page.waitForFunction(() => window.api.getAnnotationState().pageCount === 0);
    assert.deepEqual(
        stored.map((a) => a.id),
        ["other-page"],
    );
    assert.deepEqual(deletes, [["/annotations", { pathname: "/", origin: "https://host.test" }]]);

    // A server with site removal may still include native records in a page delete.
    removesWebPages = false;
    const pin = {
        comment: "Shared root",
        status: "todo",
        revision: 1,
        pathname: "/",
        url: "https://host.test/",
    };
    stored = [
        { ...pin, id: "here-again" },
        { ...pin, id: "native", native: { window: { title: "Other app" } } },
        { ...pin, id: "remote", url: "https://other.test/" },
        { ...pin, id: "unknown", url: "no origin" },
        { ...pin, id: "other", pathname: "/other", url: "https://host.test/other" },
    ];
    const removed = page.waitForResponse(
        (response) =>
            response.request().method() === "DELETE" && response.url().endsWith("/here-again"),
    );
    await page.evaluate(() => window.api.clearPageAnnotations());
    await removed;
    assert.deepEqual(deletes.slice(1), [["/annotations/here-again", {}]]);
    assert.deepEqual(
        stored.map((a) => a.id),
        ["native", "remote", "unknown", "other"],
    );
    await page.evaluate(() => window.handle.destroy());
    assert.equal(await page.locator("#laravel-toolbar-annotation-host").count(), 0);
    assert.deepEqual(errors, []);
    console.log(
        "Host controls: hidden pill, stable snapshots, subscriptions, saved settings, page count, remove page, remount and teardown passed.",
    );
} finally {
    await browser.close();
}
