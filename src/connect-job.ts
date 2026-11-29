/**
 * Connect job: DNS + TCP attempt orchestration for @browsercore/transport.
 *
 * One job = one `connect()` call: resolve the host, then race connection
 * attempts across both address families under ONE job-level deadline — the
 * caller's `connectTimeoutMs`, which therefore covers DNS too. A lookup that
 * settles after the deadline is ignored; an attempt still unconnected at the
 * deadline fails the job with a {@link ConnectTimeoutError}.
 *
 * Two strategies — `"chrome"` (default) and the opt-in `"happy-eyeballs-v3"`
 * — both modeled on Chromium 140.0.7339.100:
 *
 * - `"chrome"` (default) — the classic `TransportConnectJob`
 *   (`net/socket/transport_connect_job.cc` + `transport_connect_sub_job.cc`):
 *   resolve FULLY first, split the addresses by family (resolver order
 *   preserved), start the preferred family's sub-job immediately with its
 *   addresses tried strictly sequentially (the next SYN only after the
 *   previous attempt fails), and start the other family's sub-job after a
 *   300 ms fallback timer (`kIPv6FallbackTime`,
 *   `net/socket/transport_connect_job.h:110-117`) — or immediately when the
 *   preferred sub-job fails completely before the timer fires. First success
 *   wins and the losing sockets are destroyed; on total failure the error of
 *   the LAST-finishing failed sub-job is surfaced.
 *
 * - `"happy-eyeballs-v3"` — the HappyEyeballsV3 experiment
 *   (`net/base/features.cc:86-89`, disabled by default in Chrome;
 *   `net/dns/dns_task_results_manager.cc`,
 *   `net/http/http_stream_pool_attempt_manager.cc`): streaming per-family
 *   lookups — the preferred family first; the other family's lookup starts
 *   no later than the earliest of a 50 ms resolution delay without a known
 *   endpoint, the 250 ms slow mark of a running attempt, or the exhaustion
 *   of the preferred family's endpoints (Chrome races both families'
 *   queries from the start; the sequential lookups here honor the same
 *   bound); the first TCP attempt starts as soon as an endpoint is known;
 *   an attempt still unconnected after 250 ms is slow and a parallel
 *   attempt to a DIFFERENT endpoint starts; a failed attempt is followed
 *   immediately by another attempt; first success wins; on total failure
 *   the LAST TCP error is surfaced.
 *
 * There are deliberately NO per-attempt timeouts: the single job-deadline
 * timer is what kills a hanging DNS lookup or a hanging attempt (Chrome's
 * one-connect-job-timeout shape). Deliberate divergence from Chrome: Chrome
 * bounds the whole job at 4 minutes; here the caller's `connectTimeoutMs`
 * (default 10 s) is that one deadline — see {@link ConnectJobConfig}.
 *
 * An IP-LITERAL host (IPv4 dotted-quad; IPv6 bare or in the bracketed WHATWG
 * URL form) is DIALLED DIRECTLY in both strategies — Chrome never resolves an
 * address (`net/socket/transport_connect_job.cc` resolves names only), and a
 * bracketed literal handed to a resolver fails with `getaddrinfo ENOTFOUND`.
 * The resolver is not called at all; the bracket wrapper is stripped before
 * the socket dial.
 *
 * The job is the ONLY place that opens sockets pre-connect. Session event
 * wiring happens in `TcpTransport` once, for the winning socket, so a
 * losing sub-job's socket has no handlers that could move a closed
 * transport back to `"open"`.
 */

import type { Clock, DnsResolver, IPAddress, Net, Socket, TimerHandle } from "@browsercore/contracts";
import { ConnectTimeoutError, DnsResolutionError, TransportError, ensureTransportError } from "./errors.js";
import { parseIpLiteralAddress } from "./ip-literal.js";
import { resolveHostCandidates } from "./resolve.js";
import type { ConnectStrategy, ResolvedAddress } from "./types.js";

/**
 * Chrome 140's `TransportConnectJob::kIPv6FallbackTime`
 * (`net/socket/transport_connect_job.h:110-117`): the IPv4 sub-job starts
 * this many milliseconds after the IPv6 sub-job, when IPv4 addresses also
 * exist. `transport_connect_sub_job.cc` runs both sub-jobs concurrently
 * once it has fired; the first connected socket wins.
 */
