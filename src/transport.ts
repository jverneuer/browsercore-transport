/**
 * Transport: a reliable, ordered byte stream over TCP.
 *
 * No knowledge of TLS, HTTP, or browser fingerprints. Higher layers compose on top.
 * The stateful lifecycle lives in `TcpTransport`; timer and backpressure concerns
 * are composed in from dedicated modules so each file stays focused.
 *
 * Platform-specific socket implementations are injected via {@link TransportOptions.net}
 * — this class never imports `node:net` directly, keeping the transport
 * runtime-agnostic (Node, Bun, Deno, Cloudflare Workers, mocks).
 */

import type { Clock, EventProvider, Socket } from "@browsercore/contracts";
import {
    systemClock,
    type CloseReason,
    type ConnectStrategy,
    type Deferred,
    type DrainQueue,
    type Transport,
    type TransportId,
    type TransportOptions,
    type TransportState,
    type TransportTimers,
} from "./types.js";
import { TransportError, ensureTransportError } from "./errors.js";
import { assertNever } from "./utils.js";
import { createScopedEventProvider } from "./events.js";
import { createDeferred } from "./deferred.js";
import { createDrainQueue } from "./drain.js";
import { createTransportTimers } from "./timers.js";
import { resolveHost } from "./resolve.js";
import { startConnectJob, type ConnectJob, type ConnectJobOutcome } from "./connect-job.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_IPV6 = true;
const DEFAULT_NO_DELAY = true;
/**
 * Chrome 140's default connect shape is the default here too: full
 * resolution, per-family sub-jobs, the 300 ms `kIPv6FallbackTime` hand-off.
 * HappyEyeballsV3 stays an experiment in Chrome — it stays opt-in here.
 */
const DEFAULT_CONNECT_STRATEGY: ConnectStrategy = "chrome";

/**
 * Prefix for the per-instance event channels this transport registers on the
 * injected EventProvider (see {@link TcpTransport} event scoping).
 */
const EVENT_CHANNEL_PREFIX = "tcp";

/**
 * Process-wide serial that makes event channels unique per TcpTransport
 * instance. {@link TransportId} is a caller-supplied correlation handle —
 * `connect` even mints it from `clock.now()`, so two transports created in the
 * same millisecond (or with the same explicit id) can share one — and channel
 * keys derived from `id` alone would cross-deliver events between them.
 */
let eventChannelSerial = 0;

/**
 * Concrete transport implementation over an injected {@link Net} socket.
 *
 * A reliable, ordered byte stream with no knowledge of TLS, HTTP, or browser
 * fingerprints. Higher layers (tls, http1, http2) compose exclusively through
 * this class. The stateful lifecycle lives here; timer and backpressure concerns
 * are composed in from {@link TransportTimers} and {@link DrainQueue} so each
 * file stays focused.
 *
 * Use {@link connect} to obtain an instance rather than constructing directly.
 *
 * @example
 * ```ts
 * const transport = await connect({ host: "example.com", port: 443 });
 * await transport.write(new TextEncoder().encode("hello"));
 * const chunk = await transport.read();
 * await transport.close();
 * ```
 *
 * @see Transport for the public interface.
 * @see connect for the factory entry point.
 * @since 0.1.0
 */
export class TcpTransport implements Transport {
    public readonly id: TransportId;
    private readonly events: EventProvider;
    /**
     * Time + timer source (canonical `Clock` from @browsercore/contracts).
     * Connect/idle/read deadlines read `monotonic()` — never `now()` deltas,
     * which wall-clock drift (NTP steps) would corrupt. Injected via
     * {@link TcpTransport.create} from `options.clock ?? systemClock`.
     */
    private readonly clock: Clock;
    // `_state` is the one exception to the no-underscore rule: the public
    // `get state()` getter (required by the Transport interface) already
    // claims the name `state`, so the backing field keeps a trailing marker.
    private _state: TransportState = { state: "connecting" };
    private socket: Socket | undefined;
    private readBuffer: Uint8Array[] = [];
    private pendingRead: Deferred<Uint8Array> | undefined;
    private timers!: TransportTimers;
    private drain!: DrainQueue;
    /** The connect job driving DNS + attempts while `state` is "connecting". */
    private connectJob: ConnectJob | undefined;

