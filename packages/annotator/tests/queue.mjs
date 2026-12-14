import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

async function queue(t) {
    const home = await mkdtemp(join(tmpdir(), "annotator-queue-"));
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.ANNOTATOR_SERVER_URL;
    const children = [];
    t.after(async () => {
        for (const child of children.reverse()) {
            if (child.exitCode !== null || child.signalCode !== null) continue;
            const exited = once(child, "exit");
            child.kill();
            await exited;
        }
        await rm(home, { recursive: true, force: true });
    });
    function start(args, extra = {}) {
        const child = spawn(process.execPath, args, {
            env: { ...env, ...extra },
            stdio: ["pipe", "pipe", "inherit"],
        });
        children.push(child);
        return child;
    }
    const state = join(home, ".annotator", "server-test.json");
    const store = join(home, "store");
    const server = start(["bin/serve.mjs", "serve", "--state", state, "--store", store]);
    const lines = createInterface({ input: server.stdout });
    const [line] = await once(lines, "line");
    const url = line.match(/^Annotation server URL: (http:\/\/127\.0\.0\.1:\d+\/annotations)$/)[1];
    const post = async (path, body, expected = 200) => {
        const response = await fetch(new URL(path, url), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        const result = response.status === 204 ? {} : await response.json();
        assert.equal(response.status, expected, `${path}: ${JSON.stringify(result)}`);
        return result.data ?? result.error;
    };
    const get = async (id) => (await (await fetch(url + "/" + id)).json()).data;

    function client(args = [], extra = {}) {
        const child = start(["bin/mcp.mjs", ...args], extra);
        const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        let next = 0;
        const send = (method, params, id) =>
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
        const rpc = async (method, params) => {
            const id = next++;
            send(method, params, id);
            const reply = JSON.parse((await replies.next()).value);
            assert.equal(reply.jsonrpc, "2.0");
            assert.equal(reply.id, id);
            return reply;
        };
        const initialize = async () => {
            const { result } = await rpc("initialize", {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "test", version: "1" },
            });
            assert.equal(result.protocolVersion, "2025-06-18");
            assert.ok(result.capabilities.tools);
            send("notifications/initialized");
            assert.deepEqual((await rpc("ping")).result, {});
        };
        const call = async (name, args, expectedError) => {
            const reply = await rpc("tools/call", { name: "annotations_" + name, arguments: args });
            assert.equal(reply.error, undefined);
            const { isError, content } = reply.result;
            assert.equal(content[0].type, "text");
            if (expectedError) {
                assert.equal(isError, true);
                assert.match(content[0].text, expectedError);
                return;
            }
            assert.ok(!isError, content[0].text);
            if (!args?.includeScreenshots && !args?.includeScreenshot)
                assert.doesNotMatch(JSON.stringify(reply), /screenshot|base64/);
            return JSON.parse(content[0].text);
        };
        return { initialize, rpc, call, stdin: child.stdin };
    }
    return { post, get, store, client, url, home };
}

test("claim holders persist and protect both transitions", { timeout: 15000 }, async (t) => {
    const { post, get, store } = await queue(t);
    const id = "task";
    const original = { id, comment: "Change this" };
    const created = await post(
        "/annotations",
        {
            ...original,
            claimedBy: "fake",
            claimHolder: "fake",
            reservedBy: "fake",
            reservedAt: 1,
        },
        201,
    );
    for (const key of ["claimedBy", "claimHolder", "reservedBy", "reservedAt"])
        assert.ok(!(key in created));
    for (const claimHolder of [" ", false, 1, null]) await post("/claim", { id, claimHolder }, 422);
    const owner = { id, claimHolder: "a" };
    const claimed = await post("/claim", owner);
    assert.equal(claimed.claimedBy, "a");
    assert.ok(claimed.claimedAt);
    assert.deepEqual(
        JSON.parse(await readFile(join(store, "in-progress", "task.json"), "utf8")),
        claimed,
    );
    for (const action of ["complete", "release"]) {
        for (const fields of [{}, { claimHolder: "b" }, { force: "true" }])
            assert.match(await post("/annotations/" + action, { id, ...fields }, 409), /holder/);
    }
    await post("/reserve", { id, reservedBy: "orbit" }, 409);
    await post("/annotations", { id, status: "done" }, 409);
    assert.deepEqual(await post("/annotations", { ...original, status: "resolved" }), claimed);
    await post("/annotations", { id, comment: "Edit" }, 409);
    await post("/annotations", { ...original, claimedBy: null }, 409);
    await post("/annotations/task/status", { status: "todo", force: true }, 409);
    assert.deepEqual(await post("/annotations", original), claimed);
    assert.deepEqual(await get(id), claimed);
    const released = await post("/release", owner);
    assert.equal(released.status, "todo");
    assert.equal(released.claimedBy, undefined);
    assert.equal(released.claimedAt, undefined);
    await post("/annotations/claim", owner);
    assert.equal((await post("/release", { id, force: true })).claimedBy, undefined);
    await post("/claim");
    assert.equal((await post("/release", { id })).status, "todo");
    await post("/claim", owner);
    const done = await post("/complete", { ...owner, summary: "Fixed" });
    assert.equal(done.status, "done");
    assert.deepEqual(await post("/complete", owner), done);
    await post("/complete", { id }, 409);
    const reopened = await post("/annotations/task/status", { status: "in_progress" });
    assert.equal(reopened.claimedBy, undefined);
    assert.equal((await post("/complete", { id })).status, "done");
    await post("/annotations/task/status", { status: "todo" });
    await post("/claim", owner);
    assert.equal((await post("/complete", { id, force: true })).status, "done");
});

