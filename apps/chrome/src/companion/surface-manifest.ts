import { randomBytes } from "node:crypto";
import {
    chmodSync,
    mkdirSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isUsableRect, type Rect } from "../shared/sanitize";

export type SurfaceManifestEntry = {
    id: string;
    label?: string;
    windowId?: number;
    frame: Rect;
    hitTestUrl: string;
    token: string;
    sessionId: string;
    generation: number;
    surfaceKind: "browser";
    zIndex?: number;
};

export type SurfaceManifestFile = {
    pid: number;
    surfaces: SurfaceManifestEntry[];
};

export function defaultSurfacesDirectory(home = homedir()): string {
    return process.env.ANNOTATOR_SURFACES_DIR || join(home, ".annotator", "surfaces");
}

function isLoopbackHitTestUrl(raw: string): boolean {
    try {
        const parsed = new URL(raw);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
        return parsed.hostname === "127.0.0.1" || parsed.hostname === "::1" || parsed.hostname === "localhost";
    } catch {
        return false;
    }
}

/**
 * Manages atomic `0600` updates to `~/.annotator/surfaces/<chromePid>.json`
 * scoped strictly to one companion `sessionId`.
 */
export class SurfaceManifestWriter {
    readonly directory: string;
    readonly chromePid: number;
    readonly sessionId: string;
    readonly filePath: string;

    constructor(options: { directory?: string; chromePid: number; sessionId: string }) {
        if (!Number.isInteger(options.chromePid) || options.chromePid <= 0) {
            throw new Error(`Invalid Chrome PID: ${options.chromePid}`);
        }
        if (!options.sessionId.trim()) {
            throw new Error("sessionId must be non-empty");
        }
        this.directory = options.directory ?? defaultSurfacesDirectory();
        this.chromePid = options.chromePid;
        this.sessionId = options.sessionId;
        this.filePath = join(this.directory, `${this.chromePid}.json`);
    }

    write(entry: SurfaceManifestEntry): void {
        if (!entry.id.trim() || !entry.token.trim()) {
            throw new Error("Surface manifest entry requires non-empty id and token");
        }
        if (entry.sessionId !== this.sessionId) {
            throw new Error("Surface manifest entry sessionId mismatch");
        }
        if (!Number.isInteger(entry.generation) || entry.generation < 0) {
            throw new Error("Surface manifest entry requires nonnegative integer generation");
        }
        if (!isUsableRect(entry.frame)) {
            throw new Error("Surface manifest entry requires a usable frame");
        }
        if (!isLoopbackHitTestUrl(entry.hitTestUrl)) {
            throw new Error("Surface manifest entry requires a loopback hitTestUrl");
        }

        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        try {
            chmodSync(this.directory, 0o700);
        } catch {
            // Best-effort directory permissions.
        }

        const payload: SurfaceManifestFile = {
            pid: this.chromePid,
            surfaces: [
                {
                    id: entry.id,
                    ...(entry.label ? { label: entry.label } : {}),
                    ...(entry.windowId !== undefined ? { windowId: entry.windowId } : {}),
                    frame: {
                        x: entry.frame.x,
                        y: entry.frame.y,
                        width: entry.frame.width,
                        height: entry.frame.height,
                    },
                    hitTestUrl: entry.hitTestUrl,
                    token: entry.token,
                    sessionId: entry.sessionId,
                    generation: entry.generation,
                    surfaceKind: "browser",
                    ...(entry.zIndex !== undefined ? { zIndex: entry.zIndex } : {}),
                },
            ],
        };

        const tmpPath = join(
            this.directory,
            `.${this.chromePid}.${randomBytes(6).toString("hex")}.tmp`,
        );
        const body = JSON.stringify(payload);
        try {
            writeFileSync(tmpPath, body, { mode: 0o600 });
            chmodSync(tmpPath, 0o600);
            renameSync(tmpPath, this.filePath);
        } catch (error) {
            try {
                unlinkSync(tmpPath);
            } catch {
                // Ignore temp cleanup failure.
            }
            throw error;
        }
    }

    /**
     * Removes `<chromePid>.json` only if it belongs to this companion's `sessionId`.
     * Never deletes a manifest owned by a newer companion session.
     */
    clear(): boolean {
        let raw: string;
        try {
            raw = readFileSync(this.filePath, "utf8");
        } catch {
            return false;
        }
        try {
            const parsed = JSON.parse(raw) as Partial<SurfaceManifestFile>;
            const ownedByUs =
                parsed.pid === this.chromePid &&
                Array.isArray(parsed.surfaces) &&
                parsed.surfaces.some((s) => s && s.sessionId === this.sessionId);
            if (!ownedByUs) return false;
        } catch {
            return false;
        }
        try {
            unlinkSync(this.filePath);
            return true;
        } catch {
            return false;
        }
    }
}
