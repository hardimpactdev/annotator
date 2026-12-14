import {
    existsSync,
    mkdirSync,
    openSync,
    closeSync,
    readFileSync,
    writeFileSync,
    renameSync,
    unlinkSync,
    readdirSync,
    statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { mayBeServer } from "./lifecycle.mjs";
import { matchesProject } from "./project.mjs";

export { matchesProject };
export const validId = (id) =>
    typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(id);
const states = {
    pending: "todo",
    todo: "todo",
    in_progress: "in_progress",
    resolved: "done",
    done: "done",
    cancelled: "cancelled",
};
const folderFor = (status) =>
    status === "todo" ? "todo" : status === "in_progress" ? "in-progress" : "done";
const ownershipFields = ["claimedAt", "claimedBy", "claimHolder", "reservedAt", "reservedBy"];
export const isProtected = (record) => record.status === "in_progress" || !!record.reservedBy;
/** Fields the server sets. A client cannot send them. */
const serverFields = [
    "number",
    "status",
    "createdAt",
    "revision",
    "syncError",
    "delivery",
    ...ownershipFields,
    "completedAt",
    "summary",
    "question",
];
const clientFields = (body) =>
    Object.fromEntries(Object.entries(body).filter(([key]) => !serverFields.includes(key)));
/** The site of a record. Desktop apps and other addresses without one never match. */
const originOf = (url) => {
    try {
        const { origin } = new URL(url);
        return origin === "null" ? undefined : origin;
    } catch {
        return undefined;
    }
};
export const normalizeStatus = (status) =>
    Object.hasOwn(states, status) ? states[status] : undefined;

export class AnnotationStore {
    constructor(path) {
        let legacy;
        if (
            (existsSync(path) && statSync(path).isFile()) ||
            (!existsSync(path) && existsSync(`${path}.legacy`))
        ) {
            legacy = existsSync(path) ? path : undefined;
            path = basename(path) === "annotations.json" ? dirname(path) : `${path}.d`;
        }
        this.path = path;
        mkdirSync(path, { recursive: true });
        this.lock = join(path, ".server.pid");
        if (existsSync(this.lock)) {
            const pid = Number(readFileSync(this.lock, "utf8"));
            if (!Number.isSafeInteger(pid) || pid <= 0)
                throw new Error(`Invalid store lock: ${this.lock}`);
            let running = true;
            try {
                process.kill(pid, 0);
            } catch (error) {
                // EPERM: the process exists and belongs to another user.
                if (error.code === "ESRCH") running = false;
                else if (error.code !== "EPERM") throw error;
            }
            // After a crash another program can get the old server's PID.
            if (running && mayBeServer(pid, statSync(this.lock).mtimeMs))
                throw new Error("This annotation store is already served by another process.");
            unlinkSync(this.lock);
        }
        const descriptor = openSync(this.lock, "wx", 0o600);
        writeFileSync(descriptor, String(process.pid));
        closeSync(descriptor);
        this.ownsLock = true;
        this.unreadableIds = new Set();
        this.fileErrors = new Map();
        try {
            this.deletedFile = join(path, ".deleted.json");
            const deleted = existsSync(this.deletedFile)
                ? JSON.parse(readFileSync(this.deletedFile, "utf8"))
                : [];
            if (!Array.isArray(deleted) || deleted.some((id) => !validId(id)))
                throw new Error("Invalid deleted annotation records");
            this.deletedIds = new Set(deleted);
            this.counterFile = join(path, ".sequence");
            this.lastNumber = existsSync(this.counterFile)
                ? Number(readFileSync(this.counterFile, "utf8"))
                : 0;
            if (!Number.isSafeInteger(this.lastNumber) || this.lastNumber < 0)
                throw new Error("Invalid annotation sequence");
            for (const directory of ["todo", "in-progress", "done"])
                mkdirSync(join(path, directory), { recursive: true });
            legacy ??= join(path, "annotations.json");
            if (existsSync(legacy)) {
                const records = JSON.parse(readFileSync(legacy, "utf8"));
                if (
                    !Array.isArray(records) ||
                    records.some(
                        (a) =>
                            !validId(a?.id) ||
                            typeof a.comment !== "string" ||
                            !normalizeStatus(a.status),
                    )
                )
                    throw new Error("Invalid legacy annotation store");
                for (const annotation of records) {
                    if (this.find(annotation.id)) continue;
                    const status = normalizeStatus(annotation.status);
                    this.write({
                        ...annotation,
                        status,
                        revision: Number.isSafeInteger(annotation.revision)
                            ? annotation.revision
                            : 1,
                    });
                }
                renameSync(legacy, `${legacy}.legacy`);
            }
            this.list();
        } catch (error) {
            this.close();
            throw error;
        }
    }
    close() {
        if (this.ownsLock) {
            this.ownsLock = false;
            unlinkSync(this.lock);
        }
    }
    recoverTransition() {
        const journal = join(this.path, ".transition.json");
        if (!existsSync(journal)) return;
        const { from, annotation } = JSON.parse(readFileSync(journal, "utf8"));
        if (
            !normalizeStatus(from) ||
            !validId(annotation?.id) ||
            !normalizeStatus(annotation.status) ||
            typeof annotation.comment !== "string" ||
            !Number.isSafeInteger(annotation.revision)
        )
            throw new Error("Invalid annotation transition journal");
        // Publish the complete new record before removing the old one. The journal
        // makes either interrupted write recoverable, including cleared fields.
        this.write(annotation);
        const source = join(this.path, folderFor(from), `${annotation.id}.json`);
        const target = join(this.path, folderFor(annotation.status), `${annotation.id}.json`);
        if (source !== target && existsSync(source)) unlinkSync(source);
        unlinkSync(journal);
    }
    list() {
        this.recoverTransition();
        const result = [];
        const ids = new Set();
        this.unreadableIds.clear();
        for (const folder of ["todo", "in-progress", "done"]) {
            for (const name of readdirSync(join(this.path, folder))) {
                if (!name.endsWith(".json")) continue;
                const file = join(this.path, folder, name);
                if (this.deletedIds.has(name.slice(0, -5))) {
                    unlinkSync(file);
                    continue;
                }
                let annotation;
                try {
                    annotation = JSON.parse(readFileSync(file, "utf8"));
                    if (
                        !validId(annotation?.id) ||
                        name !== `${annotation.id}.json` ||
                        typeof annotation.comment !== "string" ||
                        !Number.isSafeInteger(annotation.revision)
                    )
                        throw new Error("Invalid annotation record");
                    if (ids.has(annotation.id)) throw new Error("Duplicate annotation record");
                    this.fileErrors.delete(file);
                } catch (error) {
                    // Preserve bad files for repair. A temporary parse failure is not
                    // a deletion and must never become a permanent tombstone.
                    this.unreadableIds.add(name.slice(0, -5));
                    const reason =
                        error instanceof SyntaxError
                            ? "Invalid JSON"
                            : (error.code ?? error.message);
                    if (this.fileErrors.get(file) !== reason) {
                        console.error(`Could not read annotation file ${file}: ${reason}`);
                        this.fileErrors.set(file, reason);
                    }
                    continue;
                }
                ids.add(annotation.id);
                // External directory moves still determine status; server transitions
                // recover their full payload from the journal before scanning.
                const status =
                    folder === "todo"
                        ? "todo"
                        : folder === "in-progress"
                          ? "in_progress"
                          : annotation.status === "cancelled"
                            ? "cancelled"
                            : "done";
                if (annotation.status !== status) {
                    annotation.status = status;
                    annotation.revision++;
                    this.write(annotation);
                }
                result.push(annotation);
            }
        }
        result.sort(
            (a, b) =>
                (a.createdAt ?? a.timestamp ?? 0) - (b.createdAt ?? b.timestamp ?? 0) ||
                a.id.localeCompare(b.id),
        );
        this.saveNumber(
            Math.max(
                this.lastNumber,
                ...result.map((a) =>
                    Number.isSafeInteger(a.number) && a.number > 0 ? a.number : 0,
                ),
            ),
        );
        const numbers = new Set();
        for (const annotation of result) {
            if (
                !Number.isSafeInteger(annotation.number) ||
                annotation.number < 1 ||
                numbers.has(annotation.number)
            ) {
                annotation.number = this.nextNumber();
                this.write(annotation);
            }
            numbers.add(annotation.number);
        }
        return result;
    }
    saveNumber(number) {
        if (number === this.lastNumber) return;
        writeFileSync(`${this.counterFile}.tmp`, String(number), { mode: 0o600 });
        renameSync(`${this.counterFile}.tmp`, this.counterFile);
        this.lastNumber = number;
    }
    nextNumber() {
        if (this.lastNumber >= Number.MAX_SAFE_INTEGER)
            throw new Error("Annotation sequence exhausted");
        this.saveNumber(this.lastNumber + 1);
        return this.lastNumber;
    }
    rememberDeleted(ids) {
        const deleted = new Set([...this.deletedIds, ...ids]);
        if (deleted.size === this.deletedIds.size) return;
        writeFileSync(`${this.deletedFile}.tmp`, JSON.stringify([...deleted]), { mode: 0o600 });
        renameSync(`${this.deletedFile}.tmp`, this.deletedFile);
        this.deletedIds = deleted;
    }
    remove(id, pathname, origin) {
        const removed = this.list().filter((annotation) => {
            if (id !== undefined && annotation.id !== id) return false;
            if (pathname !== undefined) {
                if (annotation.native || annotation.pathname !== pathname) return false;
                // Without a site, only legacy records without a URL can match.
                if (origin === undefined) return !annotation.url;
            }
            return origin === undefined || originOf(annotation.url) === origin;
        });
        this.rememberDeleted(removed.map((annotation) => annotation.id));
        for (const annotation of removed)
            unlinkSync(join(this.path, folderFor(annotation.status), `${annotation.id}.json`));
        return removed;
    }
    find(id) {
        return this.list().find((a) => a.id === id);
    }
    write(annotation) {
        const target = join(this.path, folderFor(annotation.status), `${annotation.id}.json`);
        writeFileSync(`${target}.tmp`, JSON.stringify(annotation, null, 2), { mode: 0o600 });
        renameSync(`${target}.tmp`, target);
    }
    create(body) {
        const records = this.list();
        const existing = records.find((a) => a.id === body.id);
        // Overlay retries can include stale status and copies of server-owned fields.
        if (
            existing &&
            isProtected(existing) &&
            (existing.comment !== body.comment ||
                ownershipFields.some(
                    (field) => Object.hasOwn(body, field) && body[field] !== existing[field],
                ))
        )
            return { annotation: existing, created: false, locked: true };
        if (typeof body.comment !== "string" || !body.comment.trim()) return { invalid: true };
        if (existing) {
            // The same comment is a retry. A new comment is an edit, while the work is still open.
            if (existing.comment === body.comment) return { annotation: existing, created: false };
            if (existing.status !== "todo")
                return { annotation: existing, created: false, locked: true };
            const annotation = {
                ...existing,
                ...clientFields(body),
                revision: Math.max(0, ...records.map((a) => a.revision)) + 1,
            };
            this.write(annotation);
            return { annotation, created: false, edited: true };
        }
        if (this.unreadableIds.has(body.id))
            throw new Error(
                `Repair the unreadable annotation file for ${body.id} before reusing its id.`,
            );
        const annotation = {
            ...clientFields(body),
            number: this.nextNumber(),
            status: "todo",
            createdAt: Date.now(),
            revision: Math.max(0, ...records.map((a) => a.revision)) + 1,
            syncError: null,
        };
        this.write(annotation);
        return { annotation, created: true };
    }
    transition(annotation, status, { summary, question, claimHolder } = {}) {
        const updated = {
            ...annotation,
            status,
            summary: summary ?? annotation.summary,
            revision: Math.max(0, ...this.list().map((a) => a.revision)) + 1,
        };
        if (status === "in_progress") {
            updated.claimedAt = Date.now();
            if (claimHolder) updated.claimedBy = claimHolder;
            else delete updated.claimedBy;
            delete updated.completedAt;
            if (updated.question) delete updated.summary;
            delete updated.question;
        }
        if (status === "todo") {
            if (question === true) updated.question = true;
            else delete updated.question;
            delete updated.claimedBy;
            delete updated.claimedAt;
            delete updated.completedAt;
        }
        if (status === "done") updated.completedAt = Date.now();
        if (folderFor(annotation.status) === folderFor(status)) {
            this.write(updated);
        } else {
            // Atomic intent commit: recovery rolls forward the complete record.
            // No await between selecting work and committing; one server owns the store.
            const journal = join(this.path, ".transition.json");
            writeFileSync(
                `${journal}.tmp`,
                JSON.stringify({ from: annotation.status, annotation: updated }),
                { mode: 0o600 },
            );
            renameSync(`${journal}.tmp`, journal);
            this.recoverTransition();
        }
        return updated;
    }
    claim(id, claimHolder, project) {
        const annotation = this.list().find(
            (a) =>
                a.status === "todo" &&
                !a.reservedBy &&
                matchesProject(a, project) &&
                (id === undefined ? !a.question : a.id === id),
        );
        return annotation ? this.transition(annotation, "in_progress", { claimHolder }) : null;
    }
    setReservation(annotation, reservedBy) {
        const updated = {
            ...annotation,
            revision: Math.max(0, ...this.list().map((a) => a.revision)) + 1,
        };
        if (reservedBy) {
            updated.reservedBy = reservedBy;
            updated.reservedAt = Date.now();
        } else {
            delete updated.reservedBy;
            delete updated.reservedAt;
        }
        this.write(updated);
        return updated;
    }
}