test("only the reserving processor can make work eligible again", { timeout: 15000 }, async (t) => {
    const { post, get } = await queue(t);
    const id = "orbit";
    const original = { id, comment: "External" };
    const reservation = { id, reservedBy: "processor" };
    await post("/annotations", original, 201);
    await post("/reserve", { id }, 422);
    const reserved = await post("/annotations/reserve", reservation);
    assert.equal(reserved.reservedBy, "processor");
    assert.ok(reserved.reservedAt);
    assert.deepEqual(await post("/reserve", reservation), reserved);
    for (const action of ["reserve", "unreserve"])
        await post("/" + action, { id, reservedBy: "other" }, 409);
    await post("/claim", {}, 204);
    await post("/annotations", { id: "local", comment: "Local" }, 201);
    assert.equal((await post("/annotations/claim")).id, "local");
    assert.match(await post("/claim", { id, claimHolder: "processor" }, 409), /reserved/);
    await post("/release", { id, force: true }, 409);
    await post("/annotations", { id, status: "in_progress" }, 409);
    assert.deepEqual(await post("/annotations", { ...original, status: "done" }), reserved);
    for (const fields of [{ comment: "Edit" }, { reservedBy: null }])
        await post("/annotations", { ...original, ...fields }, 409);
    for (const status of ["todo", "in_progress", "resolved", "cancelled"])
        await post("/annotations/orbit/status", { status }, 409);
    assert.deepEqual(await get(id), reserved);
    const open = await post("/unreserve", reservation);
    assert.ok(open.revision > reserved.revision);
    assert.equal(open.reservedBy, undefined);
    assert.equal(open.reservedAt, undefined);
    await post("/annotations/reserve", reservation);
    await post("/annotations/unreserve", reservation);
    assert.equal((await post("/annotations/claim", { id })).id, id);
});

test(
    "unchanged overlay retries preserve claims and reservations",
    { timeout: 15000 },
    async (t) => {
        const { post, get } = await queue(t);
        for (const id of ["claim", "reserve"]) {
            const overlay = { id, comment: "Original", status: "todo" };
            await post("/annotations", overlay, 201);
            const protectedRecord =
                id === "claim"
                    ? await post("/claim", { id, claimHolder: "agent" })
                    : await post("/reserve", { id, reservedBy: "orbit" });
            assert.deepEqual(await post("/annotations", overlay), protectedRecord);
            assert.deepEqual(
                await post("/annotations", { ...protectedRecord, status: "pending" }),
                protectedRecord,
            );
            await post("/annotations", { ...overlay, comment: "Changed" }, 409);
            await post(`/annotations/${id}/status`, { status: "done" }, 409);
            assert.deepEqual(await get(id), protectedRecord);
        }
    },
);

test("MCP lists and claims Mac captures by native project", { timeout: 15000 }, async (t) => {
    const { post, client, get } = await queue(t);
    const mcp = client();
    await mcp.initialize();
    const id = "mac";
    const project = "Annotator";
    await post("/annotations", { id: "other", comment: "Other", project: "Other" }, 201);
    const capture = await post(
        "/annotations",
        {
            id,
            comment: "Fix",
            native: { project },
            project: "Fallback",
            metadata: { project: "Metadata" },
        },
        201,
    );
    assert.deepEqual(await mcp.call("list", { project }), [capture]);
    assert.deepEqual(await mcp.call("list", { project: "Fallback" }), []);
    assert.equal(await mcp.call("claim", { project: "Fallback" }), null);
    await mcp.call("claim", { id, project: "Metadata" }, /409.*another project/);
    assert.deepEqual(await get(id), capture);
    assert.equal((await mcp.call("claim", { project })).id, id);
    await mcp.call("release", { id, summary: "Try again" });
    assert.equal((await mcp.call("claim", { id, project })).id, id);
});