    // -------------------------------------------------------------------------
    // EventProvider delegation — decouples the transport from any specific
    // runtime event system. All methods operate on the per-instance scoped
    // view of the injected provider, so a shared provider never cross-delivers
    // events between transports.
    // -------------------------------------------------------------------------

    public on(event: string, listener: (...args: unknown[]) => void): void {
        this.events.on(event, listener);
    }

    public once(event: string, listener: (...args: unknown[]) => void): void {
        this.events.once(event, listener);
    }

    public off(event: string, listener: (...args: unknown[]) => void): void {
        this.events.off(event, listener);
    }

    public removeListener(event: string, listener: (...args: unknown[]) => void): void {
        this.events.removeListener(event, listener);
    }

    public emit(event: string, ...args: unknown[]): boolean {
        return this.events.emit(event, ...args);
    }

    public listenerCount(event: string): number {
        return this.events.listenerCount(event);
    }

    public removeAllListeners(event?: string): void {
        this.events.removeAllListeners(event);
    }

    /** Current lifecycle state (read-only through this getter). */
    public get state(): TransportState {
        return this._state;
    }

    /**
     * Factory: resolve DNS, open the socket, and resolve once the connection is established.
 *
     * Prefer {@link connect}, which mints the id for you. This is exposed as a
     * static method for cases where you need to supply a specific {@link TransportId}
     * (e.g. for correlation across logs).
     *
     * @param id - Opaque correlation id assigned to the transport.
     * @param options - Connection target and timeout/backpressure configuration.
     * @returns A promise that resolves with a connected {@link TcpTransport}.
     * @throws {DnsResolutionError} If the host cannot be resolved.
     * @throws {ConnectTimeoutError} If the TCP handshake does not complete in time.
     * @throws {TransportError} On socket errors during connection.
     *
     * @since 0.1.0
     */
    public static create(id: TransportId, options: TransportOptions): Promise<TcpTransport> {
        if (!options.events) {
            throw new TransportError(
                "TcpTransport.create requires an injected EventProvider (options.events)",
            );
        }
        const transport = new TcpTransport(id, options.events, options.clock ?? systemClock);
        return transport._establish(options).then(() => transport);
    }

    /**
     * Private constructor — instances are created via {@link TcpTransport.create}.
     *
     * @param id - Opaque correlation id assigned to the transport.
     * @param events - Injected EventProvider backend (decouples from any
     *   specific runtime event system).
     * @param clock - Injected canonical `Clock` (time + timers). Defaults to
     *   {@link systemClock} — resolved by {@link TcpTransport.create}.
     */
    private constructor(id: TransportId, events: EventProvider, clock: Clock) {
        this.id = id;
        this.clock = clock;
        // Scope event delivery to THIS instance: the injected provider is
        // frequently shared process-wide (e.g. browsersmith's nodeEventProvider
        // singleton), so unscoped registrations would cross-deliver
        // data/close/error events between transports. The channel namespace
        // gets a process-unique serial because `id` alone is a correlation
        // handle, not a uniqueness guarantee.
        this.events = createScopedEventProvider(
            events,
            `${EVENT_CHANNEL_PREFIX}:${++eventChannelSerial}:${id}`,
        );
    }

