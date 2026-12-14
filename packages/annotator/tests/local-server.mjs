import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, readdir, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { request } from "node:http";
const dir = await mkdtemp(join(tmpdir(), "annotate-test-"));
const children = [];
async function start(extra = []) {
    const child = spawn(process.execPath, ["bin/serve.mjs", "serve", ...extra], {
        stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let output = "";
    const url = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Startup timed out")), 5000);
        child.stdout.on("data", (data) => {
            output += data;
            const match = output.match(/Annotation server URL: (\S+)/);
            if (match) {
                clearTimeout(timer);
                resolve(match[1]);
            }
        });
        child.once("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`Server exited ${code}`));
        });
    });
    return { child, url, output: () => output };
}
async function waitForLog(server, line) {
    const deadline = Date.now() + 5000;
    while (!server.output().split("\n").includes(line)) {
        assert.ok(Date.now() < deadline, `Missing activity: ${line}\n${server.output()}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}
const post = (url, body) =>
    fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
try {
    const file = join(dir, "store");
    const first = await start(["--host", "127.0.0.1", "--store", file]);
    const second = await start(["--store", join(dir, "second")]);
    // Reject reads and writes from another domain by default, including private-network preflights.
    for (const path of ["/annotations", "/annotations/events", "/health", "/skill"]) {
        for (const method of ["GET", "POST", "DELETE", "OPTIONS"]) {
            const response = await fetch(new URL(path, first.url), {
                method,
                headers: {
                    Origin: "https://evil.example",
                    "Access-Control-Request-Private-Network": "true",
                },
            });
            assert.equal(response.status, 403);
            assert.equal(response.headers.get("access-control-allow-origin"), null);
            assert.equal(response.headers.get("access-control-allow-private-network"), null);
        }
    }
    for (const host of [
        "evil.example",
        `evil.example:${new URL(first.url).port}`,
        "localhost.evil.example",
        "127.0.0.1.evil.example",
    ]) {
        const code = await new Promise((resolve, reject) => {
            const req = request(
                new URL("/health", first.url),
                { headers: { Host: host } },
                (res) => {
                    res.resume();
                    resolve(res.statusCode);
                },
            );
            req.on("error", reject);
            req.end();
        });
        assert.equal(code, 403, host);
    }
    const sameOrigin = new URL(first.url).origin;
    const allowed = await fetch(first.url, { headers: { Origin: sameOrigin } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get("access-control-allow-origin"), sameOrigin);
    const restricted = await start([
        "--allow-origin",
        "https://app.example",
        "--allow-origin",
        "desktop://app",
        "--allow-origin",
        "desktop-dev://app",
    ]);
    for (const origin of ["https://app.example", "desktop://app", "desktop-dev://app"]) {
        for (const method of ["GET", "OPTIONS", "DELETE"]) {
            const response = await fetch(restricted.url, {
                method,
                headers: { Origin: origin, "Access-Control-Request-Method": "DELETE" },
            });
            assert.equal(response.status, method === "OPTIONS" ? 204 : 200);
            assert.equal(response.headers.get("access-control-allow-origin"), origin);
            assert.match(response.headers.get("vary"), /Origin/);
            assert.match(response.headers.get("access-control-allow-methods"), /DELETE/);
        }
    }
    for (const method of ["GET", "POST", "DELETE", "OPTIONS"]) {
        const response = await fetch(restricted.url, {
            method,
            headers: { Origin: "https://evil.example" },
        });
        assert.equal(response.status, 403);
        assert.equal(response.headers.get("access-control-allow-origin"), null);
    }
    assert.equal((await fetch(restricted.url)).status, 200);
    const healthUrl = new URL("/health", restricted.url);
    assert.deepEqual(await (await fetch(healthUrl)).json(), {
        ok: true,
        service: "@nckrtl/annotator",
    });
    // Corrupt the store: health must not list or otherwise read records.
    const restrictedStore = restricted.output().match(/Store: (.+)/)[1];
    await writeFile(join(restrictedStore, "todo", "broken.json"), "not json");
    assert.equal((await fetch(healthUrl)).status, 200);
    assert.equal((await fetch(restricted.url)).status, 200);
    await rm(join(restrictedStore, "todo", "broken.json"));
    const preserved = (
        await (await post(restricted.url, { id: "repair", comment: "Keep this record" })).json()
    ).data;
    const repairFile = join(restrictedStore, "todo", "repair.json");
    await writeFile(repairFile, "{partial");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const partial = await (await fetch(restricted.url)).json();
    assert.deepEqual(partial.data, []);
    assert.ok(!partial.meta.deletedIds.includes("repair"), "An unreadable file is not a deletion");
    assert.equal(
        await readFile(repairFile, "utf8"),
        "{partial",
        "Keep the original file for repair",
    );
    assert.equal(
        (await post(restricted.url, { id: "repair", comment: "Must not overwrite it" })).status,
        500,
    );
    await writeFile(repairFile, JSON.stringify(preserved));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await (await fetch(restricted.url)).json()).data[0].comment, "Keep this record");
    await fetch(restricted.url, { method: "DELETE" });
    const unicode = Buffer.from(JSON.stringify({ id: "unicode", comment: "Align ⌃⌥A café 🎙" }));
    const chunked = await new Promise((resolve, reject) => {
        const req = request(
            restricted.url,
            { method: "POST", headers: { "Content-Type": "application/json" } },
            (res) => {
                const chunks = [];
                res.on("data", (chunk) => chunks.push(chunk));
                res.on("end", () =>
                    resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) }),
                );
            },
        );
        req.on("error", reject);
        void (async () => {
            for (const byte of unicode) {
                req.write(Buffer.from([byte]));
                await new Promise((done) => setTimeout(done, 1));
            }
            req.end();
        })();
    });
    assert.equal(chunked.status, 201);
    assert.equal(chunked.body.data.comment, "Align ⌃⌥A café 🎙");
    assert.equal(
        (await fetch(restricted.url, { method: "POST", body: "x".repeat(10 * 1024 * 1024 + 1) }))
            .status,
        413,
    );
    const inject = await fetch(new URL("/inject.js", first.url));
    assert.equal(inject.status, 200);
    assert.match(inject.headers.get("content-type"), /javascript/);
    assert.equal(await inject.text(), await readFile("dist/inject.js", "utf8"));
    const queue = await (await fetch(new URL("/skill?mode=queue", first.url))).text();
    assert.match(queue, /independent annotations to sub-agents/);
    assert.match(queue, /question.*true/);
    assert.match(queue, /end the turn/);
    assert.match(queue, /never by `id`/);
    assert.match(queue, /Do not run an endless/);
    assert.ok(queue.includes(first.url));
    {
        const second = await start();
        await post(second.url, { id: "question", comment: "Unclear" });
        await post(second.url, { id: "normal", comment: "Clear" });
        assert.equal((await (await post(`${second.url}/claim`, {})).json()).data.id, "question");
        const questionRelease = await (
            await post(`${second.url}/release`, {
                id: "question",
                question: true,
                summary: "Which color?",
            })
        ).json();
        assert.equal(questionRelease.data.question, true);
        assert.equal(questionRelease.data.status, "todo");
        assert.equal(questionRelease.data.summary, "Which color?");
        const live = await (await fetch(second.url)).json();
        assert.equal(live.data.find((a) => a.id === "question").question, true);
        assert.equal((await (await post(`${second.url}/claim`, {})).json()).data.id, "normal");
        assert.equal((await post(`${second.url}/claim`, {})).status, 204);
        const explicit = await (await post(`${second.url}/claim`, { id: "question" })).json();
        assert.equal(explicit.data.status, "in_progress");
        assert.equal(explicit.data.question, undefined);
        assert.equal(explicit.data.summary, undefined);
        assert.equal((await post(`${second.url}/claim`, { id: "question" })).status, 409);
        assert.equal((await post(`${second.url}/claim`, { id: "missing" })).status, 404);
        assert.equal((await post(`${second.url}/claim`, { id: "../bad" })).status, 422);
        await fetch(second.url, { method: "DELETE" });
    }
    assert.notEqual(new URL(first.url).port, new URL(second.url).port);
    assert.equal(new URL(first.url).pathname, "/annotations");
    const skillUrl = new URL("/skill", first.url);
    const skill = await fetch(skillUrl);
    assert.equal(skill.status, 200);
    assert.match(skill.headers.get("content-type"), /^text\/markdown; charset=utf-8$/);
    assert.equal(skill.headers.get("cache-control"), "no-store");
    const instructions = await skill.text();
    const skillApi = instructions.match(/^ANNOTATIONS_URL='([^']+)'/m)?.[1];
    assert.equal(skillApi, first.url, "The skill uses this server's actual allocated port");
    assert.equal(instructions.includes("{{ANNOTATIONS_URL}}"), false);
    assert.equal(
        instructions.match(/^PROJECT_ROOT='([^']+)'/m)?.[1],
        process.cwd(),
        "The skill names the directory where serve was started",
    );
    assert.match(
        first.output(),
        new RegExp(`Skill URL: ${skillUrl.href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
    const discovered = await (await fetch(skillApi)).json();
    assert.deepEqual(discovered.data, [], "Reading the skill does not create or claim work");
    assert.equal(
        await (await fetch(new URL(discovered.meta.skillUrl, first.url))).text(),
        instructions,
    );
    assert.equal((await fetch(skillUrl, { method: "HEAD" })).status, 200);
    assert.equal((await fetch(skillUrl, { method: "DELETE" })).status, 405);
    assert.notEqual(await (await fetch(new URL("/skill", second.url))).text(), instructions);

    assert.equal((await fetch(new URL("/unknown", first.url))).status, 404);
    const preflight = await fetch(first.url, {
        method: "OPTIONS",
        headers: { Origin: "https://preview.example", "Access-Control-Request-Method": "POST" },
    });
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
    assert.equal((await post(first.url, {})).status, 422);
    assert.equal((await fetch(first.url, { method: "POST", body: "{" })).status, 400);
    const created = await post(first.url, { id: "one", comment: "Change button", pathname: "/" });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).data.number, 1);
    await waitForLog(first, "#1 created: Change button");
    const streamAbort = new AbortController();
    const stream = await fetch(`${first.url}/events`, { signal: streamAbort.signal });
    const reader = stream.body.getReader();
    await reader.read();
    assert.equal((await post(`${first.url}/one/status`, { status: "in_progress" })).status, 200);
    const event = await reader.read();
    assert.match(new TextDecoder().decode(event.value), /data:/);
    streamAbort.abort();
    // A retry returns the record as it is now. An edit of claimed work is refused.
    const duplicate = await (await post(first.url, { id: "one", comment: "Change button" })).json();
    assert.equal(duplicate.data.status, "in_progress");
    assert.equal(duplicate.data.number, 1);
    assert.equal((await post(first.url, { id: "one", comment: "duplicate" })).status, 409);
    await waitForLog(first, "#1 in progress: Change button");
    assert.equal((await post(`${first.url}/one/status`, { status: "wrong" })).status, 422);
    assert.equal((await post(`${first.url}/missing/status`, { status: "resolved" })).status, 404);
    assert.equal((await post(`${first.url}/one/status`, { status: "resolved" })).status, 409);
    assert.equal((await post(`${first.url}/complete`, { id: "one", summary: "Done" })).status, 200);
    assert.equal(
        JSON.parse(await readFile(join(file, "done", "one.json"), "utf8")).summary,
        "Done",
    );
    await waitForLog(first, "#1 done: Change button");
    await post(`${first.url}/one/status`, { status: "resolved" });
    assert.deepEqual(
        first
            .output()
            .split("\n")
            .filter((line) => line.startsWith("#")),
        ["#1 created: Change button", "#1 in progress: Change button", "#1 done: Change button"],
    );
    assert.equal((await (await fetch(second.url)).json()).data.length, 0);
    const exited = once(first.child, "exit");
    first.child.kill("SIGTERM");
    await exited;
    const resumed = await start(["--host", "127.0.0.1", "--store", file]);
    assert.equal((await (await fetch(resumed.url)).json()).data[0].status, "done");
    const root = new URL("/", resumed.url);
    const claim = () => fetch(new URL("claim", root), { method: "POST" });
    assert.equal((await claim()).status, 204);
    await post(resumed.url, { id: "task-0", comment: "First" });
    assert.equal((await post(new URL("complete", root), { id: "task-0" })).status, 409);
    for (let n = 1; n < 6; n++) await post(resumed.url, { id: `task-${n}`, comment: `Task ${n}` });
    const claims = await Promise.all(Array.from({ length: 20 }, claim));
    const claimed = await Promise.all(claims.filter((r) => r.status === 200).map((r) => r.json()));
    assert.equal(claimed.length, 6);
    assert.equal(
        new Set(claimed.map((r) => r.data.id)).size,
        6,
        "Concurrent monitors receive distinct annotations",
    );
    assert.equal(claims.filter((r) => r.status === 204).length, 14);
    assert.equal((await readdir(join(file, "todo"))).length, 0);
    assert.equal(
        (await readdir(join(file, "in-progress"))).filter((f) => f.endsWith(".json")).length,
        6,
    );
    assert.equal(
        JSON.parse(await readFile(join(file, "in-progress", "task-0.json"), "utf8")).status,
        "in_progress",
    );
    const completed = await (
        await post(new URL("complete", root), { id: "task-0", summary: "Implemented" })
    ).json();
    assert.equal(completed.data.status, "done");
    assert.equal(completed.data.number, 2);
    await waitForLog(resumed, "#2 created: First");
    await waitForLog(resumed, "#2 in progress: First");
    await waitForLog(resumed, "#2 done: First");
    assert.equal(resumed.output().includes("#1"), false, "Restart does not replay history");
    const duplicateComplete = await (
        await post(new URL("complete", root), { id: "task-0" })
    ).json();
    assert.equal(duplicateComplete.data.revision, completed.data.revision);
    assert.equal(
        JSON.parse(await readFile(join(file, "done", "task-0.json"), "utf8")).summary,
        "Implemented",
    );
    assert.equal((await post(new URL("release", root), { id: "task-0" })).status, 409);
    const released = await (await post(new URL("release", root), { id: "task-1" })).json();
    assert.equal(released.data.status, "todo");
    assert.equal(released.data.number, 3);
    await waitForLog(resumed, "#3 todo: Task 1");
    assert.equal(
        JSON.parse(await readFile(join(file, "todo", "task-1.json"), "utf8")).status,
        "todo",
    );
    assert.equal((await (await post(`${resumed.url}/claim`, {})).json()).data.id, "task-1");
    assert.equal((await post(new URL("complete", root), { id: "missing" })).status, 404);
    assert.equal((await post(resumed.url, { id: "../escape", comment: "Invalid" })).status, 422);
    assert.equal((await post(`${resumed.url}/task-2/status`, { status: "__proto__" })).status, 422);
    const competing = spawn(process.execPath, ["bin/serve.mjs", "serve", "--store", file]);
    assert.equal(
        (await once(competing, "exit"))[0],
        1,
        "A second server cannot claim from the same store",
    );
    const externalAbort = new AbortController();
    const externalStream = await fetch(`${resumed.url}/events`, {
        signal: AbortSignal.any([externalAbort.signal, AbortSignal.timeout(5000)]),
    });
    const externalReader = externalStream.body.getReader();
    await externalReader.read();
    await rename(join(file, "in-progress", "task-2.json"), join(file, "done", "task-2.json"));
    assert.match(new TextDecoder().decode((await externalReader.read()).value), /data:/);
    externalAbort.abort();
    assert.equal(
        (await (await fetch(resumed.url)).json()).data.find((a) => a.id === "task-2").status,
        "done",
    );
    assert.equal(
        JSON.parse(await readFile(join(file, "done", "task-2.json"), "utf8")).status,
        "done",
    );
    await waitForLog(resumed, "#4 done: Task 2");
    // Client-supplied numbers cannot override the server sequence; control characters
    // and multiline comments cannot forge extra activity lines.
    const sanitized = await (
        await post(second.url, {
            id: "safe",
            number: 99,
            comment: "Hello\n\u001b[31mworld\u001b[0m",
        })
    ).json();
    assert.equal(sanitized.data.number, 1);
    await waitForLog(second, "#1 created: Hello world");
    await rm(join(dir, "second", "todo", "safe.json"));
    assert.equal(
        (await (await post(second.url, { id: "next", comment: "Next" })).json()).data.number,
        2,
    );
    const crashed = once(resumed.child, "exit");
    resumed.child.kill("SIGKILL");
    await crashed;
    const recovered = await start(["--store", file]);
    assert.equal(
        (await (await fetch(recovered.url)).json()).data.find((a) => a.id === "task-3").status,
        "in_progress",
    );
    assert.equal(
        (await post(`${recovered.url}/claim`, {})).status,
        204,
        "Restart does not reclaim in-progress work",
    );
    assert.equal((await fetch(`${recovered.url}/task-3`, { method: "DELETE" })).status, 200);
    await waitForLog(recovered, "#5 deleted: Task 3");
    await fetch(`${recovered.url}/task-3`, { method: "DELETE" });
    assert.equal(
        recovered
            .output()
            .split("\n")
            .filter((line) => line === "#5 deleted: Task 3").length,
        1,
    );
    assert.equal((await post(recovered.url, { id: "task-3", comment: "Late retry" })).status, 410);
    assert.equal(
        (await post(recovered.url, { id: "page-task", comment: "Page only", pathname: "/page" }))
            .status,
        201,
    );
    const pageRemoval = await fetch(`${recovered.url}?pathname=${encodeURIComponent("/page")}`, {
        method: "DELETE",
    });
    assert.deepEqual((await pageRemoval.json()).data.removedIds, ["page-task"]);
    assert.equal(
        (await (await fetch(recovered.url)).json()).data.some((a) => a.id === "page-task"),
        false,
    );
    assert.equal((await fetch(recovered.url, { method: "DELETE" })).status, 200);
    await waitForLog(recovered, "All annotations removed");
    const cleared = await (await fetch(recovered.url)).json();
    assert.deepEqual(cleared.data, []);
    assert.equal(cleared.meta.lastNumber, 8);
    assert.equal(cleared.meta.deletedIds.length, 8);
    for (const folder of ["todo", "in-progress", "done"])
        assert.deepEqual(await readdir(join(file, folder)), []);
    const clearedStopped = once(recovered.child, "exit");
    recovered.child.kill("SIGTERM");
    await clearedStopped;
    const afterClear = await start(["--store", file]);
    assert.equal(
        (await post(afterClear.url, { id: "task-0", comment: "Old retry after restart" })).status,
        410,
    );
    assert.equal(
        (
            await (
                await post(afterClear.url, { id: "after-clear", comment: "Continue counting" })
            ).json()
        ).data.number,
        9,
    );
    const legacyFile = join(dir, "legacy.json");
    await writeFile(
        legacyFile,
        JSON.stringify([{ id: "legacy", comment: "Preserve", status: "resolved", revision: 7 }]),
    );
    const migrated = await start(["--store", legacyFile]);
    assert.equal((await (await fetch(migrated.url)).json()).data[0].status, "done");
    assert.equal(
        JSON.parse(await readFile(join(`${legacyFile}.d`, "done", "legacy.json"), "utf8")).revision,
        7,
    );
    assert.equal(JSON.parse(await readFile(`${legacyFile}.legacy`, "utf8"))[0].comment, "Preserve");
    const migratedStopped = once(migrated.child, "exit");
    migrated.child.kill("SIGTERM");
    await migratedStopped;
    const migratedAgain = await start(["--store", legacyFile]);
    assert.equal(
        (await (await fetch(migratedAgain.url)).json()).data[0].id,
        "legacy",
        "The old --store argument still resumes migrated work",
    );
    console.log(
        "Local server: concurrent claims, completion, release, directories, migration, persistence, SSE, CORS, and validation passed.",
    );
} finally {
    await Promise.all(
        children.map(async (child) => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            const exited = once(child, "exit");
            child.kill("SIGTERM");
            await exited;
        }),
    );
    await rm(dir, { recursive: true, force: true });
}
