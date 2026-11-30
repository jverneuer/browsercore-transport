import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, type Socket } from "node:net";
import type { Clock, DnsResolver, EventProvider, Net } from "@browsercore/contracts";
import { connect, systemClock, TcpTransport, type Transport, type TransportId, type TransportOptions, type TransportState } from "../src/index.js";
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
    private readonly accepted: Socket[] = [];
    private readonly acceptWaiters: Array<(sock: Socket) => void> = [];

    private constructor(server: ReturnType<typeof createServer>, port: number) {
        this.server = server;
        this.port = port;
        server.on("connection", (sock: Socket) => {
            sock.on("error", () => {});
            const waiter = this.acceptWaiters.shift();
            if (waiter !== undefined) {
                waiter(sock);
            } else {
                this.accepted.push(sock);
            }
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

    /** Resolves with the next accepted server-side socket (for driving terminal paths). */
    public nextAccepted(): Promise<Socket> {
        const existing = this.accepted.shift();
        if (existing !== undefined) {
            return Promise.resolve(existing);
        }
        return new Promise<Socket>((resolve) => {
            this.acceptWaiters.push(resolve);
        });
    }

    public async close(): Promise<void> {
        for (const sock of this.accepted) {
            sock.destroy();
        }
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

// ---------------------------------------------------------------------------
// Per-terminal-path delivery: whatever closes a transport, the pool-style
// `"close"` watcher observes EXACTLY ONE `"close"`, a `"state"` observer sees
// `"closed"`, and the shared provider's listener counts return to the
// baseline. (Clearing the channels before those final emissions — or skipping
// the detach on any path — fails these tests.)
// ---------------------------------------------------------------------------

/** Watcher bundle attached in the pool's shape: close + state + error. */
interface TerminalWatch {
    closeEvents: boolean[];
    states: string[];
    closed: Promise<void>;
}

function watchTerminal(transport: Transport): TerminalWatch {
    const watch: TerminalWatch = {
        closeEvents: [],
        states: [],
        closed: undefined as unknown as Promise<void>,
    };
    watch.closed = new Promise<void>((resolve) => {
        transport.on("close", () => {
            watch.closeEvents.push(true);
            resolve();
        });
    });
    transport.on("state", (...args: unknown[]) => {
        const [state] = args as [TransportState];
        watch.states.push(state.state);
    });
    transport.on("error", (): void => {});
    return watch;
}

/** Bounded wait so a missing delivery FAILS instead of hanging the suite. */
function within<T>(promise: Promise<T>, label: string): Promise<T> {
    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 2_000);
        }),
    ]);
}

describe("terminal-path delivery and detach", () => {
    it("error close (RST): one close event, state closed, provider back to baseline", async () => {
        const loopback = await Loopback.create();
        try {
            const { provider, emitter } = createRealEventProvider();
            const transport = await connect({ host: "127.0.0.1", port: loopback.port, ipv6: false, net: nodeNet, dns: mockDns("127.0.0.1"), events: provider });
            const watch = watchTerminal(transport);
            const serverSock = await loopback.nextAccepted();
            // Unread data + destroy() → RST → the client socket errors before it closes.
            serverSock.write("payload");
            serverSock.resetAndDestroy();
            await within(watch.closed, "the close event (error close)");
            expect(watch.closeEvents).toHaveLength(1);
            expect(watch.states).toContain("closed");
            expect(totalListeners(emitter)).toBe(0);
        } finally {
            await loopback.close();
        }
    });

    it("unexpected close (server FIN): one close event, state closed, provider back to baseline", async () => {
        const loopback = await Loopback.create();
        try {
            const { provider, emitter } = createRealEventProvider();
            const transport = await connect({ host: "127.0.0.1", port: loopback.port, ipv6: false, net: nodeNet, dns: mockDns("127.0.0.1"), events: provider });
            const watch = watchTerminal(transport);
            const serverSock = await loopback.nextAccepted();
            serverSock.end();
            await within(watch.closed, "the close event (unexpected close)");
            expect(watch.closeEvents).toHaveLength(1);
            expect(watch.states).toContain("closed");
            expect(totalListeners(emitter)).toBe(0);
        } finally {
            await loopback.close();
        }
    });

    it("user close(): one close event, state closing -> closed in order, provider back to baseline", async () => {
        const loopback = await Loopback.create();
        try {
            const { provider, emitter } = createRealEventProvider();
            const transport = await connect({ host: "127.0.0.1", port: loopback.port, ipv6: false, net: nodeNet, dns: mockDns("127.0.0.1"), events: provider });
            const watch = watchTerminal(transport);
            await transport.close();
            await within(watch.closed, "the close event (user close)");
            expect(watch.closeEvents).toHaveLength(1);
            // The state observer attaches after connect(), so the initial
            // "open" is not recorded; close() delivers "closing" then "closed".
            expect(watch.states).toEqual(["closing", "closed"]);
            expect(totalListeners(emitter)).toBe(0);
        } finally {
            await loopback.close();
        }
    });

    it("destroyed socket + close(): one close event, state closed, provider back to baseline", async () => {
        const loopback = await Loopback.create();
        try {
            const { provider, emitter } = createRealEventProvider();
            const transport = await connect({ host: "127.0.0.1", port: loopback.port, ipv6: false, net: nodeNet, dns: mockDns("127.0.0.1"), events: provider });
            const watch = watchTerminal(transport);
            // Destroy the underlying socket and call close() in the SAME tick:
            // close() then sees `socket.destroyed` and takes the early-out
            // branch — the socket's own close event must still deliver the
            // final `"close"` to the watcher before the channels detach.
            await loopback.nextAccepted();
            (transport as unknown as { socket: Socket }).socket.destroy();
            await transport.close();
            await within(watch.closed, "the close event (destroyed socket)");
            expect(watch.closeEvents).toHaveLength(1);
            expect(watch.states).toContain("closed");
            expect(totalListeners(emitter)).toBe(0);
        } finally {
            await loopback.close();
        }
    });

    it("close() during connect: channels detached, provider back to baseline", async () => {
        // The transport instance only escapes `connect()` once established, so
        // the cancellation path drives the instance directly (private
        // constructor + `_establish` — the seam deterministic-clock.test.ts
        // uses for the same path).
        type TransportFactory = new (id: TransportId, events: EventProvider, clock: Clock) => TcpTransport;
        const clock = systemClock;
        const hangingNet: Net = {
            connect: () => new Promise<Socket>(() => {}) as unknown as Socket,
        };
        const neverDns: DnsResolver = { lookup: () => new Promise(() => {}) };
        const { provider, emitter } = createRealEventProvider();
        const Ctor = TcpTransport as unknown as TransportFactory;
        const transport = new Ctor("transport_cancel_hygiene" as TransportId, provider, clock);
        const watch = watchTerminal(transport);
        const establishing = (transport as unknown as { _establish(options: TransportOptions): Promise<void> })._establish({
            host: "cancel-hygiene.example",
            port: 443,
            connectTimeoutMs: 5_000,
            net: hangingNet,
            dns: neverDns,
            clock,
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(transport.state.state).toBe("connecting");
        await transport.close();
        await expect(establishing).rejects.toThrow(/connect aborted/);
        expect(watch.states).toEqual(["closed"]);
        await within(watch.closed, "the close event (cancel)");
        expect(watch.closeEvents).toHaveLength(1);
        expect(totalListeners(emitter)).toBe(0);
    });
});