export const IPV6_FALLBACK_TIME_MS = 300;

/**
 * HappyEyeballsV3 resolution delay (Chromium 140,
 * `net/dns/dns_task_results_manager.cc:78-82`, `kResolutionDelay`, citing
 * the IETF HEv3 draft's configurable values): the non-preferred family's
 * DNS lookup starts this many milliseconds after the preferred family's
 * lookup, unless the preferred lookup has already produced an endpoint.
 * Chrome itself puts BOTH families' queries in flight from the start — the
 * 50 ms delay only gates how long it WAITS for the alternate answer before
 * acting on the preferred one (`resolution_delay_timer_` armed at
 * `dns_task_results_manager.cc:237` → `OnAaaaResolutionTimedout` at
 * :280-284), so here it doubles as the latest start of the alternate lookup.
 */
export const HEV3_RESOLUTION_DELAY_MS = 50;

/**
 * HappyEyeballsV3 attempt delay (Chromium 140,
 * `net/http/http_stream_pool.h:101-102`, `kDefaultConnectionAttemptDelay`,
 * exposed as the `kHappyEyeballsV3` feature param `connection_attempt_delay`
 * in `http_stream_pool.cc:72-77` and consumed as each TCP attempt's slow
 * timer in `http_stream_pool_tcp_based_attempt.cc:156-160`): an attempt
 * still unconnected after this many milliseconds is marked slow, and
 * another attempt to a DIFFERENT endpoint starts in parallel — the
 * `OnTcpBasedAttemptSlow` → `MaybeAttemptTcpBased(exclude_ip_endpoint)`
 * mechanism at `net/http/http_stream_pool_attempt_manager.cc:787-807`.
 */
export const HEV3_ATTEMPT_DELAY_MS = 250;

/**
 * Strategy-side view of one running HappyEyeballsV3 attempt (no socket
 * handle — the job tracks sockets separately, so a Net adapter that throws
 * synchronously needs no placeholder record).
 */
interface Attempt {
    readonly address: ResolvedAddress;
    /** Unconnected for longer than the attempt delay (250 ms). */
    slow: boolean;
    /** The slow marking already spawned its parallel attempt. */
    parallelStarted: boolean;
}

/** Configuration for one connect job — everything it may touch. */
export interface ConnectJobConfig {
    /** DNS name (or IP literal) under resolution. */
    readonly host: string;
    /** Target port. */
    readonly port: number;
    /** NODELAY for every attempt socket. */
    readonly noDelay: boolean;
    /** Local interface address to bind, when configured. */
    readonly localAddress: string | undefined;
    /** Injected TCP adapter. */
    readonly net: Net;
    /** Injected DNS resolver. */
    readonly dns: DnsResolver;
    /** Injected canonical Clock — the job's ONLY timer source. */
    readonly clock: Clock;
    /** Attempt strategy across the two address families. */
    readonly strategy: ConnectStrategy;
    /** Preferred family: IPv6 when `true` (Chrome's preference). */
    readonly preferIpv6: boolean;
    /**
     * Job-level budget in ms, covering DNS resolution and every TCP attempt.
     * Deliberate divergence from Chrome's 4-minute job timeout (see module
     * docs): the caller tunes one bounded budget for the whole connect.
     */
    readonly connectTimeoutMs: number;
}

/** What a successful job hands back: the winning socket and the address it dialed. */
export interface ConnectJobOutcome {
    readonly socket: Socket;
    readonly address: ResolvedAddress;
}

/** A started connect job. */
export interface ConnectJob {
    /** Resolves with the winning socket; rejects with the job's surfaced error. */
    readonly done: Promise<ConnectJobOutcome>;
    /**
     * Abort the job: every in-flight socket is destroyed, every job timer is
     * disarmed, and `done` rejects with the given reason. Late socket events
     * (a `connect` arriving after cancellation) are ignored. Idempotent —
     * a job that already settled is untouched.
     */
    cancel(reason: Error): void;
}

/** Forcefully tear down a socket; a dead adapter must not kill the job. */
function destroySocket(socket: Socket): void {
    try {
        socket.destroy();
    } catch {
        // Destroy is best-effort by contract.
    }
}

