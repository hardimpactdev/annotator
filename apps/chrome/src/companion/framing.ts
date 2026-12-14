import type { Readable, Writable } from "node:stream";
import { MAX_NATIVE_MESSAGE_BYTES } from "../shared/protocol";

export class NativeFramingError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "NativeFramingError";
    }
}

export function encodeNativeMessage(
    message: unknown,
    maxBytes = MAX_NATIVE_MESSAGE_BYTES,
): Buffer {
    const payload = Buffer.from(JSON.stringify(message), "utf8");
    if (payload.length === 0 || payload.length > maxBytes) {
        throw new NativeFramingError(`Outgoing native message size out of bounds: ${payload.length}`);
    }
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    return Buffer.concat([header, payload]);
}

export function writeNativeMessage(
    stream: Writable,
    message: unknown,
    maxBytes = MAX_NATIVE_MESSAGE_BYTES,
): boolean {
    const frame = encodeNativeMessage(message, maxBytes);
    return stream.write(frame);
}

export type NativeReaderCallbacks = {
    onMessage: (message: unknown) => void;
    onError: (error: Error) => void;
    onEnd: () => void;
};

/**
 * Incremental Chrome Native Messaging frame decoder (4-byte LE length + UTF-8 JSON).
 * Enforces a hard maximum frame size before allocating or parsing.
 */
export function attachNativeReader(
    stream: Readable,
    callbacks: NativeReaderCallbacks,
    maxBytes = MAX_NATIVE_MESSAGE_BYTES,
): () => void {
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let closed = false;

    const fail = (error: Error) => {
        if (closed) return;
        closed = true;
        cleanup();
        callbacks.onError(error);
    };

    const onData = (chunk: Buffer | string) => {
        if (closed) return;
        const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        buffer = buffer.length === 0 ? next : Buffer.concat([buffer, next]);

        while (buffer.length >= 4) {
            const length = buffer.readUInt32LE(0);
            if (length === 0 || length > maxBytes) {
                fail(new NativeFramingError(`Invalid incoming native message length: ${length}`));
                return;
            }
            if (buffer.length < 4 + length) break;
            const raw = buffer.subarray(4, 4 + length).toString("utf8");
            buffer = buffer.subarray(4 + length);
            let parsed: unknown;
            try {
                parsed = JSON.parse(raw);
            } catch {
                fail(new NativeFramingError("Malformed JSON in native message"));
                return;
            }
            callbacks.onMessage(parsed);
            if (closed) return;
        }
    };

    const onEnd = () => {
        if (closed) return;
        closed = true;
        cleanup();
        callbacks.onEnd();
    };

    const onError = (err: Error) => fail(err);

    const cleanup = () => {
        stream.off("data", onData);
        stream.off("end", onEnd);
        stream.off("close", onEnd);
        stream.off("error", onError);
    };

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("close", onEnd);
    stream.on("error", onError);

    return () => {
        closed = true;
        cleanup();
    };
}
