import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, type Socket } from "node:net";
import type { EventProvider } from "@browsercore/contracts";
import { connect } from "../src/index.js";
import { nodeNet, mockDns } from "./helpers.js";

/**
 * Shared-bus listener hygiene: creating, using and closing N transports over
 * ONE process-shared EventProvider must leave the provider's listener counts
 * exactly where they started — no per-connection listener may outlive a
 * closed transport.
 *
 * This is the production shape for browsersmith: the composition root injects
 * its process-wide `nodeEventProvider` singleton into every transport, and the
 * connection pool attaches a `close` watcher per pooled connection. Owners run
 * millions of crawls per process, so a listener retained per connection grows
 * the shared bus without bound.
 */

/** An EventProvider backed by a REAL node:events EventEmitter. */
function createRealEventProvider(): { provider: EventProvider; emitter: EventEmitter } {
    const emitter = new EventEmitter();
    const provider: EventProvider = {
        on: (event, listener) => emitter.on(event, listener),
        once: (event, listener) => emitter.once(event, listener),
        off: (event, listener) => emitter.off(event, listener),
        removeListener: (event, listener) => emitter.removeListener(event, listener),
        emit: (event, ...args) => emitter.emit(event, ...args),
        listenerCount: (event) => emitter.listenerCount(event),
        removeAllListeners: (event) => {
            if (event === undefined) emitter.removeAllListeners();
            else emitter.removeAllListeners(event);
        },
    };
    return { provider, emitter };
}

/** Total listeners across every event name of the base emitter. */
function totalListeners(emitter: EventEmitter): number {
    return emitter.eventNames().reduce((sum, name) => sum + emitter.listenerCount(name), 0);
}

/** Minimal loopback TCP server on an ephemeral port (echoes one byte per chunk). */
class Loopback {
    public readonly port: number;
    private readonly server: ReturnType<typeof createServer>;

    private constructor(server: ReturnType<typeof createServer>, port: number) {
        this.server = server;
        this.port = port;
        server.on("connection", (sock: Socket) => {
            sock.on("error", () => {});
            sock.on("data", (chunk: Buffer) => sock.write(chunk));
        });
    }

    public static create(): Promise<Loopback> {
        return new Promise((resolve) => {
            const server = createServer();
            server.listen(0, "127.0.0.1", () => {
                const addr = server.address();
                if (!addr || typeof addr === "string") {
                    throw new Error("expected ephemeral port");
                }
                resolve(new Loopback(server, addr.port));
            });
        });
    }

    public async close(): Promise<void> {
        await new Promise<void>((resolve) => this.server.close(() => resolve()));
    }
}

describe("shared-bus listener hygiene", () => {
    it("returns the shared provider's listener counts to baseline after every closed transport", async () => {
        const loopback = await Loopback.create();
        try {
            const { provider, emitter } = createRealEventProvider();
            const baseline = totalListeners(emitter);
            expect(baseline).toBe(0);

            // 30 full connect/use/close cycles — comfortably past the 10-listener
            // default EventEmitter warning threshold.
            for (let i = 0; i < 30; i++) {
                const transport = await connect({
                    host: "127.0.0.1",
                    port: loopback.port,
                    ipv6: false,
                    net: nodeNet,
                    dns: mockDns("127.0.0.1"),
                    events: provider,
                });
                // The pool-watcher shape: one "close" listener per live connection,
                // exactly what @browsercore/fetch's pool attaches.
                const closeWatcher = (): void => {};
                transport.on("close", closeWatcher);
                await transport.write(new TextEncoder().encode(`ping-${i}`));
                const chunk = await transport.read();
                expect(new TextDecoder().decode(chunk)).toBe(`ping-${i}`);
                await transport.close();
                // The transport is closed; NOTHING it registered may remain on
                // the shared bus.
                expect(totalListeners(emitter), `cycle ${i}: listeners left on the shared bus`).toBe(baseline);
            }
        } finally {
            await loopback.close();
        }
    });

    it("fires no MaxListenersExceededWarning while clients churn over the shared provider", async () => {
        const loopback = await Loopback.create();
        const warnings: string[] = [];
        const onWarning = (w: NodeJS.ErrnoException & { name?: string }): void => {
            if (w.name === "MaxListenersExceededWarning") warnings.push(w.message);
        };
        process.on("warning", onWarning);
        try {
            const { provider } = createRealEventProvider();
            for (let i = 0; i < 30; i++) {
                const transport = await connect({
                    host: "127.0.0.1",
                    port: loopback.port,
                    ipv6: false,
                    net: nodeNet,
                    dns: mockDns("127.0.0.1"),
                    events: provider,
                });
                transport.on("close", (): void => {});
                await transport.close();
            }
            expect(warnings).toEqual([]);
        } finally {
            process.off("warning", onWarning);
            await loopback.close();
        }
    });
});