    /**
     * Run the connect job (DNS + attempt strategy) and wire the winning
     * socket.
     *
     * Sets up idle/per-read timers and the backpressure queue, starts ONE
     * connect job (see `src/connect-job.ts` for the two strategies and the
     * job-level deadline), and — only on success — wires the session event
     * surface (`data`, `drain`, `end`, `error`, `close`) to the WINNING
     * socket. Losing sub-job sockets never carry session handlers, so no
     * late event can move a closed transport back to `"open"`. Rejects on
     * DNS failure, connect timeout, or total attempt failure.
     *
     * @param options - Connection configuration.
     * @throws {DnsResolutionError} If DNS resolution fails.
     * @throws {ConnectTimeoutError} If the job-level deadline elapses.
     * @throws {TransportError} On socket error before connection.
     */
    private async _establish(options: TransportOptions): Promise<void> {
        const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
        const ipv6 = options.ipv6 ?? DEFAULT_IPV6;
        const noDelay = options.noDelay ?? DEFAULT_NO_DELAY;
        const connectStrategy = options.connectStrategy ?? DEFAULT_CONNECT_STRATEGY;

        // Timers and the backpressure queue are created here (not the
        // constructor) because their configuration derives from `options`.
        this.timers = createTransportTimers({
            idleTimeoutMs: options.idleTimeoutMs,
            readTimeoutMs: options.readTimeoutMs,
            clock: this.clock,
            onIdleTimeout: (err) => {
                this.emit("error", err);
                void this.close({ kind: "timeout", afterMs: err.idleMs });
            },
            onReadTimeout: (err) => {
                this.rejectPendingRead(err);
            },
        });
        this.drain = createDrainQueue();

        // One connect job owns DNS + every attempt: resolution happens INSIDE
        // the job budget (`connectTimeoutMs` covers DNS and all attempts),
        // the strategy shapes the SYN order/timing, and the job surfaces the
        // winning socket — the only one that ever gets session handlers.
        const job = startConnectJob({
            host: options.host,
            port: options.port,
            noDelay,
            localAddress: options.localAddress,
            net: options.net,
            dns: options.dns,
            clock: this.clock,
            strategy: connectStrategy,
            preferIpv6: ipv6,
            connectTimeoutMs,
        });
        this.connectJob = job;
        let outcome: ConnectJobOutcome;
        try {
            outcome = await job.done;
        } finally {
            this.connectJob = undefined;
        }
        // Defense in depth: if close() raced the winning socket in, the
        // transport must never come back to "open" — drop the late socket.
        if (this._state.state !== "connecting") {
            outcome.socket.destroy();
            throw new TransportError("connect aborted: transport closed during connect");
        }
        this.socket = outcome.socket;
        this._wireSession(outcome.socket);
        this.transition({ state: "open" });
        this.timers.resetIdle();
    }

    /**
     * Clear this transport's per-instance event channels on the injected
     * EventProvider. MUST run only after the terminal `"close"` emission —
     * consumers (e.g. a connection pool's close watcher) observe that event to
     * retire the connection, and `emit` delivers to listeners synchronously,
     * so clearing after the emission keeps every observer notified while still
     * guaranteeing that no listener outlives the closed transport. The scoped
     * view (see the constructor) clears ONLY this transport's channels, so
     * sibling transports sharing one process-wide provider are untouched.
     */
    private clearEventChannels(): void {
        this.events.removeAllListeners();
    }

    /**
     * Wire the session event surface to the (already connected) winning
     * socket: `data`, `drain`, `end`, `error`, `close`. Pre-connect failures
     * were handled inside the connect job — every handler here assumes an
     * open socket, which is what makes a late event on a LOSING socket
     * structurally inert: losers are never wired.
     *
     * @param socket - The winning socket from the connect job.
     */
    private _wireSession(socket: Socket): void {
        socket.on("data", (chunk: Uint8Array) => {
            this.timers.resetIdle();
            this.timers.clearRead();
            const data = chunk;
            this.emit("data", data);
            const pending = this.pendingRead;
            if (pending) {
                this.pendingRead = undefined;
                pending.resolve(data);
            } else {
                this.readBuffer.push(data);
            }
        });

        socket.on("drain", () => {
            this.drain.notifyDrain();
        });

        socket.on("end", () => {
            this.emit("end");
            this.rejectPendingRead(new TransportError("remote closed before read delivered"));
        });

        socket.on("error", (err: Error) => {
            // Only re-emit if a consumer is listening. During a failed
            // connect() the transport has no owner yet, so an unhandled
            // "error" would throw — the error is still surfaced via the
            // rejected connect promise and the "closed"/error transition.
            if (this.listenerCount("error") > 0) {
                this.emit("error", err);
            }
            this.rejectPendingRead(err);
            this.drain.reject(err);
            if (this.state.state !== "closed") {
                this.transition({ state: "closed", reason: { kind: "error", error: err } });
            }
        });

        socket.on("close", (hadError: boolean) => {
            this.timers.clearAll();
            // Only auto-transition on *unexpected* closes (still open/connecting).
            // A user-initiated close() drives the transition to "closed" itself.
            // An ERROR close reads "closed" here too: the socket "error"
            // handler above already drove the terminal transition, so the
            // detach below must not be keyed on having transitioned.
            const userCloseInFlight = this.state.state === "closing";
            if (this.state.state === "open" || this.state.state === "connecting") {
                const reason: CloseReason = hadError
                    ? { kind: "error", error: new TransportError("socket closed with error") }
                    : { kind: "remote_close" };
                this.transition({ state: "closed", reason });
            }
            const closeErr = new TransportError("socket closed");
            this.rejectPendingRead(closeErr);
            this.drain.reject(closeErr);
            this.emit("close", hadError);
            // Detach once the FINAL emission has been delivered. On an error
            // or unexpected close that is THIS handler — the terminal
            // transition already happened ("error" handler or the branch
            // above) and `"close"` was just delivered. On a user-initiated
            // close (state "closing") close()'s own socket listener, which
            // was registered later than this one, still delivers the final
            // `"closed"` transition after us — clearing here would strip its
            // `"state"` observer, so that path detaches in close() instead.
            if (!userCloseInFlight) {
                this.clearEventChannels();
            }
        });
    }

