import { createStore } from "./core/store";
import {
    checkTransport,
    findTransport,
    listTransports,
    type AnnotationTransport,
    type TransportSubscription,
} from "./transport";
import {
    dismissAnnotations,
    isDismissed,
    loadAnnotations,
    saveAnnotations,
    reconcileServerAnnotations,
} from "./store";
import type { Annotation } from "./types";

export type AnnotationSync = {
    annotations: Annotation[];
    resolvedIds: string[];
    inProgressIds: string[];
};
export type AnnotationChangeTargets = Record<string, string>;
export type AnnotationEventHandlers = {
    onCreated?: (annotations: Annotation[]) => void;
    onResolved?: (ids: string[], toById?: AnnotationChangeTargets) => void;
    onDeleted?: (ids: string[]) => void;
    onProgress?: (ids: string[], toById?: AnnotationChangeTargets) => void;
    onPending?: (ids: string[]) => void;
};
export const serviceConnection = createStore<
    "Connecting" | "Connected" | "Unavailable" | "Host integration"
>("Host integration");
/** Local server URL in server mode; empty when a transport delivers. */
let serviceUrl = "";
let transport: AnnotationTransport | undefined;
let generation = 0;
let discoverUrl = "";
let eventsUrl = "";
export type ServiceOptions = {
    /** Local annotation server endpoint. */
    serverUrl?: string;
    /** Delivery mode used when the tab has no saved choice: "server" or a transport id. */
    delivery?: string;
    /** Same-origin endpoint to probe when nothing is configured. */
    discoverUrl?: string;
};
let defaults: ServiceOptions = {};
const configurationListeners = new Set<() => void>();
/** "server" is the built-in local server; any other value is a transport id. */
export type DeliveryMode = "server" | (string & {});
export const deliveryMode = createStore<DeliveryMode>("server");
export const localSessionCount = createStore(0);
export const removalError = createStore("");
const localMutations = new Map<string, Promise<unknown>>();
function mutateLocal<T>(url: string, operation: () => Promise<T>): Promise<T> {
    const previous = localMutations.get(url) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    localMutations.set(url, pending);
    void pending
        .finally(() => {
            if (localMutations.get(url) === pending) localMutations.delete(url);
        })
        .catch(() => {});
    return pending;
}
function rememberNumber(value: unknown): void {
    if (
        settings.mode !== "server" ||
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value <= localSessionCount.getSnapshot()
    )
        return;
    localSessionCount.setState(value);
    try {
        sessionStorage.setItem(`annotate:counter:${serviceUrl}`, String(value));
    } catch {
        /* Optional storage. */
    }
}
type ServiceSettings = { mode: DeliveryMode; serviceUrl: string };
let settings: ServiceSettings = { mode: "server", serviceUrl: "" };
export function serviceSettings() {
    return { ...settings };
}
export function saveServiceSettings(url: string, mode: DeliveryMode): void {
    if (mode === "server") {
        if (!url.trim()) throw new Error("Enter the annotation server URL.");
        if (!["http:", "https:"].includes(new URL(url, window.location.href).protocol))
            throw new Error("Use an HTTP or HTTPS URL.");
    } else if (!findTransport(mode)) throw new Error(`Unknown delivery mode: ${mode}`);
    const override = { mode, serviceUrl: url.trim() };
    try {
        sessionStorage.setItem("annotate:service", JSON.stringify(override));
    } catch {
        /* Optional storage. */
    }
    configureAnnotationService(defaults, override);
}
const revisions = new Map<string, number>();
function defaultMode(options: ServiceOptions): DeliveryMode {
    if (options.delivery === "server" || (options.delivery && findTransport(options.delivery)))
        return options.delivery;
    return options.serverUrl ? "server" : (listTransports()[0]?.id ?? "server");
}
export function configureAnnotationService(
    options: ServiceOptions = {},
    override?: ServiceSettings,
): void {
    defaults = options;
    const fallback = defaultMode(options);
    if (!override) {
        try {
            const saved = JSON.parse(sessionStorage.getItem("annotate:service") ?? "null");
            if (saved && typeof saved.serviceUrl === "string") {
                override = {
                    serviceUrl: saved.serviceUrl,
                    mode:
                        saved.mode === "server" || findTransport(saved.mode)
                            ? saved.mode
                            : saved.mode === "browser" || saved.serviceUrl
                              ? "server"
                              : fallback,
                };
            }
        } catch {
            /* Optional storage. */
        }
    }
    settings = override ?? { mode: fallback, serviceUrl: options.serverUrl ?? "" };
    discoverUrl =
        !override && settings.mode === "server" && !options.serverUrl
            ? (options.discoverUrl ?? "")
            : "";
    deliveryMode.setState(settings.mode);
    removalError.setState("");
    transport = settings.mode === "server" ? undefined : findTransport(settings.mode);
    serviceUrl =
        settings.mode === "server" && settings.serviceUrl
            ? resolveAnnotationServerUrl(settings.serviceUrl)
            : "";
    localSessionCount.setState(0);
    try {
        rememberNumber(Number(sessionStorage.getItem(`annotate:counter:${serviceUrl}`)));
    } catch {
        /* Optional storage. */
    }
    eventsUrl = "";
    serviceConnection.setState(serviceUrl || transport ? "Connecting" : "Host integration");
    generation++;
    revisions.clear();
    configurationListeners.forEach((restart) => restart());
}
/** Use the same transport for connection checks and annotation writes. */
export function resolveAnnotationServerUrl(value: string): string {
    // A fragment never reaches the server, and it would swallow what is added to the URL.
    const url = value.trim().replace(/#.*$/, "").replace(/\/$/, "");
    if (!url) throw new Error("Enter an annotation server URL.");
    const target = new URL(url, window.location.href);
    if (!["http:", "https:"].includes(target.protocol))
        throw new Error("Use an HTTP or HTTPS URL.");
    const bridge = document.querySelector<HTMLMetaElement>(
        'meta[name="annotate-local-server-proxy"]',
    )?.content;
    if (
        bridge?.startsWith("/") &&
        !bridge.startsWith("//") &&
        target.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) &&
        target.pathname.replace(/\/$/, "") === "/annotations"
    )
        return `${bridge}/${target.port || "80"}/annotations`;
    return url;
}

