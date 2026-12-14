import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

let revision = 0;
let annotation;
let queueRecords = [];
let discoveryService = "@nckrtl/annotator";
/** DELETE requests to the queue server, which acts like one from before site removal. */
const queueDeletes = [];
const streams = new Set();
let subscriptions = 0;
const send = () => {
    for (const stream of streams) stream.write(`data: ${revision}\n\n`);
};
// A host transport over plain HTTP plus server-sent events.
const transportPage = `<h1 style="padding:80px">Test target</h1><script type="module">
import { mountAnnotation } from "/index.js";
const json = async (response) => {
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || "HTTP " + response.status);
    return body;
};
let thread = sessionStorage.getItem("remote-thread") ?? "test-thread";
mountAnnotation({
    transports: [{
        id: "remote",
        label: "Remote",
        check: async () => (await json(await fetch("/status"))).enabled
            ? { state: "available", reason: "" }
            : { state: "unavailable", reason: "Remote disabled" },
        submit: async (annotation) => {
            if (!thread) throw new Error("Enter a thread ID or choose another mode.");
            return (await json(await fetch("/annotations", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...annotation, threadId: thread }),
            }))).data;
        },
        list: async () => (await json(await fetch("/annotations"))).data,
        subscribe: (refresh) => {
            const source = new EventSource("/events");
            source.onopen = refresh;
            source.onmessage = refresh;
            return { stop: () => source.close(), live: () => source.readyState === EventSource.OPEN };
        },
        fields: [{
            id: "remote-thread",
            label: "Thread ID",
            value: () => thread,
            save: (value) => { thread = value; sessionStorage.setItem("remote-thread", value); },
        }],
    }],
    metadata: () => ({ session: "s-1" }),
    dictation: { autoStart: false },
});
</script>`;
const update = (status) => {
    annotation = { ...annotation, status, revision: ++revision };
    send();
};
const server = createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (url.pathname === "/index.js") {
        response.setHeader("Content-Type", "text/javascript");
        response.end(await readFile(new URL("../dist/index.js", import.meta.url)));
    } else if (["/discover", "/explicit"].includes(url.pathname)) {
        response.setHeader("Content-Type", "text/html");
        response.end(
            `<h1>Queue target</h1><script type="module">import { mountAnnotation } from "/index.js"; mountAnnotation({${url.pathname === "/explicit" ? 'serverUrl:"/queue/annotations",' : 'discoverServerUrl:"/queue/annotations",'}dictation:{autoStart:false}});</script>`,
        );
    } else if (url.pathname.startsWith("/queue/annotations") && request.method === "DELETE") {
        queueDeletes.push(url.pathname + url.search);
        const id = url.pathname.slice("/queue/annotations/".length);
        // Like an older server: without an id, everything goes.
        queueRecords = id ? queueRecords.filter((record) => record.id !== id) : [];
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ data: { removedIds: [id] } }));
    } else if (url.pathname === "/queue/annotations") {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ data: queueRecords, meta: { service: discoveryService } }));
    } else if (url.pathname === "/status") {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ enabled: true }));
    } else if (url.pathname === "/events") {
        subscriptions++;
        response.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-store",
        });
        response.write("retry: 100\n\n");
        streams.add(response);
        request.on("close", () => streams.delete(response));
    } else if (url.pathname === "/annotations") {
        if (request.method === "POST") {
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            annotation = {
                ...JSON.parse(Buffer.concat(chunks)),
                revision: ++revision,
                status: "pending",
                delivery: "queued",
            };
            send();
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify({ data: annotation }));
        } else {
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify({ data: annotation ? [annotation] : [] }));
        }
    } else {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(transportPage);
    }
});
const closeStreams = () => {
    for (const stream of streams) stream.end();
    streams.clear();
};
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
let local;
try {
    // A live subscription replaces the 15-second poll; a hidden tab never polls.
    const quiet = await browser.newContext();
    await quiet.clock.install();
    const watcher = await quiet.newPage();
    let reads = 0;
    watcher.on("request", (request) => {
        if (new URL(request.url()).pathname === "/annotations" && request.method() === "GET")
            reads++;
    });
    const subscribed = subscriptions;
    await watcher.goto(origin);
    for (let tries = 0; subscriptions === subscribed && tries < 100; tries++)
        await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(subscriptions > subscribed, "the watcher subscribes");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const settled = reads;
    await watcher.clock.runFor(60_000);
    assert.equal(reads, settled, "a live subscription stops the periodic fetch");
    closeStreams();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await watcher.clock.runFor(1_000);
    const reconnecting = reads;
    await watcher.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    });
    await watcher.clock.runFor(60_000);
    assert.ok(reads - reconnecting <= 1, "a hidden tab does not poll");
    await quiet.close();

    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(origin);
    await page.getByRole("button", { name: "Enter annotation mode" }).click();
    await page.locator("h1").click();
    await page.locator("textarea").fill("Make this title smaller");
    const delivered = page.waitForResponse(
        (response) =>
            response.url() === `${origin}/annotations` && response.request().method() === "POST",
    );
    await page.locator("[data-annotation-submit]").click();
    await delivered;
    await page.locator("[data-annotation-marker]").waitFor();
    assert.equal(annotation.threadId, "test-thread");
    assert.equal(annotation.webAnchor.version, 1);
    assert.equal(annotation.webAnchor.connAnchor.v, 1);
    assert.deepEqual(annotation.metadata, {
        session: "s-1",
        connAnchor: annotation.webAnchor.connAnchor,
    });
    const other = await context.newPage();
    await other.goto(origin);
    await other.getByRole("button", { name: "Enter annotation mode" }).click();
    await other.locator("[data-annotation-marker]").waitFor();
    update("in_progress");
    await page.getByRole("button", { name: "In progress annotation 1" }).waitFor();
    await other.getByRole("button", { name: "In progress annotation 1" }).waitFor();
    await page.reload();
    await page.getByRole("button", { name: "Enter annotation mode" }).click();
    await page.getByRole("button", { name: "In progress annotation 1" }).waitFor();
    const before = subscriptions;
    closeStreams();
    annotation = { ...annotation, status: "pending", revision: ++revision };
    await page.getByRole("button", { name: "Edit annotation 1" }).waitFor();
    assert.ok(subscriptions > before, "the stream reconnects and fetches missed state");
    update("resolved");
    await page.locator("[data-annotation-marker]").waitFor({ state: "detached" });
    await other.locator("[data-annotation-marker]").waitFor({ state: "detached" });
    await page.reload();
    await page.getByRole("button", { name: "Enter annotation mode" }).click();
    assert.equal(await page.locator("[data-annotation-marker]").count(), 0);
    annotation = { ...annotation, id: "cancelled-note", status: "pending", revision: ++revision };
    send();
    await page.locator("[data-annotation-marker]").waitFor();
    update("cancelled");
    await page.locator("[data-annotation-marker]").waitFor({ state: "detached" });
    await page.reload();
    await page.getByRole("button", { name: "Enter annotation mode" }).click();
    assert.equal(await page.locator("[data-annotation-marker]").count(), 0);
    await page.getByRole("button", { name: "Annotation settings", exact: true }).click();
    await page.getByLabel("Delivery mode", { exact: true }).selectOption("server");
    await page.getByLabel("Annotation server URL", { exact: true }).fill("javascript:alert(1)");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("alert").waitFor();
    await page.getByLabel("Annotation server URL", { exact: true }).fill("/annotations");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.reload();
    await page.getByRole("button", { name: "Annotation settings", exact: true }).click();
    assert.equal(
        await page.getByLabel("Annotation server URL", { exact: true }).inputValue(),
        "/annotations",
    );
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    local = spawn(process.execPath, [
        "bin/serve.mjs",
        "serve",
        "--allow-origin",
        new URL(page.url()).origin,
    ]);
    const localUrl = await new Promise((resolve, reject) => {
        let output = "";
        const timeout = setTimeout(() => reject(new Error("Local server startup timed out")), 5000);
        local.stdout.on("data", (data) => {
            output += data;
            const match = output.match(/Annotation server URL: (\S+)/);
            if (match) {
                clearTimeout(timeout);
                resolve(match[1]);
            }
        });
    });
    await page.getByRole("button", { name: "Annotation settings", exact: true }).click();
    await page.getByLabel("Annotation server URL", { exact: true }).fill(localUrl);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    // Local server mode never subscribes through the host transport.
    const realtimeRequests = [];
    page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/events") realtimeRequests.push(request.url());
    });
    await page.reload();
    await page.locator("h1").click();
    if (
        await page.getByRole("button", { name: "Enter annotation mode", exact: true }).isVisible()
    ) {
        await page.getByRole("button", { name: "Enter annotation mode", exact: true }).click();
        await page.locator("h1").click();
    }
    await page.route(localUrl, (route) =>
        route.request().method() === "POST" ? route.abort("connectionrefused") : route.continue(),
    );
    await page.locator("textarea").fill("Local only");
    await page.locator("[data-annotation-submit]").click();
    await page.locator("[data-annotation-marker]").waitFor();
    await page.getByRole("button", { name: "Edit annotation 1", exact: true }).click();
    await page
        .getByText("Could not save annotation to the local server.", { exact: false })
        .waitFor();
    assert.equal(
        await page.getByRole("button", { name: "Retry delivery", exact: true }).count(),
        0,
    );
    await page.unroute(localUrl);
    const saved = page.waitForResponse(
        (response) => response.url() === localUrl && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Retry save", exact: true }).click();
    assert.equal((await saved).status(), 201);
    await page
        .getByRole("button", { name: "Retry save", exact: true })
        .waitFor({ state: "detached" });
    const list = await (await fetch(localUrl)).json();
    assert.equal(list.data.length, 1);
    assert.equal(list.data[0].comment, "Local only");
    assert.equal(list.data[0].threadId, undefined, "Server mode skips the transport");
    assert.deepEqual(
        list.data[0].metadata,
        { session: "s-1", connAnchor: list.data[0].webAnchor.connAnchor },
        "Metadata reaches the server",
    );
    assert.notEqual(annotation.comment, "Local only", "Local submissions bypass the transport");
    // An edit of a saved pin reaches the server and stays on the pin.
    const edited = page.waitForResponse(
        (response) => response.url() === localUrl && response.request().method() === "POST",
    );
    await page.locator("textarea").fill("Local edited");
    await page.locator("[data-annotation-submit]").click();
    assert.equal((await edited).status(), 200);
    assert.equal((await (await fetch(localUrl)).json()).data[0].comment, "Local edited");
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "Edit annotation 1", exact: true }).click();
    assert.equal(await page.locator("textarea").inputValue(), "Local edited");
    const status = async (value) =>
        fetch(`${localUrl}/${list.data[0].id}/status`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: value }),
        });
    await status("in_progress");
    await page.getByRole("button", { name: "In progress annotation 1" }).waitFor({ timeout: 5000 });
    // The server refuses an edit of claimed work. The pin keeps the new text and says why,
    // also after later lists, until the server has something newer.
    await page.locator("textarea").fill("Too late");
    await page.locator("[data-annotation-submit]").click();
    await page.waitForTimeout(1500);
    await page.getByRole("button", { name: "In progress annotation 1" }).click();
    assert.equal(await page.locator("textarea").inputValue(), "Too late");
    await page.getByText("It can no longer be edited.", { exact: false }).waitFor();
    assert.equal((await (await fetch(localUrl)).json()).data[0].comment, "Local edited");
    const transition = async (action, fields) => {
        const response = await fetch(`${localUrl}/${action}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: list.data[0].id, ...fields }),
        });
        assert.equal(response.status, 200);
        return (await response.json()).data;
    };
    await transition("release", { question: true, summary: "Which color?" });
    const questionPin = page.getByRole("button", { name: "Question annotation 1", exact: true });
    await questionPin.waitFor({ timeout: 5000 });
    assert.equal(await questionPin.getAttribute("title"), "Question: Which color?");
    const claimedQuestion = await transition("claim", {});
    assert.equal(claimedQuestion.question, undefined);
    assert.equal(claimedQuestion.summary, undefined);
    const claimedPin = page.getByRole("button", { name: "In progress annotation 1", exact: true });
    await claimedPin.waitFor({ timeout: 5000 });
    assert.equal(
        await claimedPin.getAttribute("title"),
        "In progress: Local edited",
        "Live claim clears the question without reloading",
    );
    assert.equal(await questionPin.count(), 0);
    const cachedClaim = await page.evaluate(
        (id) =>
            Object.keys(localStorage)
                .filter((key) => key.startsWith("toolbar-annotations-"))
                .flatMap((key) => JSON.parse(localStorage.getItem(key)))
                .find((record) => record.id === id),
        list.data[0].id,
    );
    assert.equal(cachedClaim.question, undefined);
    assert.equal(cachedClaim.summary, undefined);
    await page.reload();
    await page.getByRole("button", { name: "Enter annotation mode" }).click();
    await page.getByRole("button", { name: "In progress annotation 1" }).waitFor();
    await transition("complete", {});
    await page.locator("[data-annotation-marker]").waitFor({ state: "detached", timeout: 5000 });
    assert.deepEqual(realtimeRequests, [], "Local mode ignores the host transport's stream");
    await page.getByRole("button", { name: "Annotation settings", exact: true }).click();
    const stopped = new Promise((resolve) => local.once("exit", resolve));
    local.kill("SIGTERM");
    await stopped;
    await page.reload();
    await page.getByRole("button", { name: "Annotation settings", exact: true }).click();
    await page.getByText(/Server unavailable/).waitFor({ timeout: 5000 });
    await page.getByLabel("Delivery mode", { exact: true }).selectOption("remote");
    await page.getByLabel("Thread ID", { exact: true }).fill("");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.reload();
    await page.getByRole("button", { name: "Annotation settings", exact: true }).click();
    assert.equal(await page.getByLabel("Delivery mode", { exact: true }).inputValue(), "remote");
    assert.equal(await page.getByLabel("Thread ID", { exact: true }).inputValue(), "");
    const oldAnnotation = JSON.stringify(annotation);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "Enter annotation mode", exact: true }).click();
    await page.locator("h1").click();
    await page.locator("textarea").fill("No thread means no delivery");
    await page.locator("[data-annotation-submit]").click();
    assert.equal(JSON.stringify(annotation), oldAnnotation, "An empty thread does not deliver");
    await page.evaluate(() => {
        sessionStorage.setItem(
            "annotate:service",
            JSON.stringify({ mode: "browser", serviceUrl: "" }),
        );
    });
    await page.reload();
    await page.getByRole("button", { name: "Annotation settings", exact: true }).click();
    assert.equal(await page.getByLabel("Delivery mode", { exact: true }).inputValue(), "server");
    assert.deepEqual(
        await page.getByLabel("Delivery mode", { exact: true }).locator("option").allTextContents(),
        ["Local server", "Remote"],
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Enter the annotation server URL." }).waitFor();
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    const outboundPosts = [];
    page.on("request", (request) => {
        if (request.method() === "POST") outboundPosts.push(request.url());
    });
    await page.getByRole("button", { name: "Enter annotation mode", exact: true }).click();
    await page.locator("h1").click({ position: { x: 10, y: 10 } });
    await page.locator("textarea").fill("Needs a server URL");
    await page.locator("[data-annotation-submit]").click();
    await page.getByRole("button", { name: "Edit annotation 2", exact: true }).click();
    await page
        .getByText("Enter the annotation server URL in settings.", { exact: false })
        .waitFor();
    assert.deepEqual(outboundPosts, [], "Missing local URL never falls back to host delivery");
    const queueContext = await browser.newContext();
    const queuePage = await queueContext.newPage();
    queueRecords = [
        {
            id: "queue-pin",
            number: 3,
            revision: 1,
            comment: "Clarify this",
            question: true,
            summary: "Which color?",
            status: "todo",
            pathname: "/discover",
            x: 50,
            y: 80,
            timestamp: Date.now(),
        },
    ];
    await queuePage.goto(`${origin}/discover`);
    await queuePage.getByRole("button", { name: "Enter annotation mode", exact: true }).click();
    await queuePage.getByRole("button", { name: "Question annotation 3", exact: true }).waitFor();
    assert.match(
        await queuePage.locator("[data-annotation-marker]").getAttribute("title"),
        /Which color/,
    );
    await queuePage.evaluate(() => {
        const stale = { id: "stale", comment: "Replaced store", timestamp: Date.now() };
        localStorage.setItem("toolbar-annotations-/other", JSON.stringify([stale]));
    });
    queueRecords = [];
    await queuePage.reload();
    await queuePage.getByRole("button", { name: "Enter annotation mode", exact: true }).click();
    await queuePage.waitForFunction(
        () => localStorage.getItem("toolbar-annotations-/other") === "[]",
    );
    assert.equal(
        await queuePage.locator("[data-annotation-marker]").count(),
        0,
        "Missing server records remove stale pins without deletedIds",
    );
    assert.deepEqual(
        await queuePage.evaluate(() =>
            JSON.parse(localStorage.getItem("toolbar-annotations-/discover")),
        ),
        [],
    );
    queueRecords = [
        {
            id: "explicit-pin",
            number: 4,
            revision: 1,
            comment: "Explicit host",
            status: "todo",
            pathname: "/explicit",
            x: 50,
            y: 80,
            timestamp: Date.now(),
        },
    ];
    await queuePage.goto(`${origin}/explicit`);
    await queuePage.getByRole("button", { name: "Enter annotation mode", exact: true }).click();
    await queuePage.getByRole("button", { name: "Edit annotation 4", exact: true }).waitFor();
    // The bin removes this site's annotations. This server cannot do that in one request,
    // so the page removes them one by one and leaves other sites and apps alone.
    queueRecords = [
        { ...queueRecords[0], url: `${origin}/explicit` },
        { ...queueRecords[0], id: "other-site", number: 5, url: "https://other.test/explicit" },
        { ...queueRecords[0], id: "desktop", number: 6, url: "app://com.apple.mail" },
    ];
    await queuePage.getByRole("button", { name: "Clear all annotations" }).click();
    await queuePage.waitForFunction(
        () =>
            !document
                .querySelector("#laravel-toolbar-annotation-host")
                .shadowRoot.querySelector("[data-annotation-marker]"),
    );
    assert.deepEqual(queueDeletes, ["/queue/annotations/explicit-pin"]);
    assert.deepEqual(
        queueRecords.map((record) => record.id),
        ["other-site", "desktop"],
    );
    discoveryService = "not-annotator";
    const refusedPage = await queueContext.newPage();
    await refusedPage.goto(`${origin}/discover`);
    await refusedPage.getByRole("button", { name: "Annotation settings", exact: true }).click();
    assert.equal(
        await refusedPage.getByLabel("Annotation server URL", { exact: true }).inputValue(),
        "",
        "Discovery refuses an unidentified server",
    );
    await queueContext.close();
    console.log(
        "Service: transport submission, metadata, shared progress, stream reconnect recovery, completion, discovery, questions, stale pins, and refresh passed",
    );
} finally {
    local?.kill("SIGTERM");
    await browser.close();
    closeStreams();
    await new Promise((resolve) => server.close(resolve));
}