test("MCP reports HTTP status for non-JSON errors", { timeout: 15000 }, async (t) => {
    const { client } = await queue(t);
    const upstream = createServer((request, response) => {
        if (request.url === "/health")
            return response.end(JSON.stringify({ service: "@nckrtl/annotator" }));
        response.writeHead(502, { "Content-Type": "text/html" });
        response.end("<html>Bad gateway</html>");
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    t.after(() => upstream.close());
    const mcp = client(["--url", `http://127.0.0.1:${upstream.address().port}`]);
    await mcp.initialize();
    await mcp.call("list", {}, /^HTTP 502$/);
});

test("MCP ignores blank input lines", { timeout: 15000 }, async (t) => {
    const { client } = await queue(t);
    const mcp = client();
    await mcp.initialize();
    mcp.stdin.write("\n  \t\r\n");
    assert.deepEqual((await mcp.rpc("ping")).result, {});
});

test(
    "discovery refuses ambiguous queues and honors an explicit URL",
    { timeout: 15000 },
    async (t) => {
        const { client, home, post } = await queue(t);
        const second = await queue(t);
        await writeFile(
            join(home, ".annotator", "server-second.json"),
            JSON.stringify({ url: second.url }),
        );
        await post("/annotations", { id: "first", comment: "First" }, 201);
        await second.post("/annotations", { id: "second", comment: "Second" }, 201);
        const auto = client();
        await auto.initialize();
        await auto.call("claim", {}, /2 local Annotator servers/);
        const explicit = client([], { ANNOTATOR_SERVER_URL: second.url });
        await explicit.initialize();
        assert.equal((await explicit.call("claim")).id, "second");
        assert.equal((await post("/claim")).id, "first");
    },
);

test(
    "stdio tools use HTTP, omit images and maintain independent session claims",
    { timeout: 20000 },
    async (t) => {
        const { post, get, client, url, home } = await queue(t);
        const id = "pin";
        const screenshot = "data:image/jpeg;base64,AAAA";
        const project = "demo & co";
        await post("/annotations", { id: "other", comment: "Another", project: "other" }, 201);
        await post("/annotations", { id, comment: "Fix", metadata: { project }, screenshot }, 201);
        await writeFile(join(home, ".annotator", "server-invalid.json"), "{");
        const first = client();
        await first.initialize();
        const { tools } = (await first.rpc("tools/list")).result;
        assert.deepEqual(tools.map((tool) => tool.name).sort(), [
            "annotations_claim",
            "annotations_complete",
            "annotations_get",
            "annotations_list",
            "annotations_release",
        ]);
        assert.ok(tools.every((tool) => tool.inputSchema.additionalProperties === false));
        const list = await first.call("list", { status: "todo", project });
        assert.deepEqual(
            list.map((item) => item.id),
            [id],
        );
        assert.deepEqual(await first.call("get", { id }), list[0]);
        assert.equal(
            (await first.call("get", { id, includeScreenshot: true })).screenshot,
            screenshot,
        );
        assert.equal(
            (await first.call("list", { project, includeScreenshots: true }))[0].screenshot,
            screenshot,
        );
        await first.call("claim", { project, id: "other" }, /409/);
        const claimed = await first.call("claim", { project });
        assert.equal(claimed.id, id);
        assert.ok(claimed.claimedBy);
        assert.equal((await get(id)).claimedBy, claimed.claimedBy);
        assert.deepEqual(await first.call("list", { project, status: "todo" }), []);

        const second = client(["--url", new URL(url).origin], { ANNOTATOR_SERVER_URL: "invalid" });
        await second.initialize();
        const summary = "Which color?";
        await second.call("complete", { id, summary }, /409.*holder/);
        await second.call("release", { id, summary }, /409.*holder/);
        const question = await first.call("release", { id, summary, question: true });
        assert.equal(question.status, "todo");
        assert.equal(question.question, true);
        assert.equal(question.summary, summary);
        assert.equal(await first.call("claim", { project }), null);
        const again = await first.call("claim", { id });
        assert.equal(again.claimedBy, claimed.claimedBy);
        assert.equal(again.question, undefined);
        assert.equal(again.summary, undefined);
        const done = await first.call("complete", { id, summary: "Updated" });
        assert.equal(done.status, "done");
        assert.equal((await get(id)).summary, "Updated");
        assert.equal((await get(id)).screenshot, screenshot);

        const other = { id: "other" };
        await post("/reserve", { ...other, reservedBy: "orbit" });
        assert.equal(await second.call("claim"), null);
        await second.call("claim", other, /409.*reserved/);
        await post("/unreserve", { ...other, reservedBy: "orbit" });
        const third = client([], { ANNOTATOR_SERVER_URL: url });
        await third.initialize();
        const holder = "explicit";
        assert.equal((await third.call("claim", { holder })).claimedBy, holder);
        await third.call("release", { ...other, summary, holder });
        for (const args of [{ id: "../bad" }, { holder: 1 }, { force: true }, { project: "" }])
            assert.equal(
                (await first.rpc("tools/call", { name: "annotations_claim", arguments: args }))
                    .error.code,
                -32602,
            );
        assert.equal((await get("other")).status, "todo");
    },
);