    /**
     * Write bytes to the stream. Resolves when the data has been handed to the
     * kernel. If the kernel buffer is full (`socket.write` returns `false`),
     * the promise stays pending until the `"drain"` event fires — this is how
     * backpressure propagates to higher layers instead of buffering unboundedly
     * in userspace.
     *
     * @param data - Bytes to write.
     * @returns A promise that resolves once the kernel has accepted the data.
     * @throws {TransportError} If the transport is not open.
     *
     * @since 0.1.0
     */
    public write(data: Uint8Array): Promise<void> {
        this.ensureOpen();
        const socket = this.socket;
        if (!socket) {
            return Promise.reject(new TransportError("socket not available"));
        }
        return new Promise<void>((resolve, reject) => {
            let settled = false;
            const wroteOk = socket.write(data, (err) => {
                if (err && !settled) {
                    settled = true;
                    reject(err);
                    return;
                }
                // Data accepted into the kernel buffer. If the buffer was below
                // the high-water mark we're done; otherwise the caller must wait
                // for the kernel to drain before we consider the write complete.
                if (wroteOk && !settled) {
                    settled = true;
                    resolve();
                }
            });
            // Kernel buffer full: backpressure. Resolution is deferred to the
            // next "drain" event. The flush callback above intentionally does
            // nothing in this case.
            if (!wroteOk) {
                void this.drain
                    .awaitDrain()
                    .then(
                        () => {
                            if (settled) {
                                return false;
                            }
                            settled = true;
                            resolve();
                            return true;
                        },
                        (e) => {
                            if (settled) {
                                return false;
                            }
                            settled = true;
                            reject(ensureTransportError(e));
                            return true;
                        },
                    );
            }
        });
    }

    /**
     * Read the next chunk of bytes, or reject if the socket closes / times out first.
     *
     * If data was already buffered (received between reads), it is returned
     * immediately. Otherwise the returned promise resolves on the next `"data"`
     * event — or rejects with a {@link ReadTimeoutError} if a per-read timeout
     * is configured, or with a {@link TransportError} if the socket closes.
     *
     * For a streaming read API, subscribe to the `"data"` event directly instead.
     *
     * @returns A promise that resolves with the next chunk of bytes.
     * @throws {TransportError} If the transport is not open or the socket closes.
     * @throws {ReadTimeoutError} If no data arrives within the per-read timeout.
     *
     * @since 0.1.0
     */
    public read(): Promise<Uint8Array> {
        this.ensureOpen();
        const buffered = this.readBuffer.shift();
        if (buffered) {
            return Promise.resolve(buffered);
        }
        const deferred = createDeferred<Uint8Array>();
        this.pendingRead = deferred;
        this.timers.resetRead();
        return deferred.promise;
    }

