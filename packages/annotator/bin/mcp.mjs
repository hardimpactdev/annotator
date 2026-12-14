#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { matchesProject } from "./project.mjs";

const { values } = parseArgs({ options: { url: { type: "string" } } });
const configured = values.url ?? process.env.ANNOTATOR_SERVER_URL;
const sessionHolder = `mcp-${randomUUID()}`;
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

function endpoint(value) {
    const url = new URL(value);
    if (
        url.protocol !== "http:" ||
        !(
            ["localhost", "[::1]"].includes(url.hostname) ||
            /^127\.\d+\.\d+\.\d+$/.test(url.hostname)
        ) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !["/", "/annotations", "/annotations/"].includes(url.pathname)
    )
        throw new Error("Use the local Annotator HTTP URL, with or without /annotations.");
    return url.origin + "/annotations";
}

async function readJson(response) {
    const text = await response.text();
    let result;
    try {
        result = JSON.parse(text);
    } catch {
        throw new Error(`HTTP ${response.status}${response.ok ? ": expected JSON" : ""}`);
    }
    if (!response.ok) {
        const detail = typeof result?.error === "string" ? `: ${result.error}` : "";
        throw new Error(`HTTP ${response.status}${detail}`);
    }
    return result;
}

async function probe(url) {
    const response = await fetch(new URL("/health", url), {
        signal: AbortSignal.timeout(2000),
        redirect: "error",
    });
    if ((await readJson(response))?.service !== "@nckrtl/annotator")
        throw new Error("Not an Annotator server.");
    return { url, holders: response.headers.get("Annotator-Claim-Holders") === "1" };
}

async function discover() {
    if (configured !== undefined) return probe(endpoint(configured));
    const directory = join(homedir(), ".annotator");
    const files = await readdir(directory).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
    });
    const candidates = files.filter((name) => /^server-.*\.json$/.test(name));
    const servers = new Map();
    await Promise.all(
        candidates.map(async (name) => {
            try {
                const state = JSON.parse(await readFile(join(directory, name), "utf8"));
                const url = endpoint(state.url ?? `http://127.0.0.1:${state.port}`);
                servers.set(url, await probe(url));
            } catch {
                // Ignore stale or incomplete state files. Only the server manages them.
            }
        }),
    );
    if (servers.size !== 1)
        throw new Error(
            `Found ${servers.size} local Annotator servers. Set --url or ANNOTATOR_SERVER_URL.`,
        );
    return servers.values().next().value;
}

// Stay on the same queue for the lifetime of the client, even if another server starts.
let server;
async function request(path, body) {
    server ??= await discover();
    if (body && !server.holders)
        throw new Error("Restart Annotator with a version that supports claim holders.");
    const response = await fetch(server.url + path, {
        signal: AbortSignal.timeout(10000),
        redirect: "error",
        ...(body && {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        }),
    });
    if (response.status === 204) return null;
    return (await readJson(response)).data;
}

const string = { type: "string", pattern: "\\S" };
const id = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$" };
const holder = {
    ...string,
    description: "Defaults to this MCP session. Reuse an explicit holder on subsequent calls.",
};
const project = {
    ...string,
    description:
        "Exact project name from native.project, project or metadata.project, in that order.",
};
const flag = { type: "boolean", default: false };
const tool = (name, description, properties, required = []) => ({
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
});
const tools = [
    tool("annotations_list", "List annotations in queue order.", {
        status: { type: "string", enum: ["todo", "in_progress", "done", "cancelled"] },
        project,
        includeScreenshots: flag,
    }),
    tool("annotations_get", "Read one annotation.", { id, includeScreenshot: flag }, ["id"]),
    tool(
        "annotations_claim",
        "Claim by ID or take the oldest eligible todo. Returns null when empty.",
        { id, project, holder },
    ),
    tool(
        "annotations_complete",
        "Finish a claim and record the result.",
        { id, summary: string, holder },
        ["id", "summary"],
    ),
    tool(
        "annotations_release",
        "Return a claim to todo. Set question to pause automatic claims until answered.",
        { id, summary: string, question: flag, holder },
        ["id", "summary"],
    ),
];

function validArguments({ properties, required }, args) {
    if (!args || typeof args !== "object" || Array.isArray(args)) return false;
    if (!required.every((key) => Object.hasOwn(args, key))) return false;
    return Object.entries(args).every(([key, value]) => {
        if (!Object.hasOwn(properties, key)) return false;
        const rule = properties[key];
        return (
            typeof value === rule.type &&
            (!rule.pattern || new RegExp(rule.pattern).test(value)) &&
            (!rule.enum || rule.enum.includes(value))
        );
    });
}

async function call(name, args) {
    if (name === "annotations_list") {
        const records = await request(args.includeScreenshots ? "" : "?screenshots=0");
        return records.filter(
            (record) =>
                (!args.status || record.status === args.status) &&
                matchesProject(record, args.project),
        );
    }
    if (name === "annotations_get") {
        // Escape the first letter of IDs that also name HTTP routes.
        const key = args.id.replace(/^events$/, "%65vents").replace(/^skill$/, "%73kill");
        return request("/" + key);
    }
    const { holder = sessionHolder, ...body } = args;
    return request("/" + name.slice("annotations_".length), { ...body, claimHolder: holder });
}

const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const error = (code, message) => ({ error: { code, message } });
async function dispatch(method, params) {
    switch (method) {
        case "initialize":
            return {
                result: {
                    protocolVersion: versions.includes(params?.protocolVersion)
                        ? params.protocolVersion
                        : versions[0],
                    capabilities: { tools: {} },
                    serverInfo: { name: "annotator-mcp", version },
                },
            };
        case "ping":
            return { result: {} };
        case "tools/list":
            return { result: { tools } };
        case "tools/call": {
            const spec = tools.find((entry) => entry.name === params?.name);
            const args = params?.arguments === undefined ? {} : params.arguments;
            if (!spec || !validArguments(spec.inputSchema, args))
                return error(-32602, "Unknown tool or invalid tool arguments");
            try {
                const data = await call(spec.name, args);
                const include = args.includeScreenshot || args.includeScreenshots;
                const text = JSON.stringify(data, (key, value) =>
                    key === "screenshot" && !include ? undefined : value,
                );
                return { result: { content: [{ type: "text", text }] } };
            } catch (failure) {
                return {
                    result: { isError: true, content: [{ type: "text", text: failure.message }] },
                };
            }
        }
        default:
            return error(-32601, "Method not found");
    }
}

function send(id, response) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...response }) + "\n");
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let message;
    try {
        message = JSON.parse(line);
    } catch {
        send(null, error(-32700, "Parse error"));
        continue;
    }
    if (
        message?.jsonrpc !== "2.0" ||
        typeof message.method !== "string" ||
        (message.id !== undefined &&
            typeof message.id !== "string" &&
            !Number.isInteger(message.id))
    ) {
        send(null, error(-32600, "Invalid Request"));
        continue;
    }
    // Notifications, including notifications/initialized, never receive a response.
    if (message.id === undefined) continue;
    send(message.id, await dispatch(message.method, message.params));
}
