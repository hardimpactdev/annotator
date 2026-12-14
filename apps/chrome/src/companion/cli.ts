import { createHash } from "node:crypto";
import {
    chmodSync,
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NATIVE_HOST_NAME, SURFACE_ID_PREFIX } from "../shared/protocol";
import { defaultSurfacesDirectory, type SurfaceManifestFile } from "./surface-manifest";

const EXTENSION_ID_RE = /^[a-p]{32}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Maps version-specific Node executable paths (Homebrew Cellar, Vite+ js_runtime, Volta,
 * nvm, asdf, mise) to their stable upgrade-resilient shim or symlink path when available.
 */
export function resolveStableNodePath(rawNodePath: string): string {
    const resolved = resolve(rawNodePath);

    // Vite+: <prefix>/.vite-plus/js_runtime/node/<ver>/bin/node -> <prefix>/.vite-plus/bin/node
    const vitePlus = resolved.match(/^(.+\/\.vite-plus)\/js_runtime\/node\/[^/]+\/bin\/node$/);
    if (vitePlus) {
        const stable = join(vitePlus[1], "bin", "node");
        if (existsSync(stable)) return stable;
    }

    // Homebrew Cellar: <prefix>/Cellar/node[@ver]/<ver>/bin/node -> <prefix>/bin/node
    const cellar = resolved.match(/^(.+)\/Cellar\/node(?:@[^/]+)?\/[^/]+\/bin\/node$/);
    if (cellar) {
        const stable = join(cellar[1], "bin", "node");
        if (existsSync(stable)) return stable;
    }

    // Volta: <prefix>/.volta/tools/image/node/<ver>/bin/node -> <prefix>/.volta/bin/node
    const volta = resolved.match(/^(.+\/\.volta)\/tools\/image\/node\/[^/]+\/bin\/node$/);
    if (volta) {
        const stable = join(volta[1], "bin", "node");
        if (existsSync(stable)) return stable;
    }

    // nvm: <prefix>/.nvm/versions/node/<ver>/bin/node -> <prefix>/.nvm/current/bin/node
    const nvm = resolved.match(/^(.+\/\.nvm)\/versions\/node\/[^/]+\/bin\/node$/);
    if (nvm) {
        const stable = join(nvm[1], "current", "bin", "node");
        if (existsSync(stable)) return stable;
    }

    // mise / asdf shims
    const mise = resolved.match(/^(.+\/\.local\/share\/mise)\/installs\/node\/[^/]+\/bin\/node$/);
    if (mise) {
        const stable = join(mise[1], "shims", "node");
        if (existsSync(stable)) return stable;
    }
    const asdf = resolved.match(/^(.+\/\.asdf)\/installs\/nodejs\/[^/]+\/bin\/node$/);
    if (asdf) {
        const stable = join(asdf[1], "shims", "node");
        if (existsSync(stable)) return stable;
    }

    return resolved;
}

/**
 * Returns an ordered, deduplicated list of absolute trusted Node.js executable paths.
 * Never scans untrusted PATH entries or relative paths.
 */
export function buildTrustedNodeCandidates(options: {
    nodePath?: string;
    fallbackNodePaths?: string[];
    home?: string;
} = {}): string[] {
    const home = options.home ?? homedir();
    const rawPreferred = options.nodePath ?? process.execPath;
    const preferredStable = resolveStableNodePath(rawPreferred);

    const ordered = [
        preferredStable,
        ...(options.fallbackNodePaths ?? []).map((p) => resolveStableNodePath(p)),
        join(home, ".vite-plus", "bin", "node"),
        join(home, ".volta", "bin", "node"),
        join(home, ".local", "share", "mise", "shims", "node"),
        join(home, ".asdf", "shims", "node"),
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ];

    const seen = new Set<string>();
    const result: string[] = [];
    for (const candidate of ordered) {
        if (!candidate || !isAbsolute(candidate) || CONTROL_CHAR_RE.test(candidate)) continue;
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        result.push(candidate);
    }
    return result;
}

