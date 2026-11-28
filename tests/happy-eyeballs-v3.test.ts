import { describe, expect, it } from "vitest";
import { connect, ConnectTimeoutError, DnsResolutionError } from "../src/index.js";
import type { DnsResolver, IPAddress, Net, Socket, TimerHandle } from "@browsercore/contracts";
import { createMockEventProvider } from "./test-helpers.js";

/**
 * HappyEyeballsV3 (opt-in `connectStrategy: "happy-eyeballs-v3"`) — the
 * Chrome experiment (`net/base/features.cc:86-89`, disabled by default in
 * Chrome), on a ManualClock + fake net/dns.
 *
 * Asserted here: ORDER and TIMING of lookups and dials, never wall time —
 * the preferred family's lookup first, the other family's lookup no later
 * than the 50 ms resolution delay (no endpoint known), the 250 ms slow
 * mark, or the preferred family's exhaustion; the first TCP attempt as
 * soon as an endpoint is known, the 250 ms slow-attempt fan-out to a
 * different endpoint, an immediate next attempt on failure, the alternate
 * lookup deferred while a preferred endpoint is still queued, the
 * preferred family's endpoints picked first while both queues hold
 * endpoints, first success wins (losers destroyed), the job deadline
 * covering DNS, and the last TCP error surfaced on total failure.
 */

/** A scheduled virtual timer. The object itself is the opaque TimerHandle. */
interface VirtualTimer {
    readonly dueMs: number;
    readonly sequence: number;
    fire(): void;
}

/** Manual-advance Clock: `advance()` fires due timers at exact virtual instants. */
class ManualClock {
    private monoMs = 0;
    private nextSequence = 0;
    private readonly pendingTimers = new Set<VirtualTimer>();
    /** Milliseconds of every `setTimeout` call, in order — for budget assertions. */
    public readonly arms: number[] = [];

    public monotonic(): number {
        return this.monoMs;
    }

    public now(): number {
        return this.monoMs;
    }

    public sleep(ms: number): Promise<void> {
        return new Promise<void>((resolve) => {
            this.setTimeout(ms, resolve);
        });
    }

    public setTimeout(ms: number, fn: () => void): TimerHandle {
        const timer: VirtualTimer = {
            dueMs: this.monoMs + ms,
            sequence: this.nextSequence++,
            fire: fn,
        };
        this.pendingTimers.add(timer);
        this.arms.push(ms);
        return timer;
    }

    public clearTimeout(handle: TimerHandle): void {
        this.pendingTimers.delete(handle as VirtualTimer);
    }

    /** Advance virtual time, firing due timers in due-then-FIFO order. */
    public advance(deltaMs: number): void {
        const targetMs = this.monoMs + deltaMs;
        for (;;) {
            let next: VirtualTimer | undefined;
            for (const timer of this.pendingTimers) {
                if (timer.dueMs > targetMs) {
                    continue;
                }
                if (
                    next === undefined ||
                    timer.dueMs < next.dueMs ||
                    (timer.dueMs === next.dueMs && timer.sequence < next.sequence)
                ) {
                    next = timer;
                }
            }
            if (next === undefined) {
                break;
            }
            this.pendingTimers.delete(next);
            this.monoMs = Math.max(this.monoMs, next.dueMs);
            next.fire();
        }
        this.monoMs = targetMs;
    }

    public get pendingCount(): number {
        return this.pendingTimers.size;
    }
}

