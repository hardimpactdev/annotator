#!/usr/bin/env node
import { isIP } from "node:net";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, watch } from "node:fs";
import {
    AnnotationStore,
    isProtected,
    matchesProject,
    normalizeStatus,
    validId,
} from "./store.mjs";
import { clearState, start, status, stop as stopServer, writeState } from "./lifecycle.mjs";
import { networkInterfaces, tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const usage = `Usage:
  annotator serve [--port PORT] [--host [IP]] [--store DIRECTORY] [--state FILE]
  annotator start --state FILE [--port PORT] [--host [IP]] [--store DIRECTORY]
  annotator stop --state FILE
  annotator status --state FILE

serve runs in the foreground. Default: 127.0.0.1, a random port and a new temporary store.
--host without an IP binds to 0.0.0.0, so other machines can reach the server.
--allow-origin ORIGIN allows a page on another machine or domain; repeat for each origin.
Pages on localhost are always allowed.
--allow-host NAME accepts requests addressed to this machine by name, such as its
host name or a reverse proxy name; repeat for each name. IP addresses always work.
--state writes the server's PID, port and URL to FILE while it runs.
start runs serve in the background; stop and status use the same state file.
start, stop and status print JSON.`;
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    process.exit(0);
}
const command = args.shift();
try {
    if (!["serve", "start", "stop", "status"].includes(command))
        throw new Error(
            "Use: annotator serve|start|stop|status. Run annotator --help for options.",
        );
    let port = 0;
    let host = "127.0.0.1";
    let file;
    let stateFile;
    const serveArgs = [];
    const allowedOrigins = new Set();
    const allowedHosts = new Set();
    while (args.length) {
        const flag = args.shift();
        if (flag === "--host" && (!args.length || args[0].startsWith("--"))) {
            host = "0.0.0.0";
            serveArgs.push(flag);
            continue;
        }
        const value = args.shift();
        if (!value) throw new Error(`Missing value for ${flag}`);
        if (flag === "--port" && /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= 65535)
            port = Number(value);
        else if (flag === "--host" && isIP(value)) host = value;
        else if (flag === "--allow-host") {
            const name = value.toLowerCase();
            if (new URL(`http://${name}`).hostname !== name)
                throw new Error(`Invalid host name: ${value}`);
            allowedHosts.add(name);
        } else if (flag === "--allow-origin") {
            const origin = new URL(value);
            if (origin.host === "" || value !== `${origin.protocol}//${origin.host}`)
                throw new Error(`Invalid origin: ${value}`);
            allowedOrigins.add(value);
        } else if (flag === "--store") file = resolve(value);
        else if (flag === "--state") stateFile = resolve(value);
        else throw new Error(`Invalid option: ${flag} ${value}`);
        if (flag !== "--state") serveArgs.push(flag, flag === "--store" ? file : value);
    }
    if (command !== "serve") {
        if (!stateFile) throw new Error(`${command} requires --state FILE`);
        const script = fileURLToPath(import.meta.url);
        const run =
            command === "start"
                ? start(stateFile, serveArgs, script)
                : command === "stop"
                  ? stopServer(stateFile)
                  : status(stateFile);
        run.then(
            (result) => console.log(JSON.stringify(result)),
            (error) => {
                console.log(JSON.stringify({ running: false, error: error.message }));
                process.exitCode = 1;
            },
        );
    } else {
        file ??= mkdtempSync(join(tmpdir(), "annotate-"));
        const store = new AnnotationStore(file);
        const base = "/annotations";
        const skillTemplate = readFileSync(new URL("./SKILL.md", import.meta.url), "utf8");
        const queueTemplate = readFileSync(new URL("./QUEUE-SKILL.md", import.meta.url), "utf8");
        // A wildcard bind is printed with the first network address, so the URL works from other machines.
        const networkAddress = (family) =>
            Object.values(networkInterfaces())
                .flat()
                .find(
                    (address) =>
                        address?.family === family &&
                        !address.internal &&
                        !address.address.startsWith("fe80:"),
                )?.address;
        const publicHost =
            host === "0.0.0.0"
                ? (networkAddress("IPv4") ?? "127.0.0.1")
                : host === "::"
                  ? (networkAddress("IPv6") ?? "::1")
                  : host;
        const serverUrl = () =>
            `http://${isIP(publicHost) === 6 ? `[${publicHost}]` : publicHost}:${server.address().port}`;
        const streams = new Set();
        const knownAnnotations = new Map(store.list().map((a) => [a.id, a]));
        const logActivity = (annotation, activity) => {
            const description = stripVTControlCharacters(annotation.comment)
                .replace(/\s+/g, " ")
                .replace(/\p{Cc}/gu, "")
                .trim();
            console.log(`#${annotation.number} ${activity}: ${description}`);
        };
        const notify = () => {
            const records = store.list();
            const present = new Set(records.map((a) => a.id));
            const removed = [...knownAnnotations.values()].filter(
                (a) => !present.has(a.id) && !store.unreadableIds.has(a.id),
            );
            store.rememberDeleted(removed.map((a) => a.id));
            for (const annotation of removed) {
                logActivity(annotation, "deleted");
                knownAnnotations.delete(annotation.id);
            }
            for (const annotation of records) {
                const previous = knownAnnotations.get(annotation.id)?.status;
                knownAnnotations.set(annotation.id, annotation);
                if (previous === annotation.status) continue;
                const activity =
                    previous === undefined ? "created" : annotation.status.replaceAll("_", " ");
                logActivity(annotation, activity);
            }
            for (const response of streams) response.write("data: {}\n\n");
        };
        let noticeTimer;
        const watchers = ["todo", "in-progress", "done"].map((folder) =>
            watch(join(store.path, folder), () => {
                clearTimeout(noticeTimer);
                noticeTimer = setTimeout(() => {
                    try {
                        notify();
                    } catch (error) {
                        console.error(error.message);
                    }
                }, 25);
            }),
        );
        // DNS rebinding needs a name that an attacker can point at this machine. An IP address
        // and "localhost" cannot be one. Every other name can, also this machine's own name on
        // a hostile network, so it needs --allow-host.
        // The port is not checked, so port forwards and tunnels keep working.
        const trustedHost = (authority) => {
            let name;
            try {
                name = new URL(`http://${authority}`).hostname.toLowerCase();
            } catch {
                return false;
            }
            return (
                isIP(name.replace(/^\[|\]$/g, "")) !== 0 ||
                name === "localhost" ||
                allowedHosts.has(name)
            );
        };
        // A page on this machine may always connect. Other pages need --allow-origin.
        const loopbackOrigin = (origin) => {
            try {
                const { protocol, hostname } = new URL(origin);
                return (
                    ["http:", "https:"].includes(protocol) &&
                    (["localhost", "[::1]"].includes(hostname) ||
                        /^127(\.\d{1,3}){3}$/.test(hostname))
                );
            } catch {
                return false;
            }
        };
        const decodeId = (value) => {
            try {
                return decodeURIComponent(value);
            } catch {
                return "";
            }
        };
        const withoutScreenshot = ({ screenshot: _screenshot, ...annotation }) => annotation;
        const identifier = (value) => typeof value === "string" && value.trim().length > 0;
        const lockedError = (annotation) =>
            annotation.reservedBy
                ? {
                      code: "annotation_reserved",
                      error: "This annotation is reserved. The processor must unreserve it first.",
                  }
                : {
                      code: "annotation_locked",
                      error: `This annotation is ${annotation.status.replaceAll("_", " ")}. It can no longer be edited.`,
                  };
        const server = createServer(async (request, response) => {
            const json = (status, body) => {
                response.writeHead(status, {
                    "Content-Type": "application/json",
                    "Cache-Control": "no-store",
                });
                response.end(JSON.stringify(body));
            };
            try {
                // Reject DNS rebinding before serving any endpoint.
                const authority = request.headers.host;
                if (!trustedHost(authority)) return json(403, { error: "Host not allowed" });
                const url = new URL(request.url, "http://localhost");
                const path = url.pathname;
                if (
                    path !== base &&
                    !path.startsWith(`${base}/`) &&
                    ![
                        "/claim",
                        "/complete",
                        "/release",
                        "/reserve",
                        "/unreserve",
                        "/skill",
                        "/health",
                        "/inject.js",
                    ].includes(path)
                )
                    return json(404, { error: "Not found" });
                const origin = request.headers.origin;
                response.setHeader("Vary", "Origin");
                // The overlay script holds no data, so any page may load it.
                if (path !== "/inject.js") {
                    if (
                        origin &&
                        origin !== `http://${authority}` &&
                        !loopbackOrigin(origin) &&
                        !allowedOrigins.has(origin)
                    )
                        return json(403, {
                            error: "Origin not allowed. Start with --allow-origin ORIGIN or use the Vite proxy.",
                        });
                    if (!origin && request.headers["sec-fetch-site"] === "cross-site")
                        return json(403, { error: "Cross-site browser request not allowed" });
                }
                if (origin) {
                    response.setHeader("Access-Control-Allow-Origin", origin);
                    response.setHeader("Access-Control-Allow-Private-Network", "true");
                }
                response.setHeader(
                    "Access-Control-Allow-Methods",
                    "GET, HEAD, POST, DELETE, OPTIONS",
                );
                response.setHeader("Access-Control-Allow-Headers", "Content-Type");
                if (request.method === "OPTIONS") {
                    response.writeHead(204);
                    return response.end();
                }
                if (path === "/health" || path === "/inject.js") {
                    if (!["GET", "HEAD"].includes(request.method))
                        return json(405, { error: "Method not allowed" });
                    if (path === "/health") {
                        response.setHeader("Annotator-Claim-Holders", "1");
                        return json(200, { ok: true, service: "@nckrtl/annotator" });
                    }
                    const script = readFileSync(new URL("../dist/inject.js", import.meta.url));
                    response.writeHead(200, {
                        "Content-Type": "text/javascript; charset=utf-8",
                        "Cache-Control": "no-store",
                    });
                    return response.end(request.method === "HEAD" ? undefined : script);
                }
                if (path === "/skill" || path === `${base}/skill`) {
                    if (!["GET", "HEAD"].includes(request.method))
                        return json(405, { error: "Method not allowed" });
                    response.writeHead(200, {
                        "Content-Type": "text/markdown; charset=utf-8",
                        "Cache-Control": "no-store",
                    });
                    return response.end(
                        request.method === "HEAD"
                            ? undefined
                            : (url.searchParams.get("mode") === "queue"
                                  ? queueTemplate
                                  : skillTemplate
                              )
                                  .replaceAll("{{ANNOTATIONS_URL}}", () => `${serverUrl()}${base}`)
                                  .replaceAll("{{PROJECT_ROOT}}", () =>
                                      process.cwd().replaceAll("'", "'\\''"),
                                  ),
                    );
                }
                if (request.method === "GET" && path === `${base}/events`) {
                    response.writeHead(200, {
                        "Content-Type": "text/event-stream",
                        "Cache-Control": "no-cache",
                        Connection: "keep-alive",
                    });
                    response.write("data: {}\n\n");
                    streams.add(response);
                    const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15000);
                    response.on("close", () => {
                        streams.delete(response);
                        clearInterval(heartbeat);
                    });
                    return;
                }
                if (request.method === "GET" && path === base) {
                    // "?screenshots=0" leaves the images out; GET /annotations/<id> has them.
                    const records = store.list();
                    return json(200, {
                        data:
                            url.searchParams.get("screenshots") === "0"
                                ? records.map(withoutScreenshot)
                                : records,
                        meta: {
                            service: "@nckrtl/annotator",
                            eventsUrl: "annotations/events",
                            skillUrl: "annotations/skill",
                            // "DELETE ?origin=" removes one site. An older server clears everything.
                            removesBySite: true,
                            removesWebPages: true,
                            lastNumber: store.lastNumber,
                            deletedIds: [...store.deletedIds],
                        },
                    });
                }
                if (request.method === "GET") {
                    const id = decodeId(path.slice(base.length + 1));
                    const annotation = validId(id) ? store.find(id) : undefined;
                    return annotation
                        ? json(200, { data: annotation })
                        : json(404, { error: "Annotation not found" });
                }
                if (request.method === "DELETE") {
                    const id = path === base ? undefined : decodeId(path.slice(base.length + 1));
                    if (id !== undefined && !validId(id))
                        return json(422, { error: "Invalid annotation id" });
                    // "?pathname=/page" limits a bulk removal to the annotations of one page,
                    // "?origin=https://site" to those of one site.
                    const scope = (name) =>
                        id === undefined ? (url.searchParams.get(name) ?? undefined) : undefined;
                    const pathname = scope("pathname");
                    // Older browsers sent only the path. Use their Origin header when available.
                    const site = scope("origin") ?? (pathname === undefined ? undefined : origin);
                    const removed = store.remove(id, pathname, site);
                    if (id === undefined && pathname === undefined && site === undefined) {
                        knownAnnotations.clear();
                        console.log("All annotations removed");
                    }
                    notify();
                    return json(200, { data: { removedIds: removed.map((a) => a.id) } });
                }
                if (request.method !== "POST") return json(405, { error: "Method not allowed" });
                const chunks = [];
                let bytes = 0;
                for await (const chunk of request) {
                    bytes += chunk.length;
                    if (bytes > 10 * 1024 * 1024)
                        return json(413, { error: "Annotation exceeds 10 MiB" });
                    chunks.push(chunk);
                }
                const raw = Buffer.concat(chunks, bytes).toString("utf8");
                let body;
                try {
                    body = raw.trim() ? JSON.parse(raw) : {};
                } catch {
                    return json(400, { error: "Invalid JSON" });
                }
                if (!body || typeof body !== "object" || Array.isArray(body))
                    return json(422, { error: "Expected an object" });
                if (path === base) {
                    if (!validId(body.id)) return json(422, { error: "Invalid annotation id" });
                    if (store.deletedIds.has(body.id))
                        return json(410, { error: "Annotation was removed" });
                    const { annotation, created, edited, locked, invalid } = store.create(body);
                    if (invalid) return json(422, { error: "A comment is required" });
                    if (locked) return json(409, lockedError(annotation));
                    if (edited) logActivity(annotation, "edited");
                    if (created || edited) notify();
                    return json(created ? 201 : 200, { data: annotation });
                }
                const action = path.startsWith(`${base}/`) ? path.slice(base.length) : path;
                if (action === "/reserve" || action === "/unreserve") {
                    if (!validId(body.id) || !identifier(body.reservedBy))
                        return json(422, { error: "A valid id and reservedBy are required" });
                    const current = store.find(body.id);
                    if (!current) return json(404, { error: "Annotation not found" });
                    if (current.status !== "todo")
                        return json(409, { error: "Only todo annotations can be reserved" });
                    if (current.reservedBy && current.reservedBy !== body.reservedBy)
                        return json(409, { error: "Reserved by another processor" });
                    const owner = action === "/reserve" ? body.reservedBy : undefined;
                    if (current.reservedBy === owner) return json(200, { data: current });
                    const updated = store.setReservation(current, owner);
                    notify();
                    return json(200, { data: updated });
                }
                if (
                    ["/claim", "/complete", "/release"].includes(action) &&
                    body.claimHolder !== undefined &&
                    !identifier(body.claimHolder)
                )
                    return json(422, { error: "Invalid claimHolder" });
                if (action === "/claim") {
                    if (body.id !== undefined && !validId(body.id))
                        return json(422, { error: "Invalid annotation id" });
                    if (body.project !== undefined && !identifier(body.project))
                        return json(422, { error: "Invalid project" });
                    const annotation = store.claim(body.id, body.claimHolder, body.project);
                    if (!annotation && body.id !== undefined) {
                        const current = store.find(body.id);
                        if (!current) return json(404, { error: "Annotation not found" });
                        if (current.reservedBy) return json(409, lockedError(current));
                        if (!matchesProject(current, body.project))
                            return json(409, { error: "Annotation belongs to another project" });
                        return json(409, { error: "Annotation must be todo" });
                    }
                    if (!annotation) {
                        response.writeHead(204);
                        return response.end();
                    }
                    notify();
                    return json(200, { data: annotation });
                }
                if (["/complete", "/release"].includes(action)) {
                    if (
                        !validId(body.id) ||
                        (body.summary !== undefined && typeof body.summary !== "string") ||
                        (body.question !== undefined && typeof body.question !== "boolean") ||
                        (body.question === true && (action !== "/release" || !body.summary?.trim()))
                    )
                        return json(422, {
                            error: "A valid id, optional summary and question are required",
                        });
                    const current = store.find(body.id);
                    if (!current) return json(404, { error: "Annotation not found" });
                    if (current.reservedBy) return json(409, lockedError(current));
                    if (
                        current.claimedBy &&
                        current.claimedBy !== body.claimHolder &&
                        body.force !== true
                    )
                        return json(409, {
                            code: "claim_holder_mismatch",
                            error: "The claim holder does not match. Supply the original claimHolder.",
                        });
                    const status = action === "/complete" ? "done" : "todo";
                    if (current.status === status) return json(200, { data: current });
                    if (current.status !== "in_progress")
                        return json(409, { error: "Annotation must be in progress" });
                    const updated = store.transition(current, status, {
                        summary: body.summary,
                        question: body.question,
                    });
                    notify();
                    return json(200, { data: updated });
                }
                const match = path.slice(base.length).match(/^\/([^/]+)\/status$/);
                if (!match) return json(404, { error: "Not found" });
                const id = decodeId(match[1]);
                if (!validId(id)) return json(422, { error: "Invalid annotation id" });
                const current = store.find(id);
                if (!current) return json(404, { error: "Annotation not found" });
                if (
                    !normalizeStatus(body.status) ||
                    (body.summary !== undefined && typeof body.summary !== "string")
                )
                    return json(422, { error: "Invalid status or summary" });
                if (isProtected(current)) return json(409, lockedError(current));
                const updated = store.transition(current, normalizeStatus(body.status), {
                    summary: body.summary,
                });
                notify();
                json(200, { data: updated });
            } catch (error) {
                console.error(error.message);
                if (!response.headersSent) json(500, { error: "Could not process annotation" });
                else response.end();
            }
        });
        server.on("error", (error) => {
            console.error(error.message);
            process.exitCode = 1;
            stop();
        });
        server.listen(port, host, () => {
            if (stateFile)
                writeState(stateFile, {
                    pid: process.pid,
                    port: server.address().port,
                    url: `${serverUrl()}${base}`,
                    skillUrl: `${serverUrl()}/skill`,
                    store: store.path,
                    cwd: process.cwd(),
                    startedAt: new Date().toISOString(),
                });
            console.log(
                `Annotation server URL: ${serverUrl()}${base}\nSkill URL: ${serverUrl()}/skill\nStore: ${store.path}\nPaste the URL into Annotation server URL in the toolbar settings.\nPress Ctrl+C to stop.`,
            );
        });
        const stop = () => {
            if (stateFile) clearState(stateFile, process.pid);
            for (const stream of streams) stream.end();
            for (const watcher of watchers) watcher.close();
            clearTimeout(noticeTimer);
            store.close();
            server.close();
            server.closeAllConnections();
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
    }
} catch (error) {
    if (["start", "stop", "status"].includes(command))
        console.log(JSON.stringify({ running: false, error: error.message }));
    else console.error(error.message);
    process.exitCode = 1;
}