export async function checkAnnotationServer(url: string, signal: AbortSignal): Promise<void> {
    const target = resolveAnnotationServerUrl(url);
    const response = await fetch(target, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) throw new Error(`Server returned HTTP ${response.status}.`);
    const body = await response.json();
    if (!Array.isArray(body.data ?? body.annotations))
        throw new Error("This URL is not an annotation endpoint.");
}

export function parseAnnotation(value: unknown): Annotation | null {
    if (!value || typeof value !== "object") return null;
    const item = value as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id || typeof item.comment !== "string") return null;
    return {
        ...item,
        status:
            item.status === "todo" ? "pending" : item.status === "done" ? "resolved" : item.status,
    } as Annotation;
}
/** `endpoint` with a path segment and query values added. Keeps a query the endpoint has. */
function endpointUrl(endpoint: string, segment = "", query: Record<string, string> = {}): string {
    const mark = endpoint.indexOf("?");
    const path = mark < 0 ? endpoint : endpoint.slice(0, mark);
    const values = new URLSearchParams(mark < 0 ? "" : endpoint.slice(mark + 1));
    for (const [key, value] of Object.entries(query)) values.set(key, value);
    const search = values.toString();
    return `${path}${segment ? `/${encodeURIComponent(segment)}` : ""}${search ? `?${search}` : ""}`;
}
function siteOf(url: string): string | undefined {
    try {
        const { origin } = new URL(url);
        return origin === "null" ? undefined : origin;
    } catch {
        return undefined;
    }
}
/** An address that is no web address, such as a desktop app's, is another site too. */
function isOtherSite(url: string | undefined): boolean {
    return Boolean(url) && siteOf(url!) !== window.location.origin;
}
/**
 * A change that the server did not accept stays on the pin, with its error, until the server
 * has something newer. Otherwise the next list would silently put the old text back.
 */