/** Drain the microtask queue (DNS promises, queueMicrotask socket events). */
async function drain(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Fake socket whose events are driven entirely by the test. */
class FakeSocket {
    public readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    public readonly socket: Socket;
    private destroyedFlag = false;

    constructor() {
        const self = this;
        this.socket = {
            write: () => true,
            end: () => {
                queueMicrotask(() => self.emit("close", false));
            },
            destroy: () => {
                self.destroyedFlag = true;
                queueMicrotask(() => self.emit("close", true));
            },
            get destroyed() {
                return self.destroyedFlag;
            },
            once: (event, listener) => {
                self.addListener(event, listener as (...args: unknown[]) => void, true);
            },
            on: (event, listener) => {
                self.addListener(event, listener as (...args: unknown[]) => void, false);
            },
        };
    }

    private addListener(event: string, listener: (...args: unknown[]) => void, once: boolean): void {
        const wrapped = (...args: unknown[]) => {
            if (once) {
                const arr = this.listeners.get(event);
                if (arr) {
                    const i = arr.indexOf(wrapped);
                    if (i >= 0) arr.splice(i, 1);
                }
            }
            listener(...args);
        };
        if (!this.listeners.has(event)) {
            this.listeners.set(event, []);
        }
        this.listeners.get(event)!.push(wrapped);
    }

    public emit(event: string, ...args: unknown[]): void {
        for (const listener of [...(this.listeners.get(event) ?? [])]) {
            listener(...args);
        }
    }
}

interface AttemptRecord {
    readonly host: string;
    readonly family: 4 | 6;
    /** Virtual ms at which net.connect was called. */
    readonly atMs: number;
}

/** Net adapter recording every attempt's dial time; outcomes are test-driven. */
function fakeNet(clock: ManualClock): { net: Net; sockets: FakeSocket[]; attempts: AttemptRecord[] } {
    const sockets: FakeSocket[] = [];
    const attempts: AttemptRecord[] = [];
    const net: Net = {
        connect: (options) => {
            const fake = new FakeSocket();
            sockets.push(fake);
            attempts.push({
                host: options.host,
                family: (options.family ?? 4) as 4 | 6,
                atMs: clock.monotonic(),
            });
            return fake.socket;
        },
    };
    return { net, sockets, attempts };
}

interface LookupCall {
    readonly family: 4 | 6;
    readonly atMs: number;
}

/**
 * DnsResolver with per-family scripts: each family's answer is either fixed
 * (delivered on the next microtask) or gated behind a settle function the
 * test fires at a chosen virtual instant. Lookup calls are stamped with the
 * ManualClock's virtual time.
 */
function scriptedDns(
    clock: ManualClock,
    scripts: { fixed?: Partial<Record<4 | 6, IPAddress[] | Error>> },
): {
    dns: DnsResolver;
    calls: LookupCall[];
    settle(family: 4 | 6, addresses: IPAddress[]): void;
    fail(family: 4 | 6, err: Error): void;
} {
    const calls: LookupCall[] = [];
    const pending = new Map<4 | 6, (addresses: IPAddress[]) => void>();
    const failing = new Map<4 | 6, (err: Error) => void>();
    const dns: DnsResolver = {
        lookup: (_hostname, family) => {
            calls.push({ family, atMs: clock.monotonic() });
            const fixed = scripts.fixed?.[family];
            if (fixed instanceof Error) {
                return Promise.reject(fixed);
            }
            if (fixed) {
                return Promise.resolve(fixed);
            }
            return new Promise((resolve, reject) => {
                pending.set(family, resolve);
                failing.set(family, reject);
            });
        },
    };
    return {
        dns,
        calls,
        settle: (family, addresses) => {
            const resolve = pending.get(family);
            if (resolve) {
                pending.delete(family);
                resolve(addresses);
            }
        },
        fail: (family, err) => {
            const reject = failing.get(family);
            if (reject) {
                failing.delete(family);
                reject(err);
            }
        },
    };
}

const V6A: IPAddress = { address: "2001:db8::1", family: 6 };
const V6B: IPAddress = { address: "2001:db8::2", family: 6 };
const V6C: IPAddress = { address: "2001:db8::3", family: 6 };
const V4A: IPAddress = { address: "192.0.2.10", family: 4 };
const V4B: IPAddress = { address: "192.0.2.11", family: 4 };
const V4C: IPAddress = { address: "192.0.2.12", family: 4 };

function v3Connect(net: Net, dns: DnsResolver, clock: ManualClock, connectTimeoutMs = 5_000) {
    return connect({
        host: "example.com",
        port: 443,
        connectTimeoutMs,
        connectStrategy: "happy-eyeballs-v3",
        net,
        dns,
        events: createMockEventProvider(),
        clock,
    });
}

describe("happy-eyeballs-v3 strategy (opt-in)", () => {
    it("fast preferred DNS: ONE lookup, first attempt immediately, no alternate", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        const { dns, calls } = scriptedDns(clock, { fixed: { 6: [V6A] } });
        const connectPromise = v3Connect(net, dns, clock);

        await drain();
        // The endpoint is known at t≈0: the 50 ms resolution delay expires
        // WITHOUT starting the alternate family's lookup.
        expect(calls).toEqual([{ family: 6, atMs: 0 }]);
        expect(attempts).toEqual([{ host: "2001:db8::1", family: 6, atMs: 0 }]);
        // Job deadline + resolution-delay + slow-attempt timers, in order.
        expect(clock.arms).toEqual([5_000, 50, 250]);

        sockets[0]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        expect(clock.pendingCount).toBe(0);
        await transport.close();
    });

    it("slow preferred DNS: alternate lookup starts at the 50 ms resolution delay", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        const { dns, calls, settle } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);

        await drain();
        expect(calls).toEqual([{ family: 6, atMs: 0 }]); // preferred only, so far

        clock.advance(50); // resolution delay fires: no endpoint known yet
        await drain();
        expect(calls).toEqual([
            { family: 6, atMs: 0 },
            { family: 4, atMs: 50 },
        ]);

        clock.advance(10); // t=60: IPv4 endpoint arrives first
        settle(4, [V4A]);
        await drain();
        expect(attempts).toEqual([{ host: "192.0.2.10", family: 4, atMs: 60 }]);

        sockets[0]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        await transport.close();
    });

    it("attempt unconnected at 250 ms is slow: parallel attempt to a DIFFERENT endpoint", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        const { dns, calls, settle } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);

        await drain();
        clock.advance(10); // t=10: preferred endpoint arrives (two addresses)
        settle(6, [V6A, V6B]);
        await drain();
        expect(attempts).toEqual([{ host: "2001:db8::1", family: 6, atMs: 10 }]);
        expect(calls).toEqual([{ family: 6, atMs: 0 }]); // endpoint known → no alternate

        clock.advance(249);
        await drain();
        expect(attempts).toHaveLength(1); // held at N-1

        clock.advance(1); // t=260: the attempt turns SLOW → parallel attempt
        await drain();
        // The slow mark is also the latest moment for the alternate family's
        // lookup to start (its endpoint is not known yet — the queued
        // same-family one dials now).
        expect(calls).toEqual([
            { family: 6, atMs: 0 },
            { family: 4, atMs: 260 },
        ]);
        expect(attempts).toEqual([
            { host: "2001:db8::1", family: 6, atMs: 10 },
            { host: "2001:db8::2", family: 6, atMs: 260 }, // a DIFFERENT endpoint
        ]);

        sockets[1]!.emit("connect"); // the parallel attempt wins
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        expect(sockets[0]!.socket.destroyed).toBe(true); // slow loser destroyed
        await transport.close();
    });

    it("both families' endpoints queued: the PREFERRED family's is picked first (default and ipv6:false)", async () => {
        // The pick drains the preferred family's queue BEFORE any alternate
        // endpoint dials — pinned at a pick where BOTH queues hold endpoints
        // (the 250 ms slow mark fans out while the preferred family still
        // has a queued endpoint beside the alternate family's), for both
        // preference settings.
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        const { dns, calls, settle } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);

        await drain();
        // The PREFERRED family (IPv6 by default) is looked up first.
        expect(calls).toEqual([{ family: 6, atMs: 0 }]);

        clock.advance(50); // preferred still pending → the alternate lookup starts
        await drain();
        expect(calls).toEqual([
            { family: 6, atMs: 0 },
            { family: 4, atMs: 50 },
        ]);

        clock.advance(10); // t=60: the preferred family delivers TWO endpoints
        settle(6, [V6A, V6B]);
        await drain();
        expect(attempts).toEqual([{ host: "2001:db8::1", family: 6, atMs: 60 }]);

        clock.advance(40); // t=100: the alternate endpoint lands while V6B is queued
        settle(4, [V4A]);
        await drain();
        expect(attempts).toHaveLength(1); // the running attempt is not slow: no pick

        clock.advance(210); // t=310: the attempt turns SLOW → the next pick
        await drain();
        // Both queues hold endpoints (V6B and V4A): the PREFERRED family's
        // V6B dials; the alternate family's V4A stays queued.
        expect(calls).toHaveLength(2);
        expect(attempts).toEqual([
            { host: "2001:db8::1", family: 6, atMs: 60 },
            { host: "2001:db8::2", family: 6, atMs: 310 },
        ]);

        sockets[1]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        expect(sockets[0]!.socket.destroyed).toBe(true); // the slow loser destroyed
        expect(clock.pendingCount).toBe(0);
        await transport.close();

        // The ipv6:false mirror: IPv4 is the preferred family, looked up
        // first, and the same both-queues pick dials the QUEUED IPv4
        // endpoint — not the queued IPv6 one.
        const clockB = new ManualClock();
        const { net: netB, sockets: socketsB, attempts: attemptsB } = fakeNet(clockB);
        const { dns: dnsB, calls: callsB, settle: settleB } = scriptedDns(clockB, {});
        const connectPromiseB = connect({
            host: "example.com",
            port: 443,
            connectStrategy: "happy-eyeballs-v3",
            ipv6: false,
            net: netB,
            dns: dnsB,
            events: createMockEventProvider(),
            clock: clockB,
        });

        await drain();
        expect(callsB).toEqual([{ family: 4, atMs: 0 }]); // IPv4 looked up first

        clockB.advance(50);
        await drain();
        expect(callsB).toEqual([
            { family: 4, atMs: 0 },
            { family: 6, atMs: 50 },
        ]);

        clockB.advance(10); // t=60: IPv4 delivers TWO endpoints
        settleB(4, [V4B, V4C]);
        await drain();
        expect(attemptsB).toEqual([{ host: "192.0.2.11", family: 4, atMs: 60 }]);

        clockB.advance(40); // t=100: the IPv6 endpoint lands while V4C is queued
        settleB(6, [V6C]);
        await drain();
        expect(attemptsB).toHaveLength(1);

        clockB.advance(210); // t=310: SLOW → both queues hold endpoints
        await drain();
        expect(attemptsB).toEqual([
            { host: "192.0.2.11", family: 4, atMs: 60 },
            { host: "192.0.2.12", family: 4, atMs: 310 }, // the PREFERRED family's
        ]);

        socketsB[1]!.emit("connect");
        const transportB = await connectPromiseB;
        expect(transportB.state.state).toBe("open");
        expect(socketsB[0]!.socket.destroyed).toBe(true);
        expect(clockB.pendingCount).toBe(0);
        await transportB.close();
    });

    it("black-holed preferred endpoint: the 250 ms slow mark starts the alternate lookup, whose endpoint dials in parallel and wins", async () => {
        // The primary black-hole case HEv3 exists for: ONE fast preferred
        // endpoint, its SYN never answered. Chrome has both families'
        // queries in flight from the start; here the 250 ms slow mark is
        // the latest moment the alternate lookup may start — its endpoint
        // then dials IN PARALLEL while the slow attempt keeps running, and
        // first success wins.
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        const { dns, calls, settle } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);

        await drain();
        settle(6, [V6A]); // t=0: preferred endpoint known → the only SYN
        await drain();
        expect(calls).toEqual([{ family: 6, atMs: 0 }]); // no alternate yet
        expect(attempts).toEqual([{ host: "2001:db8::1", family: 6, atMs: 0 }]);

        clock.advance(250); // t=250: the attempt turns SLOW
        await drain();
        // The alternate family's lookup started AT the slow mark.
        expect(calls).toEqual([
            { family: 6, atMs: 0 },
            { family: 4, atMs: 250 },
        ]);
        expect(attempts).toHaveLength(1); // nothing to dial yet

        settle(4, [V4A]); // t=250: alternate endpoint resolves → parallel SYN
        await drain();
        expect(attempts).toEqual([
            { host: "2001:db8::1", family: 6, atMs: 0 },
            { host: "192.0.2.10", family: 4, atMs: 250 },
        ]);
        expect(sockets[0]!.socket.destroyed).toBe(false); // slow attempt keeps running

        sockets[1]!.emit("connect"); // first success wins
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        expect(sockets[0]!.socket.destroyed).toBe(true); // the slow loser destroyed
        await transport.close();
    });

    it("failed attempt: the next attempt starts IMMEDIATELY", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        const { dns, settle } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);

        await drain();
        settle(6, [V6A, V6B]);
        await drain();
        expect(attempts).toEqual([{ host: "2001:db8::1", family: 6, atMs: 0 }]);

        sockets[0]!.emit("error", new Error("ECONNREFUSED-v6a"));
        await drain();
        // Same virtual instant: no wait, no timer between the failure and
        // the next attempt.
        expect(attempts).toEqual([
            { host: "2001:db8::1", family: 6, atMs: 0 },
            { host: "2001:db8::2", family: 6, atMs: 0 },
        ]);

        sockets[1]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        await transport.close();
    });

    it("a preferred refusal with an endpoint STILL QUEUED does NOT start the alternate lookup", async () => {
        // The exhaustion trigger's negative half: a refusal that still has a
        // preferred endpoint queued retries WITHIN the preferred family and
        // must not race the other family yet — the alternate lookup starts
        // only when the failed attempt had NO preferred endpoint left.
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        const { dns, calls, settle } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);

        await drain();
        settle(6, [V6A, V6B]); // t=0: TWO preferred endpoints
        await drain();
        expect(attempts).toEqual([{ host: "2001:db8::1", family: 6, atMs: 0 }]);
        expect(calls).toEqual([{ family: 6, atMs: 0 }]);

        sockets[0]!.emit("error", new Error("ECONNREFUSED-v6a"));
        await drain();
        // V6B is still queued: the retry stays in the preferred family and
        // the alternate lookup is NOT started (exhaustion not reached).
        expect(attempts).toEqual([
            { host: "2001:db8::1", family: 6, atMs: 0 },
            { host: "2001:db8::2", family: 6, atMs: 0 },
        ]);
        expect(calls).toEqual([{ family: 6, atMs: 0 }]);

        sockets[1]!.emit("error", new Error("ECONNREFUSED-v6b"));
        await drain();
        // The LAST preferred endpoint refused (queue empty): the alternate
        // lookup starts IMMEDIATELY — starting it IS the next attempt.
        expect(calls).toEqual([
            { family: 6, atMs: 0 },
            { family: 4, atMs: 0 },
        ]);

        settle(4, [V4A]);
        await drain();
        expect(attempts.map((attempt) => attempt.host)).toEqual([
            "2001:db8::1",
            "2001:db8::2",
            "192.0.2.10",
        ]);

        sockets[2]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        expect(clock.pendingCount).toBe(0);
        await transport.close();
    });

    it("a SLOW attempt with NO different endpoint dials nothing new but starts the alternate lookup", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        // One address only: the slow marking must NOT repeat-dial the same
        // endpoint — but the 250 ms mark is the latest moment for the
        // alternate family's lookup to start racing (no dial yet: no
        // alternate endpoint is known).
        const { dns, calls, settle } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);

        await drain();
        settle(6, [V6A]);
        await drain();
        expect(attempts).toEqual([{ host: "2001:db8::1", family: 6, atMs: 0 }]);
        expect(calls).toEqual([{ family: 6, atMs: 0 }]);

        clock.advance(250); // slow — no different endpoint queued
        await drain();
        expect(calls).toEqual([
            { family: 6, atMs: 0 },
            { family: 4, atMs: 250 },
        ]);
        expect(attempts).toHaveLength(1);

        sockets[0]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        await transport.close();
    });

    it("failed LAST attempt with no queued endpoint starts the other family's lookup on demand", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        // The preferred lookup delivered instantly (endpoint known → the
        // 50 ms delay never starts the alternate). The only endpoint then
        // refuses: starting the alternate lookup IS the next attempt.
        const { dns, calls, settle } = scriptedDns(clock, { fixed: { 6: [V6A] } });
        const connectPromise = v3Connect(net, dns, clock);

        await drain();
        expect(attempts).toEqual([{ host: "2001:db8::1", family: 6, atMs: 0 }]);
        expect(calls).toEqual([{ family: 6, atMs: 0 }]);

        sockets[0]!.emit("error", new Error("ECONNREFUSED-v6"));
        await drain();
        // The on-demand alternate lookup started immediately (before t=50).
        expect(calls).toEqual([
            { family: 6, atMs: 0 },
            { family: 4, atMs: 0 },
        ]);

        clock.advance(50); // the resolution delay fires: the on-demand start already won
        await drain();
        expect(calls).toHaveLength(2); // no double lookup

        settle(4, [V4A]);
        await drain();
        expect(attempts.map((a) => a.host)).toEqual(["2001:db8::1", "192.0.2.10"]);

        sockets[1]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        await transport.close();
    });

    it("total failure surfaces the LAST TCP error", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        const { dns, settle } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);
        const attempt = { error: undefined as Error | undefined, done: false };
        connectPromise.then(
            () => {
                attempt.done = true;
            },
            (err: unknown) => {
                attempt.done = true;
                attempt.error = err instanceof Error ? err : new Error(String(err));
            },
        );

        await drain();
        clock.advance(50); // alternate lookup starts (preferred still pending)
        await drain();
        settle(4, [V4A]); // t=50+: IPv4 endpoint → first attempt
        await drain();
        sockets[0]!.emit("error", new Error("v4 refused"));
        await drain();
        expect(attempts).toEqual([{ host: "192.0.2.10", family: 4, atMs: 50 }]);

        clock.advance(50); // t≈100: preferred endpoint arrives → next attempt
        settle(6, [V6A]);
        await drain();
        sockets[1]!.emit("error", new Error("v6 refused last"));
        await drain();

        // Both lookups settled, queue empty, no attempt running: the LAST
        // TCP error (chronologically the v6 refusal) is surfaced.
        expect(attempt.done).toBe(true);
        expect(attempt.error?.message).toBe("v6 refused last");
        expect(clock.pendingCount).toBe(0);
    });

    it("slow attempt to the non-preferred family wins: the winner takes the socket, the rest destroyed", async () => {
        // Chromium persists a slow-winner family flip across its REQUEST
        // GROUP; one job here is one connect — the flip is unobservable, so
        // the contract is exactly: the slow non-preferred winner takes the
        // socket and every other attempt is destroyed.
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        const { dns, settle } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);

        await drain();
        clock.advance(60);
        settle(4, [V4A]); // t=60: non-preferred endpoint (preferred pending)
        await drain();
        clock.advance(250); // t=310: the v4 attempt is SLOW
        await drain();
        settle(6, [V6A]); // t=310: different endpoint → parallel attempt
        await drain();
        expect(attempts).toEqual([
            { host: "192.0.2.10", family: 4, atMs: 60 },
            { host: "2001:db8::1", family: 6, atMs: 310 },
        ]);

        sockets[0]!.emit("connect"); // the SLOW non-preferred (v4) attempt wins
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        expect(sockets[1]!.socket.destroyed).toBe(true);
        await transport.close();
    });

    it("ipv6:false flips the streaming order: IPv4 lookup first, IPv6 streams in after the delay", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        // Preferred (IPv4) DNS is slow; IPv6's endpoint arrives via the
        // delay-started lookup and is picked from the ALTERNATE queue.
        const { dns, calls, settle } = scriptedDns(clock, {});
        const connectPromise = connect({
            host: "example.com",
            port: 443,
            connectStrategy: "happy-eyeballs-v3",
            ipv6: false,
            net,
            dns,
            events: createMockEventProvider(),
            clock,
        });

        await drain();
        expect(calls).toEqual([{ family: 4, atMs: 0 }]);

        clock.advance(50);
        await drain();
        expect(calls).toEqual([
            { family: 4, atMs: 0 },
            { family: 6, atMs: 50 },
        ]);

        clock.advance(10); // t=60: IPv6 endpoint arrives first
        settle(6, [V6A]);
        await drain();
        expect(attempts).toEqual([{ host: "2001:db8::1", family: 6, atMs: 60 }]);

        sockets[0]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        await transport.close();
    });

    it("the job deadline covers DNS here too; a late lookup is ignored", async () => {
        const clock = new ManualClock();
        const { net, attempts } = fakeNet(clock);
        const { dns, settle } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);
        const attempt = { error: undefined as Error | undefined, done: false };
        connectPromise.then(
            () => {
                attempt.done = true;
            },
            (err: unknown) => {
                attempt.done = true;
                attempt.error = err instanceof Error ? err : new Error(String(err));
            },
        );

        await drain();
        clock.advance(4_999);
        await drain();
        expect(attempt.done).toBe(false);

        clock.advance(1); // job deadline inside the pending lookups
        await drain();
        expect(attempt.done).toBe(true);
        expect(attempt.error).toBeInstanceOf(ConnectTimeoutError);
        expect(attempts).toHaveLength(0);
        expect(clock.pendingCount).toBe(0);

        settle(6, [V6A]);
        settle(4, [V4A]);
        await drain();
        expect(attempts).toHaveLength(0); // late endpoints ignored
    });

    it("ignores a lookup REJECTION that lands after the deadline", async () => {
        const clock = new ManualClock();
        const { net, attempts } = fakeNet(clock);
        const { dns, fail } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);
        const attempt = { error: undefined as Error | undefined, done: false };
        connectPromise.then(
            () => {
                attempt.done = true;
            },
            (err: unknown) => {
                attempt.done = true;
                attempt.error = err instanceof Error ? err : new Error(String(err));
            },
        );

        await drain();
        clock.advance(5_000); // deadline fires while both lookups are pending
        await drain();
        expect(attempt.done).toBe(true);
        expect(attempt.error).toBeInstanceOf(ConnectTimeoutError);

        fail(6, new Error("late ENOTFOUND"));
        fail(4, new Error("late ENOTFOUND"));
        await drain();
        // The surfaced error stays the job-deadline timeout; no revival.
        expect(attempt.error).toBeInstanceOf(ConnectTimeoutError);
        expect(attempts).toHaveLength(0);
    });

    it("rejects with DnsResolutionError when both lookups resolve empty", async () => {
        const clock = new ManualClock();
        const { net, attempts } = fakeNet(clock);
        const { dns, settle } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);
        const attempt = { error: undefined as Error | undefined, done: false };
        connectPromise.then(
            () => {
                attempt.done = true;
            },
            (err: unknown) => {
                attempt.done = true;
                attempt.error = err instanceof Error ? err : new Error(String(err));
            },
        );

        await drain();
        settle(6, []);
        await drain();
        // The preferred lookup settled EMPTY: no endpoint → the 50 ms delay
        // starts the alternate lookup.
        clock.advance(50);
        await drain();
        settle(4, []);
        await drain();

        expect(attempt.done).toBe(true);
        expect(attempt.error).toBeInstanceOf(DnsResolutionError);
        expect(attempts).toHaveLength(0);
    });

    it("rejects with the PREFERRED family's DNS error when both lookups fail", async () => {
        const clock = new ManualClock();
        const { net, attempts } = fakeNet(clock);
        const { dns, fail } = scriptedDns(clock, {});
        const connectPromise = v3Connect(net, dns, clock);
        const attempt = { error: undefined as Error | undefined, done: false };
        connectPromise.then(
            () => {
                attempt.done = true;
            },
            (err: unknown) => {
                attempt.done = true;
                attempt.error = err instanceof Error ? err : new Error(String(err));
            },
        );

        await drain();
        fail(6, new Error("preferred SERVFAIL"));
        await drain();
        // The preferred lookup failed with no endpoint → the 50 ms delay
        // still starts the alternate lookup.
        clock.advance(50);
        await drain();
        fail(4, new Error("alternate ENOTFOUND"));
        await drain();

        expect(attempt.done).toBe(true);
        expect(attempt.error).toBeInstanceOf(DnsResolutionError);
        if (attempt.error instanceof DnsResolutionError) {
            expect(attempt.error.cause?.message).toBe("preferred SERVFAIL");
        }
        expect(attempts).toHaveLength(0);
    });

    it("yields exactly ONE endpoint for a passthrough resolver that ignores the family", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        // BOTH lookups answer with the same edge hostname (the Workers
        // passthrough shape): the second delivery must dedupe away.
        const { dns, settle } = scriptedDns(clock, {});
        const passthrough = (family: 4 | 6): IPAddress[] => [
            { address: "edge.example", family },
        ];
        const connectPromise = v3Connect(net, dns, clock);

        await drain();
        clock.advance(50); // preferred lookup still pending → alternate starts
        await drain();
        settle(4, passthrough(4)); // t=50: the alternate delivers first
        await drain();
        settle(6, passthrough(6)); // t=50: same address → deduped away
        await drain();
        expect(attempts).toEqual([{ host: "edge.example", family: 4, atMs: 50 }]);

        sockets[0]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        await transport.close();
    });

    it("dedupes a passthrough resolver's SECOND delivery after the first attempt FAILS (exactly one dial)", async () => {
        // The failure-path half of the passthrough contract: the duplicate
        // arrives after the first attempt REFUSED (the failure started the
        // alternate lookup on demand and it answered with the SAME address)
        // — the attempted/in-flight dedupe must drop it, so the refused
        // endpoint is dialed exactly ONCE and the LAST TCP error surfaces.
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet(clock);
        const { dns, settle } = scriptedDns(clock, {});
        const passthrough = (family: 4 | 6): IPAddress[] => [
            { address: "edge.example", family },
        ];
        const connectPromise = v3Connect(net, dns, clock);
        const attempt = { error: undefined as Error | undefined, done: false };
        connectPromise.then(
            () => {
                attempt.done = true;
            },
            (err: unknown) => {
                attempt.done = true;
                attempt.error = err instanceof Error ? err : new Error(String(err));
            },
        );

        await drain();
        settle(6, passthrough(6)); // t=0: the only delivery → the only dial
        await drain();
        expect(attempts).toEqual([{ host: "edge.example", family: 6, atMs: 0 }]);

        sockets[0]!.emit("error", new Error("edge refused"));
        await drain();
        settle(4, passthrough(4)); // duplicate delivery after the refusal
        await drain();
        expect(attempts).toHaveLength(1); // never a second dial of edge.example
        expect(attempt.done).toBe(true);
        expect(attempt.error?.message).toBe("edge refused"); // the LAST TCP error
        expect(clock.pendingCount).toBe(0);
    });
});