/**
 * Start a connect job for one `connect()` call.
 *
 * The job resolves DNS inside the caller's budget, then runs the configured
 * {@link ConnectStrategy} across both families. Only timers from the
 * injected Clock drive every deadline, so tests can step virtual time and
 * assert exact attempt order and timing.
 *
 * @param config - Target, adapters, clock, strategy, and the job budget.
 * @returns A {@link ConnectJob} whose `done` promise settles once.
 */
export function startConnectJob(config: ConnectJobConfig): ConnectJob {
    const { clock, net, dns, host, port, noDelay, localAddress } = config;

    // `settled` is the ONE job-settle flag: set by a win, a total failure,
    // or cancel() — every late event, late lookup, and second settle is
    // ignored through it, so no separate cancelled flag is needed.
    let settled = false;
    let resolveDone!: (outcome: ConnectJobOutcome) => void;
    let rejectDone!: (err: Error) => void;
    const done = new Promise<ConnectJobOutcome>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
    });

    /** Every timer the job armed — cleared wholesale on settle. */
    const armedTimers = new Set<TimerHandle>();
    /** Every socket with an unfinished attempt. */
    const inFlightSockets = new Set<Socket>();

    function arm(ms: number, fn: () => void): TimerHandle {
        const handle = clock.setTimeout(ms, fn);
        armedTimers.add(handle);
        return handle;
    }

    function disarm(handle: TimerHandle | undefined): void {
        if (handle === undefined) {
            return;
        }
        armedTimers.delete(handle);
        clock.clearTimeout(handle);
    }

    function disarmAll(): void {
        for (const handle of armedTimers) {
            clock.clearTimeout(handle);
        }
        armedTimers.clear();
    }

    function destroyAllInFlight(): void {
        for (const socket of inFlightSockets) {
            destroySocket(socket);
        }
        inFlightSockets.clear();
    }

    /** First success wins: the loser sockets are destroyed with the timers. */
    function settleSuccess(socket: Socket, address: ResolvedAddress): void {
        if (settled) {
            // A late winner (its sub-job raced a success elsewhere): dropped.
            destroySocket(socket);
            return;
        }
        settled = true;
        disarmAll();
        // The winner's own socket left `inFlightSockets` in its connect
        // handler — everything still in there is a loser.
        for (const loser of inFlightSockets) {
            destroySocket(loser);
        }
        inFlightSockets.clear();
        resolveDone({ socket, address });
    }

    function settleFailure(err: Error): void {
        if (settled) {
            return;
        }
        settled = true;
        disarmAll();
        destroyAllInFlight();
        rejectDone(err);
    }

    function cancel(reason: Error): void {
        if (settled) {
            return;
        }
        settled = true;
        disarmAll();
        destroyAllInFlight();
        rejectDone(reason);
    }

    // -------------------------------------------------------------------------
    // TCP attempt primitive — opens ONE socket and races its events. There is
    // deliberately NO per-attempt timeout: the job-deadline timer (the single
    // timer armed for the whole budget) is what kills a hanging attempt, via
    // settleFailure's destroy of every in-flight socket. No session wiring
    // here either — the winner is wired by the transport AFTER the job
    // resolves, so losing sockets carry no handlers that could move a closed
    // transport back to "open".
    // -------------------------------------------------------------------------

    function startAttempt(address: ResolvedAddress): Promise<Socket> {
        return new Promise<Socket>((resolveAttempt, rejectAttempt) => {
            let socket: Socket;
            try {
                socket = net.connect({
                    host: address.address,
                    port,
                    noDelay,
                    ...(localAddress === undefined ? {} : { localAddress }),
                    family: address.family,
                });
            } catch (err) {
                // A Net adapter throwing synchronously must reject the attempt
                // like any other failure, not crash the job.
                rejectAttempt(ensureTransportError(err));
                return;
            }
            inFlightSockets.add(socket);

            let attemptSettled = false;

            function fail(err: Error): void {
                if (attemptSettled) {
                    return;
                }
                attemptSettled = true;
                inFlightSockets.delete(socket);
                // The failed attempt's socket must never fire anything again.
                destroySocket(socket);
                rejectAttempt(err);
            }

            socket.once("connect", () => {
                if (attemptSettled) {
                    // Late `connect` after cancellation/failure — the socket
                    // is already dead from the job's perspective.
                    destroySocket(socket);
                    return;
                }
                attemptSettled = true;
                inFlightSockets.delete(socket);
                resolveAttempt(socket);
            });

            socket.on("error", (err: Error) => {
                fail(err instanceof Error ? err : new Error(String(err)));
            });

            socket.on("close", () => {
                fail(new TransportError("socket closed before connect completed", { host, port }));
            });
        });
    }

    // -------------------------------------------------------------------------
    // Resolution phase — DNS runs INSIDE the job deadline. The single
    // job-deadline timer armed here is the backstop for a lookup that never
    // settles AND for every hanging TCP attempt (one timer, one deadline —
    // Chrome's job-timeout shape). A lookup settling after the deadline is
    // ignored via the `settled` guard in its callbacks.
    // -------------------------------------------------------------------------

    arm(config.connectTimeoutMs, () => {
        settleFailure(new ConnectTimeoutError(host, port, config.connectTimeoutMs));
    });

    if (config.strategy === "happy-eyeballs-v3") {
        // Opt-in Chrome experiment: streaming per-family lookups, the first
        // TCP attempt as soon as any endpoint is known.
        runHappyEyeballs();
    } else {
        // Chrome's default shape: resolve the host FULLY, then dial. A lookup
        // that settles after the deadline is ignored (the `settled` guard).
        const resolveFully = async (): Promise<void> => {
            try {
                const candidates = await resolveHostCandidates(host, config.preferIpv6, dns);
                if (!settled) {
                    runChrome(candidates);
                }
            } catch (err) {
                if (!settled) {
                    settleFailure(ensureTransportError(err));
                }
            }
        };
        void resolveFully();
    }

    // -------------------------------------------------------------------------
    // Strategy: "chrome" — per-family sub-jobs, strictly sequential within a
    // family, 300 ms family-fallback timer, last-finishing error surfaced.
    // -------------------------------------------------------------------------

    function runChrome(candidates: readonly ResolvedAddress[]): void {
        // Split by family preserving resolver order (resolve.ts already
        // ordered preferred family first; the split keeps each family's list
        // explicit for the sub-jobs).
        const ipv6Addresses = candidates.filter((candidate) => candidate.family === 6);
        const ipv4Addresses = candidates.filter((candidate) => candidate.family === 4);
        const primary = config.preferIpv6 ? ipv6Addresses : ipv4Addresses;
        const secondary = config.preferIpv6 ? ipv4Addresses : ipv6Addresses;

        let fallbackTimer: TimerHandle | undefined;
        /** Sub-jobs that ran to complete failure, in finish order. */
        let finishedSubJobs = 0;
        const subJobsExpected = (primary.length > 0 ? 1 : 0) + (secondary.length > 0 ? 1 : 0);

        // Called exactly once per runChrome: either the fallback timer fires
        // or the primary sub-job fails first (whichever happens earlier);
        // both paths run through the timer bookkeeping below.
        const startSecondary = (): void => {
            disarm(fallbackTimer);
            fallbackTimer = undefined;
            void runSubJob(secondary);
        };

        if (primary.length === 0) {
            // Single-family resolution: the other family is all there is —
            // start immediately, no fallback timer (Chrome: IPv4-only or
            // IPv6-only means no kIPv6FallbackTime).
            startSecondary();
            return;
        }

        if (secondary.length > 0) {
            // Chrome arms kIPv6FallbackTime only when BOTH families exist.
            fallbackTimer = arm(IPV6_FALLBACK_TIME_MS, () => {
                fallbackTimer = undefined;
                startSecondary();
            });
        }

        void runSubJob(primary);

        async function runSubJob(addresses: readonly ResolvedAddress[]): Promise<void> {
            // `lastError` starts as a placeholder so a (never expected) empty
            // address list still pushes a typed error — no branches needed.
            let lastError: Error = new TransportError("sub-job produced no attempt error", { host, port });
            for (const address of addresses) {
                if (settled) {
                    return;
                }
                try {
                    // Strictly sequential: the next SYN only after this
                    // attempt fails (the job-deadline timer covers hangs).
                    // oxlint-disable-next-line no-await-in-loop -- sub-job addresses are dialed in strict order BY DESIGN (Chrome's TransportConnectJob): each attempt starts only after the previous one failed
                    const socket = await startAttempt(address);
                    settleSuccess(socket, address);
                    return;
                } catch (err) {
                    lastError = ensureTransportError(err);
                }
            }
            if (settled) {
                return;
            }
            // Sub-job failed completely. If the fallback timer has not fired
            // yet, Chrome cancels it and starts the other family NOW.
            if (fallbackTimer !== undefined) {
                startSecondary();
            }
            finishedSubJobs += 1;
            if (finishedSubJobs >= subJobsExpected) {
                // Total failure: this sub-job finished LAST, so its error is
                // the job's surfaced error.
                settleFailure(lastError);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Strategy: "happy-eyeballs-v3" (opt-in) — streaming lookups with the
    // alternate family racing no later than the 50 ms resolution delay, the
    // 250 ms slow mark, or the preferred family's exhaustion; eager first
    // attempt; 250 ms slow-attempt parallel fan-out; last TCP error surfaced
    // on total failure.
    // -------------------------------------------------------------------------

    function runHappyEyeballs(): void {
        const preferredFamily: 4 | 6 = config.preferIpv6 ? 6 : 4;
        const alternateFamily: 4 | 6 = config.preferIpv6 ? 4 : 6;

        /** Known, not-yet-attempted endpoints, per family in delivery order. */
        const queued: Record<4 | 6, ResolvedAddress[]> = { 4: [], 6: [] };
        const queuedAddresses = new Set<string>();
        const attemptedAddresses = new Set<string>();
        const inFlightAddresses = new Set<string>();
        const runningAttempts = new Set<Attempt>();
        let lastTcpError: Error | undefined;
        let preferredLookupError: Error | undefined;
        let preferredLookupDone = false;
        let alternateLookupDone = false;
        let alternateLookupStarted = false;

        const queuedCount = (): number => queued[4].length + queued[6].length;
        /** An endpoint is "known" once any address arrived or an attempt runs. */
        const endpointKnown = (): boolean => queuedCount() > 0 || runningAttempts.size > 0;

        const startAlternateLookup = (): void => {
            if (alternateLookupStarted) {
                return;
            }
            alternateLookupStarted = true;
            void issueLookup(alternateFamily);
        };

        /** One per-family lookup, streamed: endpoints feed attempts on arrival. */
        async function issueLookup(family: 4 | 6): Promise<void> {
            try {
                const addresses = await dns.lookup(host, family);
                if (family === preferredFamily) {
                    preferredLookupDone = true;
                } else {
                    alternateLookupDone = true;
                }
                if (settled) {
                    return; // lookup settled after the deadline — ignored
                }
                onLookupAddresses(family, addresses);
            } catch (err) {
                if (family === preferredFamily) {
                    preferredLookupDone = true;
                    preferredLookupError = ensureTransportError(err);
                } else {
                    alternateLookupDone = true;
                }
                if (settled) {
                    return; // lookup settled after the deadline — ignored
                }
                maybeFailJob();
            }
        }

        // An IP literal is dialled directly — no lookups run at all, EVER
        // (Chrome never resolves an address, #67): the single endpoint is
        // queued as if BOTH lookups had answered with it, the alternate
        // lookup is marked STARTED so the slow-mark and failure paths can
        // never reach for the resolver, and the attempt machinery below
        // takes over (a failed attempt surfaces the TCP error, never a DNS
        // error). No resolution-delay timer is armed — there is no alternate
        // lookup to start.
        const literal = parseIpLiteralAddress(config.host);
        if (literal !== undefined) {
            preferredLookupDone = true;
            alternateLookupDone = true;
            alternateLookupStarted = true;
            onLookupAddresses(literal.family, [literal]);
            return;
        }

        // HappyEyeballsV3 resolution delay: the other family's lookup starts
        // only if the preferred lookup has not produced an endpoint by now.
        arm(HEV3_RESOLUTION_DELAY_MS, () => {
            if (!endpointKnown()) {
                startAlternateLookup();
            }
        });

        void issueLookup(preferredFamily);

        function onLookupAddresses(family: 4 | 6, addresses: readonly IPAddress[]): void {
            const bucket = queued[family];
            for (const entry of addresses) {
                // A resolver that ignores the requested family (e.g. the
                // Workers edge passthrough) answers both lookups with the
                // same address — dedupe so it yields exactly ONE endpoint.
                if (
                    queuedAddresses.has(entry.address) ||
                    attemptedAddresses.has(entry.address) ||
                    inFlightAddresses.has(entry.address)
                ) {
                    continue;
                }
                queuedAddresses.add(entry.address);
                bucket.push({ address: entry.address, family: (entry.family || family) as 4 | 6 });
            }
            maybeStartAttempts();
            maybeFailJob();
        }

        /**
         * The family pick: the preferred family's queue first. Chromium
         * persists a slow-winner preference flip across its REQUEST GROUP;
         * one job here is one connect — the flip would be written in the
         * same tick the job settles and never read again, so it has no
         * observable counterpart and is not modeled.
         */
        function pickNextEndpoint(): ResolvedAddress | undefined {
            const pickFrom =
                queued[preferredFamily].length > 0 ? queued[preferredFamily] : queued[alternateFamily];
            const next = pickFrom.shift();
            if (next !== undefined) {
                queuedAddresses.delete(next.address);
                attemptedAddresses.add(next.address);
            }
            return next;
        }

        function maybeStartAttempts(): void {
            for (;;) {
                if (runningAttempts.size === 0) {
                    // The first TCP attempt starts as soon as an endpoint is
                    // known; further attempts follow immediately on failure.
                    const next = queuedCount() > 0 ? pickNextEndpoint() : undefined;
                    if (next === undefined) {
                        return;
                    }
                    void driveAttempt(next);
                    continue;
                }
                // Attempts are running: only an attempt that just turned slow
                // without having spawned its parallel response justifies
                // another one — to a DIFFERENT endpoint (queues never contain
                // in-flight addresses, so any queued endpoint differs).
                const slowPending = [...runningAttempts].find(
                    (candidate) => candidate.slow && !candidate.parallelStarted,
                );
                if (slowPending === undefined || queuedCount() === 0) {
                    return;
                }
                const next = pickNextEndpoint();
                if (next === undefined) {
                    return;
                }
                slowPending.parallelStarted = true;
                void driveAttempt(next);
            }
        }

        /** One v3 attempt: bookkeeping + the 250 ms slow-attempt threshold. */
        async function driveAttempt(address: ResolvedAddress): Promise<void> {
            const attempt: Attempt = { address, slow: false, parallelStarted: false };
            runningAttempts.add(attempt);
            inFlightAddresses.add(address.address);

            const slowTimer = arm(HEV3_ATTEMPT_DELAY_MS, () => {
                attempt.slow = true;
                // Chrome's slow mark fans out cross-family: by t_first+250 ms
                // both families' queries are in flight there (the 50 ms delay
                // gates availability, not query start), so the alternate
                // lookup must be running by NOW — a black-holed preferred
                // family otherwise hangs until the job deadline with the
                // other family never consulted. Its endpoint, once resolved,
                // dials in parallel below while this attempt keeps running.
                startAlternateLookup();
                maybeStartAttempts();
            });

            try {
                const socket = await startAttempt(address);
                disarm(slowTimer);
                runningAttempts.delete(attempt);
                inFlightAddresses.delete(address.address);
                settleSuccess(socket, address);
            } catch (err) {
                disarm(slowTimer);
                runningAttempts.delete(attempt);
                inFlightAddresses.delete(address.address);
                lastTcpError = ensureTransportError(err);
                if (settled) {
                    return;
                }
                // Failed attempt → immediately another attempt. With no
                // endpoint queued, the preferred family's endpoints are
                // exhausted — if the other lookup never started, starting
                // it IS the next attempt.
                if (!alternateLookupStarted && queuedCount() === 0) {
                    startAlternateLookup();
                }
                maybeStartAttempts();
                maybeFailJob();
            }
        }

        /**
         * Total failure: both lookups settled, no endpoint queued, no attempt
         * running — surface the LAST TCP error, or the DNS error when no
         * endpoint ever arrived.
         */
        function maybeFailJob(): void {
            if (runningAttempts.size > 0 || queuedCount() > 0) {
                return;
            }
            if (!(preferredLookupDone && alternateLookupDone)) {
                return;
            }
            if (lastTcpError !== undefined) {
                settleFailure(lastTcpError);
                return;
            }
            settleFailure(
                new DnsResolutionError(host, {
                    cause: preferredLookupError ?? new Error("DNS lookup returned no addresses"),
                }),
            );
        }
    }

    return { done, cancel };
}