export function keepsLocalChange(local: Annotation | undefined, incoming: Annotation): boolean {
    return (
        local?.delivery === "error" &&
        incoming.delivery !== "error" &&
        !["resolved", "cancelled"].includes(incoming.status ?? "pending") &&
        (local.revision ?? 0) >= (incoming.revision ?? 0)
    );
}
function receive(value: unknown): Annotation | null {
    const annotation = parseAnnotation(value);
    if (annotation) rememberNumber(annotation.number);
    if (!annotation || isDismissed(annotation.id)) return null;
    if (
        typeof annotation.revision !== "number" ||
        annotation.revision < (revisions.get(annotation.id) ?? 0)
    )
        return null;
    revisions.set(annotation.id, annotation.revision);
    // A shared server also holds other sites and desktop apps. Do not cache their records.
    if ("native" in annotation || isOtherSite(annotation.url)) return annotation;
    // Update all paths, including pages not currently mounted, before advancing the event cursor.
    const path = annotation.pathname || window.location.pathname;
    const cached = loadAnnotations(path);
    if (
        keepsLocalChange(
            cached.find((a) => a.id === annotation.id),
            annotation,
        )
    )
        return annotation;
    const existing = cached.filter((a) => a.id !== annotation.id);
    saveAnnotations(
        annotation.status === "resolved" || annotation.status === "cancelled"
            ? existing
            : [...existing, annotation],
        path,
    );
    return annotation;
}
async function request(path: string, annotation?: Annotation): Promise<unknown> {
    const response = await fetch(path, {
        ...(annotation
            ? {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(annotation),
              }
            : {}),
        signal: AbortSignal.timeout(10000),
    });
    const result = (await response.json()) as { error?: string | { message?: string } };
    if (!response.ok)
        throw new Error(
            (typeof result.error === "string" ? result.error : result.error?.message) ||
                `Annotation service returned HTTP ${response.status}`,
        );
    return result;
}
async function ensureAvailable(target: AnnotationTransport): Promise<void> {
    if (!target.check) return;
    const availability = await checkTransport(target.id);
    if (availability.state !== "available") throw new Error(availability.reason);
}
export async function pushAnnotation(annotation: Annotation): Promise<Annotation | null> {
    const pathname = annotation.pathname ?? window.location.pathname;
    const working: Annotation = {
        ...annotation,
        url: annotation.url ?? window.location.href,
        pathname,
        status: annotation.status ?? "pending",
    };
    const existing = loadAnnotations(pathname).filter((a) => a.id !== annotation.id);
    saveAnnotations([...existing, working], pathname);
    if (!serviceUrl && !transport) {
        const failed = {
            ...working,
            delivery: "error" as const,
            syncError:
                settings.mode === "server"
                    ? "Enter the annotation server URL in settings."
                    : "No annotation delivery configured.",
        };
        saveAnnotations([...existing, failed], pathname);
        return failed;
    }
    const current = generation;
    try {
        let result: unknown;
        if (transport) {
            const target = transport;
            await ensureAvailable(target);
            if (current !== generation) return working;
            result = await target.submit(working);
        } else {
            const endpoint = serviceUrl;
            const response = (await mutateLocal(endpoint, () => request(endpoint, working))) as {
                annotation?: unknown;
                data?: unknown;
            };
            result = response.annotation ?? response.data;
        }
        return receive(result);
    } catch (error) {
        const failed = {
            ...working,
            syncError: error instanceof Error ? error.message : "Could not submit annotation",
            delivery: "error" as const,
        };
        if (!isDismissed(failed.id))
            saveAnnotations(
                [...loadAnnotations(pathname).filter((a) => a.id !== failed.id), failed],
                pathname,
            );
        return failed;
    }
}
export async function retryAnnotation(annotation: Annotation): Promise<Annotation | null> {
    const target = transport;
    if (!target?.retry || !annotation.revision) return pushAnnotation(annotation);
    const current = generation;
    try {
        await ensureAvailable(target);
        if (current !== generation) return annotation;
        return receive(await target.retry(annotation));
    } catch (error) {
        return {
            ...annotation,
            syncError: error instanceof Error ? error.message : "Retry failed",
        };
    }
}
function summary(annotations: Annotation[]): AnnotationSync {
    return {
        annotations,
        resolvedIds: annotations
            .filter((a) => a.status === "resolved" || a.status === "cancelled")
            .map((a) => a.id),
        inProgressIds: annotations.filter((a) => a.status === "in_progress").map((a) => a.id),
    };
}
export async function fetchAnnotationSync(): Promise<AnnotationSync> {
    if (discoverUrl) {
        const started = generation;
        const candidate = discoverUrl;
        discoverUrl = "";
        try {
            const response = await fetch(candidate, { signal: AbortSignal.timeout(5000) });
            const body = await response.json();
            if (
                started === generation &&
                response.ok &&
                body.meta?.service === "@nckrtl/annotator" &&
                Array.isArray(body.data)
            ) {
                configureAnnotationService(defaults, { mode: "server", serviceUrl: candidate });
            }
        } catch {
            /* No same-origin server: keep manual local setup. */
        }
    }
    const current = generation;
    if (transport) {
        try {
            const records = await transport.list();
            if (current !== generation) return summary([]);
            if (!Array.isArray(records)) throw new Error("Invalid annotation list");
            serviceConnection.setState("Connected");
            return summary(records.flatMap((value) => receive(value) ?? []));
        } catch {
            if (current === generation) serviceConnection.setState("Unavailable");
        }
    } else if (serviceUrl) {
        try {
            // Screenshots stay on the server; the pins do not need them.
            const result = (await request(endpointUrl(serviceUrl, "", { screenshots: "0" }))) as {
                annotations?: unknown[];
                data?: unknown[];
                meta?: {
                    eventsUrl?: string;
                    lastNumber?: number;
                    deletedIds?: string[];
                };
            };
            if (current !== generation) return summary([]);
            serviceConnection.setState("Connected");
            rememberNumber(result.meta?.lastNumber);
            if (result.meta?.eventsUrl) {
                const endpoint = new URL(serviceUrl, window.location.href);
                const candidate = new URL(result.meta.eventsUrl, endpoint);
                if (candidate.origin === endpoint.origin) eventsUrl = candidate.href;
            }
            const deletedIds = Array.isArray(result.meta?.deletedIds)
                ? result.meta.deletedIds.filter((id): id is string => typeof id === "string")
                : [];
            dismissAnnotations(deletedIds);
            const records = result.annotations ?? result.data;
            if (!Array.isArray(records)) throw new Error("Invalid annotation list");
            const missingIds = reconcileServerAnnotations(
                records.flatMap((value) => parseAnnotation(value) ?? []),
            );
            const snapshot = summary(records.flatMap((value) => receive(value) ?? []));
            snapshot.resolvedIds.push(...deletedIds, ...missingIds);
            return snapshot;
        } catch {
            if (current === generation) serviceConnection.setState("Unavailable");
            /* Keep local annotations visible when the service is offline. */
        }
    }
    return summary(loadAnnotations(window.location.pathname));
}
export function subscribeAnnotationEvents(handlers: AnnotationEventHandlers): () => void {
    let stop = () => {};
    const start = () => {
        stop();
        if (!serviceUrl && !transport) return;
        const target = transport;
        let closed = false;
        let fetching = false;
        let again = false;
        let stream: EventSource | undefined;
        const refresh = async () => {
            if (closed) return;
            if (fetching) {
                again = true;
                return;
            }
            fetching = true;
            const result = await fetchAnnotationSync();
            fetching = false;
            if (closed) return;
            if (eventsUrl && !stream) {
                stream = new EventSource(eventsUrl);
                stream.onmessage = () => void refresh();
            }
            handlers.onCreated?.(result.annotations);
            handlers.onProgress?.(result.inProgressIds);
            handlers.onResolved?.(result.resolvedIds);
            if (again) {
                again = false;
                void refresh();
            }
        };
        let connection: TransportSubscription | undefined;
        if (target?.subscribe) {
            const subscribe = target.subscribe;
            void (target.check ? checkTransport(target.id) : Promise.resolve(null)).then(
                (availability) => {
                    if (closed || (availability && availability.state !== "available")) return;
                    connection = subscribe(() => void refresh());
                },
            );
        }
        // Poll only when no event would tell us about a change, and never from a hidden tab.
        const hidden = () => document.visibilityState === "hidden";
        // A stream can die without closing, for example after sleep. So an open stream slows
        // the poll down to once a minute; it does not stop it.
        const streaming = () => stream?.readyState === EventSource.OPEN;
        let ticks = 0;
        const timer = setInterval(() => {
            ticks++;
            if (hidden() || connection?.live() || (streaming() && ticks % 4 !== 0)) return;
            void refresh();
        }, 15000);
        const onVisible = () => {
            if (!hidden() && !connection?.live()) void refresh();
        };
        document.addEventListener("visibilitychange", onVisible);
        stop = () => {
            closed = true;
            clearInterval(timer);
            document.removeEventListener("visibilitychange", onVisible);
            connection?.stop();
            stream?.close();
        };
        void refresh();
    };
    configurationListeners.add(start);
    start();
    return () => {
        configurationListeners.delete(start);
        stop();
    };
}
type RemovalScope = { id?: string; pathname?: string; origin?: string };
async function removeLocalAnnotations(scope: RemovalScope): Promise<boolean> {
    const { id, pathname, origin } = scope;
    removalError.setState("");
    if (settings.mode !== "server" || !serviceUrl) return true;
    const endpoint = serviceUrl;
    const remove = async (url: string) => {
        const response = await fetch(url, { method: "DELETE", signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
    };
    try {
        await mutateLocal(endpoint, async () => {
            if (id) return remove(endpointUrl(endpoint, id));
            if (origin === undefined && pathname === undefined) return remove(endpoint);
            // Older servers can ignore scope or include native records. Check before each bulk delete.
            const site = origin ?? window.location.origin;
            const list = (await request(endpointUrl(endpoint, "", { screenshots: "0" }))) as {
                annotations?: unknown[];
                data?: unknown[];
                meta?: { removesBySite?: boolean; removesWebPages?: boolean };
            };
            if (pathname !== undefined && list.meta?.removesWebPages === true)
                return remove(endpointUrl(endpoint, "", { pathname, origin: site }));
            if (pathname === undefined && list.meta?.removesBySite === true)
                return remove(endpointUrl(endpoint, "", { origin: site }));
            for (const value of list.annotations ?? list.data ?? []) {
                const record = parseAnnotation(value);
                if (!record?.url || siteOf(record.url) !== site) continue;
                if (pathname !== undefined && ("native" in record || record.pathname !== pathname))
                    continue;
                await remove(endpointUrl(endpoint, record.id));
            }
        });
        return true;
    } catch {
        removalError.setState(
            id
                ? "Could not delete annotation from the local server. Try deleting it again."
                : pathname !== undefined
                  ? "Could not remove the annotations on this page from the local server. Try again."
                  : "Could not remove all annotations from the local server. Try the bin button again.",
        );
        return false;
    }
}
/** Remove the annotations of one page or one site from the local server. */
export function clearSyncedAnnotations(
    scope: { pathname?: string; origin?: string } = {},
): Promise<boolean> {
    return removeLocalAnnotations(scope);
}
export async function deleteSyncedAnnotation(id: string): Promise<boolean> {
    if (!(await removeLocalAnnotations({ id }))) return false;
    dismissAnnotations([id]);
    const pathname = window.location.pathname;
    saveAnnotations(
        loadAnnotations(pathname).filter((annotation) => annotation.id !== id),
        pathname,
    );
    return true;
}