    /**
     * Gracefully close the transport. Resolves once the socket has closed.
     *
     * Idempotent: calling `close` on an already-closing or closed transport
     * resolves immediately. The `reason` is recorded in the final
     * {@link TransportState} and emitted for observers.
     *
     * Calling `close` while the transport is still `"connecting"` CANCELS the
     * connect: the connect job is aborted (every in-flight attempt socket
     * destroyed, every job timer disarmed), the state goes straight to
     * `"closed"` with the given reason, and the pending `connect()` promise
     * rejects — a late socket `connect` event can never move a closed
     * transport back to `"open"`.
     *
     * @param reason - Why the transport is being closed. Defaults to `{ kind: "client_close" }`.
     * @returns A promise that resolves once the socket has fully closed.
     *
     * @since 0.1.0
     */
    public close(reason?: CloseReason): Promise<void> {
        const effectiveReason: CloseReason = reason ?? { kind: "client_close" };
        if (this.state.state === "closed" || this.state.state === "closing") {
            return Promise.resolve();
        }
        if (this.state.state === "connecting") {
            // Cancellation, not a graceful half-close: nothing has connected,
            // so there is nothing to end() — destroy the attempts and stop
            // the job. The rejected `connect()` promise surfaces the abort.
            this.transition({ state: "closed", reason: effectiveReason });
            const job = this.connectJob;
            this.connectJob = undefined;
            if (job) {
                job.cancel(new TransportError("connect aborted: transport closed during connect"));
            }
            // Terminal without a session: deliver the contract's terminal
            // event (nothing was ever wired, so this is the one and only
            // `"close"`), THEN detach — no listener may outlive the closed
            // transport, and no emission follows to race the detach.
            this.emit("close", false);
            this.clearEventChannels();
            return Promise.resolve();
        }
        this.transition({ state: "closing" });
        const socket = this.socket;
        if (!socket || socket.destroyed) {
            this.transition({ state: "closed", reason: effectiveReason });
            // A destroyed socket still delivers its own `"close"` event; the
            // session handler emits the final `"close"` to the watchers and
            // THEN detaches (the state reads "closed" by then, so the
            // user-close exception does not apply). Detaching here would
            // strip the `"close"` watchers one emission early. Only the
            // no-socket corner — no session was ever wired, so no emission
            // can follow — detaches right here.
            if (!socket) {
                this.clearEventChannels();
            }
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            socket.once("close", () => {
                this.transition({ state: "closed", reason: effectiveReason });
                // The final `"closed"` state was just delivered (the session's
                // own `"close"` fired earlier, inside the handler registered by
                // `_wireSession`): detach this transport's channels from the
                // (possibly shared) provider so a closed transport never leaves
                // listeners behind on it.
                this.clearEventChannels();
                resolve();
            });
            socket.end();
        });
    }

    /**
     * Throw a typed error unless the transport is in the `"open"` state.
     *
     * Guards every public operation (`write`, `read`) against use of a transport
     * that is still connecting, is closing, or has already closed.
     *
     * @throws {TransportError} Unless the state is `"open"`.
     */
    private ensureOpen(): void {
        const s = this.state;
        switch (s.state) {
            case "open":
                return;
            case "connecting":
                throw new TransportError("transport not yet connected");
            case "closing":
                throw new TransportError("transport is closing");
            case "closed":
                throw new TransportError("transport is closed");
            default:
                assertNever(s);
        }
    }

    /**
     * Transition to the next lifecycle state and emit it for observers.
     *
     * Updates the backing {@link TransportState} and emits a `"state"` event
     * so higher layers can react to lifecycle changes (open → closing → closed).
     *
     * @param next - The new {@link TransportState} to transition into.
     */
    private transition(next: TransportState): void {
        this._state = next;
        this.emit("state", next);
    }

    /**
     * Reject a pending read if one exists (idempotent — clears the slot either way).
     *
     * Drives the pending {@link Transport.read} promise to rejection on socket
     * error, close, or timeout. Safe to call when no read is pending.
     *
     * @param err - The error to reject the pending read with.
     */
    private rejectPendingRead(err: Error): void {
        const pending = this.pendingRead;
        if (pending) {
            this.pendingRead = undefined;
            pending.reject(err);
        }
    }
}

// resolveHost lives in its own module; re-exported here so the barrel keeps
// surfacing it from a single, stable module path.
export { resolveHost };