/**
 * Matches Chromium's `crx_file::id_util::GenerateIdForPath` for unpacked extensions:
 * SHA-256 of the canonicalized UTF-8 directory path, first 16 bytes mapped nibbles -> 'a'..'p'.
 */
export function computeExtensionIdFromPath(dirPath: string): string {
    const canonical = existsSync(dirPath) ? realpathSync(dirPath) : resolve(dirPath);
    const digest = createHash("sha256").update(Buffer.from(canonical, "utf8")).digest();
    let id = "";
    for (let i = 0; i < 16; i += 1) {
        const byte = digest[i];
        id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
        id += String.fromCharCode(97 + (byte & 0x0f));
    }
    return id;
}

export function isValidExtensionId(value: unknown): value is string {
    return typeof value === "string" && EXTENSION_ID_RE.test(value);
}

export function defaultInstallDir(home = homedir()): string {
    return join(home, "Library", "Application Support", "com.nckrtl.annotator", "chrome-bridge");
}

export function defaultChromeManifestDir(home = homedir()): string {
    if (process.platform === "darwin") {
        return join(home, "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts");
    }
    return join(home, ".config", "google-chrome", "NativeMessagingHosts");
}

function shellQuote(value: string): string {
    if (CONTROL_CHAR_RE.test(value)) {
        throw new Error("Refusing to quote path containing control characters");
    }
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function writeAtomic(filePath: string, content: string, mode: number): void {
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    writeFileSync(tmp, content, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, filePath);
}

export type InstallOptions = {
    sourceDir: string;
    installDir?: string;
    manifestDir?: string;
    extensionPath?: string;
    extensionId?: string;
    nodePath?: string;
    fallbackNodePaths?: string[];
    surfacesDir?: string;
};

export type InstallResult = {
    installDir: string;
    launcherPath: string;
    hostScriptPath: string;
    extensionPath: string;
    extensionId: string;
    manifestPath: string;
    nodeCandidates: string[];
};

export function installBridge(options: InstallOptions): InstallResult {
    const sourceDir = resolve(options.sourceDir);
    const sourceHost = join(sourceDir, "companion", "host.mjs");
    const sourceExtension = join(sourceDir, "extension");
    if (!existsSync(sourceHost)) {
        throw new Error(`Missing companion host build at ${sourceHost}. Run build first.`);
    }

    const installDir = resolve(options.installDir ?? defaultInstallDir());
    const manifestDir = resolve(options.manifestDir ?? defaultChromeManifestDir());
    const nodeCandidates = buildTrustedNodeCandidates({
        nodePath: options.nodePath,
        fallbackNodePaths: options.fallbackNodePaths,
    });
    if (nodeCandidates.length === 0) {
        throw new Error("No valid trusted Node.js runtime candidates found.");
    }

    const companionDir = join(installDir, "companion");
    const binDir = join(installDir, "bin");
    mkdirSync(companionDir, { recursive: true, mode: 0o755 });
    mkdirSync(binDir, { recursive: true, mode: 0o755 });

    const hostScriptPath = join(companionDir, "host.mjs");
    cpSync(sourceHost, hostScriptPath, { force: true });
    chmodSync(hostScriptPath, 0o644);

    let extensionPath: string;
    if (options.extensionPath) {
        extensionPath = resolve(options.extensionPath);
        if (!existsSync(join(extensionPath, "manifest.json"))) {
            throw new Error(`No extension manifest.json found at ${extensionPath}`);
        }
    } else {
        if (!existsSync(join(sourceExtension, "manifest.json"))) {
            throw new Error(`Missing built extension at ${sourceExtension}. Run build first.`);
        }
        extensionPath = join(installDir, "extension");
        rmSync(extensionPath, { recursive: true, force: true });
        cpSync(sourceExtension, extensionPath, { recursive: true, force: true });
    }

    const canonicalExtensionPath = realpathSync(extensionPath);
    const extensionId = options.extensionId ?? computeExtensionIdFromPath(canonicalExtensionPath);
    if (!isValidExtensionId(extensionId)) {
        throw new Error(`Invalid Chrome extension ID "${extensionId}". Expected 32 chars in [a-p].`);
    }

    const launcherPath = join(binDir, "annotator-chrome-host");
    const quotedCandidates = nodeCandidates.map((c) => `  ${shellQuote(c)} \\`).join("\n");
    const launcherBody = [
        "#!/bin/sh",
        "# Annotator Chrome Native Messaging Host launcher.",
        "# Resolves Node.js >=22 from explicit trusted upgrade-stable paths (never scanning PATH)",
        "# and uses exec so process.ppid stays Chrome's browser process.",
        "set -eu",
        "",
        `HOST_SCRIPT=${shellQuote(hostScriptPath)}`,
        ...(options.surfacesDir
            ? [`export ANNOTATOR_SURFACES_DIR=${shellQuote(resolve(options.surfacesDir))}`]
            : []),
        "",
        "try_exec_node() {",
        '  candidate="$1"',
        '  [ -n "$candidate" ] || return 1',
        '  [ -f "$candidate" ] || return 1',
        '  [ -x "$candidate" ] || return 1',
        '  major="$("$candidate" -p \'parseInt(process.versions.node, 10)\' 2>/dev/null || printf \'0\')"',
        '  case "$major" in',
        "    ''|*[!0-9]*) return 1 ;;",
        "  esac",
        '  if [ "$major" -ge 22 ]; then',
        "    shift",
        '    exec "$candidate" "$HOST_SCRIPT" "$@"',
        "  fi",
        "  return 1",
        "}",
        "",
        "for candidate in \\",
        quotedCandidates.replace(/\s*\\$/, ""),
        "do",
        '  try_exec_node "$candidate" "$@" || true',
        "done",
        "",
        "printf '%s\\n' 'annotator-chrome-host: no trusted Node.js >=22 runtime found' >&2",
        "exit 127",
        "",
    ].join("\n");
    writeAtomic(launcherPath, launcherBody, 0o755);

    const manifestPath = join(manifestDir, `${NATIVE_HOST_NAME}.json`);
    const manifestBody = `${JSON.stringify(
        {
            name: NATIVE_HOST_NAME,
            description: "Annotator Chrome Surface Companion",
            path: launcherPath,
            type: "stdio",
            allowed_origins: [`chrome-extension://${extensionId}/`],
        },
        null,
        2,
    )}\n`;
    writeAtomic(manifestPath, manifestBody, 0o644);

    return {
        installDir,
        launcherPath,
        hostScriptPath,
        extensionPath: canonicalExtensionPath,
        extensionId,
        manifestPath,
        nodeCandidates,
    };
}

export type UninstallOptions = {
    installDir?: string;
    manifestDir?: string;
    surfacesDir?: string;
};

export type UninstallResult = {
    removedManifest: boolean;
    removedInstallDir: boolean;
    removedSurfaceFiles: string[];
};

export function uninstallBridge(options: UninstallOptions = {}): UninstallResult {
    const installDir = resolve(options.installDir ?? defaultInstallDir());
    const manifestDir = resolve(options.manifestDir ?? defaultChromeManifestDir());
    const surfacesDir = resolve(options.surfacesDir ?? defaultSurfacesDirectory());

    const manifestPath = join(manifestDir, `${NATIVE_HOST_NAME}.json`);
    let removedManifest = false;
    if (existsSync(manifestPath)) {
        unlinkSync(manifestPath);
        removedManifest = true;
    }

    let removedInstallDir = false;
    if (existsSync(installDir)) {
        rmSync(installDir, { recursive: true, force: true });
        removedInstallDir = true;
    }

    const removedSurfaceFiles: string[] = [];
    if (existsSync(surfacesDir)) {
        for (const name of readdirSync(surfacesDir)) {
            if (!/^\d+\.json$/.test(name)) continue;
            const filePath = join(surfacesDir, name);
            try {
                const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<SurfaceManifestFile>;
                const isChromeSurfaces =
                    Array.isArray(parsed.surfaces) &&
                    parsed.surfaces.length > 0 &&
                    parsed.surfaces.every(
                        (s) => typeof s?.id === "string" && s.id.startsWith(SURFACE_ID_PREFIX),
                    );
                const isIdleChromeBridge =
                    Array.isArray(parsed.surfaces) &&
                    parsed.surfaces.length === 0 &&
                    parsed.control?.surfaceKind === "browser" &&
                    typeof parsed.control?.activateUrl === "string";
                if (isChromeSurfaces || isIdleChromeBridge) {
                    unlinkSync(filePath);
                    removedSurfaceFiles.push(filePath);
                }
            } catch {
                // Leave non-Chrome or unreadable manifests untouched.
            }
        }
    }

    return { removedManifest, removedInstallDir, removedSurfaceFiles };
}

export type BridgeStatus = {
    installed: boolean;
    manifestPath: string;
    launcherPath: string | null;
    allowedOrigins: string[];
    readyChromeBridges: Array<{
        pid: number;
        sessionId: string | null;
    }>;
    activeChromeSurfaces: Array<{
        pid: number;
        surfaceId: string;
        generation: number | null;
        windowId: number | null;
    }>;
};

export function readBridgeStatus(options: UninstallOptions = {}): BridgeStatus {
    const manifestDir = resolve(options.manifestDir ?? defaultChromeManifestDir());
    const surfacesDir = resolve(options.surfacesDir ?? defaultSurfacesDirectory());
    const manifestPath = join(manifestDir, `${NATIVE_HOST_NAME}.json`);

    let launcherPath: string | null = null;
    let allowedOrigins: string[] = [];
    let installed = false;
    if (existsSync(manifestPath)) {
        try {
            const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
                path?: unknown;
                allowed_origins?: unknown;
            };
            launcherPath = typeof parsed.path === "string" ? parsed.path : null;
            allowedOrigins = Array.isArray(parsed.allowed_origins)
                ? parsed.allowed_origins.filter((v): v is string => typeof v === "string")
                : [];
            installed = Boolean(launcherPath && existsSync(launcherPath));
        } catch {
            installed = false;
        }
    }

    const readyChromeBridges: BridgeStatus["readyChromeBridges"] = [];
    const activeChromeSurfaces: BridgeStatus["activeChromeSurfaces"] = [];
    if (existsSync(surfacesDir)) {
        for (const name of readdirSync(surfacesDir)) {
            if (!/^\d+\.json$/.test(name)) continue;
            const filePath = join(surfacesDir, name);
            try {
                const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<SurfaceManifestFile>;
                if (parsed.control?.surfaceKind === "browser") {
                    readyChromeBridges.push({
                        pid: typeof parsed.pid === "number" ? parsed.pid : -1,
                        sessionId:
                            typeof parsed.control.sessionId === "string"
                                ? parsed.control.sessionId
                                : null,
                    });
                }
                if (!Array.isArray(parsed.surfaces)) continue;
                for (const s of parsed.surfaces) {
                    if (typeof s?.id === "string" && s.id.startsWith(SURFACE_ID_PREFIX)) {
                        activeChromeSurfaces.push({
                            pid: typeof parsed.pid === "number" ? parsed.pid : -1,
                            surfaceId: s.id,
                            generation: typeof s.generation === "number" ? s.generation : null,
                            windowId: typeof s.windowId === "number" ? s.windowId : null,
                        });
                    }
                }
            } catch {
                // Ignore unrelated or malformed files.
            }
        }
    }

    return {
        installed,
        manifestPath,
        launcherPath,
        allowedOrigins,
        readyChromeBridges,
        activeChromeSurfaces,
    };
}

function parseFlags(args: string[]): Record<string, string | boolean> {
    const out: Record<string, string | boolean> = {};
    for (let i = 0; i < args.length; i += 1) {
        const token = args[i];
        if (!token.startsWith("--")) continue;
        const eq = token.indexOf("=");
        if (eq !== -1) {
            out[token.slice(2, eq)] = token.slice(eq + 1);
            continue;
        }
        const key = token.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
            out[key] = next;
            i += 1;
        } else {
            out[key] = true;
        }
    }
    return out;
}

function defaultSourceDir(): string {
    const here = dirname(fileURLToPath(import.meta.url));
    // Bundled layout: <root>/companion/cli.mjs -> <root>
    if (existsSync(join(here, "host.mjs"))) {
        return resolve(here, "..");
    }
    // Source layout: apps/chrome/src/companion/cli.ts -> apps/chrome/dist
    return resolve(here, "..", "..", "dist");
}

function main(argv: string[]): void {
    const [command, ...rest] = argv;
    const flags = parseFlags(rest);
    const asJson = flags.json === true;

    const str = (k: string): string | undefined =>
        typeof flags[k] === "string" ? (flags[k] as string) : undefined;

    switch (command) {
        case "install": {
            const result = installBridge({
                sourceDir: str("source-dir") ?? defaultSourceDir(),
                installDir: str("install-dir"),
                manifestDir: str("manifest-dir"),
                extensionPath: str("extension-path"),
                extensionId: str("extension-id"),
                nodePath: str("node-path"),
                surfacesDir: str("surfaces-dir"),
            });
            if (asJson) {
                console.log(JSON.stringify(result, null, 2));
                return;
            }
            console.log("Installed Annotator Chrome companion bridge.");
            console.log(`  Native manifest: ${result.manifestPath}`);
            console.log(`  Companion host:  ${result.launcherPath}`);
            console.log(`  Extension path:  ${result.extensionPath}`);
            console.log(`  Extension ID:    ${result.extensionId}`);
            console.log("");
            console.log("Next steps (one-time setup, Chrome profile untouched):");
            console.log("  1. Open chrome://extensions in Chrome and enable Developer mode.");
            console.log(`  2. New install: click "Load unpacked" and select: ${result.extensionPath}`);
            console.log("     Upgrading 0.1.0: click Reload on Annotator Chrome Bridge (re-enable if Chrome prompts for http/https access).");
            console.log("  3. Press ⌥⌘A in Annotator on any http/https tab. No per-site Allow or popup click needed.");
            return;
        }

        case "uninstall": {
            const result = uninstallBridge({
                installDir: str("install-dir"),
                manifestDir: str("manifest-dir"),
                surfacesDir: str("surfaces-dir"),
            });
            if (asJson) {
                console.log(JSON.stringify(result, null, 2));
                return;
            }
            console.log("Uninstalled Annotator Chrome companion bridge.");
            console.log(`  Removed manifest:     ${result.removedManifest ? "yes" : "not found"}`);
            console.log(`  Removed install dir:  ${result.removedInstallDir ? "yes" : "not found"}`);
            console.log(`  Removed surface files: ${result.removedSurfaceFiles.length}`);
            console.log("  Remove the extension from chrome://extensions if still loaded.");
            return;
        }

        case "status": {
            const status = readBridgeStatus({
                manifestDir: str("manifest-dir"),
                surfacesDir: str("surfaces-dir"),
            });
            console.log(JSON.stringify(status, null, 2));
            return;
        }

        case "extension-id": {
            const targetPath = str("extension-path") ?? rest[0];
            if (!targetPath) {
                console.error("Usage: cli extension-id <extension-directory>");
                process.exit(1);
            }
            console.log(computeExtensionIdFromPath(targetPath));
            return;
        }

        default:
            console.error(
                "Usage: annotator-chrome-cli <install|uninstall|status|extension-id> [--install-dir DIR] [--manifest-dir DIR] [--extension-path DIR] [--extension-id ID] [--json]",
            );
            process.exit(1);
    }
}

const isDirectEntry =
    typeof process.argv[1] === "string" &&
    (process.argv[1].endsWith("/cli.mjs") || process.argv[1].endsWith("/cli.ts"));

if (isDirectEntry) {
    main(process.argv.slice(2));
}
