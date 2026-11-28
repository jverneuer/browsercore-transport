import { describe, expect, it } from "vitest";
import { connect, ConnectTimeoutError } from "../src/index.js";
import { startConnectJob } from "../src/connect-job.js";
import type { DnsResolver, IPAddress, Net, Socket, TimerHandle } from "@browsercore/contracts";
import { createMockEventProvider } from "./test-helpers.js";

/**
 * Connect-strategy tests — the "chrome" default (Chrome 140's classic
 * `TransportConnectJob`), on a ManualClock + fake net/dns.
 *
 * Everything asserted here is ORDER and TIMING of dials (`clock.arms`, the
 * attempt log with its virtual timestamps), never wall time: resolution runs
 * INSIDE the job budget; a family's addresses are dialed strictly
 * sequentially; the other family joins 300 ms later (kIPv6FallbackTime) or
 * immediately when the first sub-job fails sooner; first success wins and
 * the loser sockets are destroyed; total failure surfaces the LAST-finishing
 * sub-job's error; one job-level deadline covers DNS and every attempt.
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

/** Outcome box for a promise under virtual time — inspect without awaiting. */
function track(promise: Promise<unknown>): { error: Error | undefined; done: boolean } {
    const attempt: { error: Error | undefined; done: boolean } = { error: undefined, done: false };
    promise.then(
        () => {
            attempt.done = true;
        },
        (err: unknown) => {
            attempt.done = true;
            attempt.error = err instanceof Error ? err : new Error(String(err));
        },
    );
    return attempt;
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
function fakeNet(): { net: Net; sockets: FakeSocket[]; attempts: AttemptRecord[]; nowMs(): number } {
    const sockets: FakeSocket[] = [];
    const attempts: AttemptRecord[] = [];
    let monoMs = 0;
    const net: Net = {
        connect: (options) => {
            const fake = new FakeSocket();
            sockets.push(fake);
            attempts.push({
                host: options.host,
                family: (options.family ?? 4) as 4 | 6,
                atMs: monoMs,
            });
            return fake.socket;
        },
    };
    return {
        net,
        sockets,
        attempts,
        nowMs: () => monoMs,
    };
}

/** DnsResolver answering per-family fixed addresses. */
function fixedDns(byFamily: Partial<Record<4 | 6, IPAddress[] | Error>>): DnsResolver {
    return {
        lookup: (_hostname, family) => {
            const answer = byFamily[family];
            if (answer instanceof Error) {
                return Promise.reject(answer);
            }
            if (!answer) {
                return Promise.reject(new Error(`ENOTFOUND (${family})`));
            }
            return Promise.resolve(answer);
        },
    };
}

/** DnsResolver whose lookups never settle until the test settles them. */
function deferredDns(): {
    dns: DnsResolver;
    settle(family: 4 | 6, addresses: IPAddress[]): void;
    fail(family: 4 | 6, err: Error): void;
} {
    const pending = new Map<4 | 6, (addresses: IPAddress[]) => void>();
    const failing = new Map<4 | 6, (err: Error) => void>();
    return {
        dns: {
            lookup: (_hostname, family) =>
                new Promise((resolve, reject) => {
                    pending.set(family, resolve);
                    failing.set(family, reject);
                }),
        },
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
const V4A: IPAddress = { address: "192.0.2.10", family: 4 };
const V4B: IPAddress = { address: "192.0.2.11", family: 4 };

function dualStackConnect(net: Net, dns: DnsResolver, clock: ManualClock, connectTimeoutMs = 5_000) {
    return connect({
        host: "example.com",
        port: 443,
        connectTimeoutMs,
        net,
        dns,
        events: createMockEventProvider(),
        clock,
    });
}

describe("chrome connect strategy (default)", () => {
    it("dials a family's addresses STRICTLY sequentially, then the other family", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet();
        // Two IPv6 addresses (both refuse), two IPv4 (second connects).
        let dial = 0;
        const dns = fixedDns({ 6: [V6A, V6B], 4: [V4A, V4B] });
        const connectPromise = dualStackConnect(net, dns, clock);
        void connectPromise;
        const refused = (socket: FakeSocket): void => {
            socket.emit("error", new Error(`refused #${++dial}`));
        };

        await drain();
        // Job-deadline timer + family-fallback timer; sub-jobs dial v6a first.
        expect(clock.arms).toEqual([5_000, 300]);
        expect(attempts).toEqual([{ host: "2001:db8::1", family: 6, atMs: 0 }]);

        refused(sockets[0]!);
        await drain();
        // v6b dials only AFTER v6a failed (strictly sequential, same family).
        expect(attempts.map((a) => a.host)).toEqual(["2001:db8::1", "2001:db8::2"]);

        refused(sockets[1]!);
        await drain();
        // IPv6 sub-job failed completely BEFORE the fallback timer: IPv4
        // starts immediately, the fallback timer is cancelled.
        expect(attempts.map((a) => a.host)).toEqual([
            "2001:db8::1",
            "2001:db8::2",
            "192.0.2.10",
        ]);
        expect(attempts[2]!.atMs).toBe(0); // still virtual-instant 0 — no 300ms wait
        expect(clock.pendingCount).toBe(1); // only the job-deadline timer remains

        refused(sockets[2]!);
        await drain();
        expect(attempts).toHaveLength(4);

        sockets[3]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        expect(clock.pendingCount).toBe(0);
        await transport.close();
    });

    it("cancels the 300ms fallback and starts IPv4 the moment IPv6 fails", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet();
        const dns = fixedDns({ 6: [V6A], 4: [V4A] });
        const connectPromise = dualStackConnect(net, dns, clock);

        await drain();
        sockets[0]!.emit("error", new Error("ECONNREFUSED-v6"));
        await drain();
        // IPv4 dialed NOW — not at the 300ms mark.
        expect(attempts.map((a) => a.family)).toEqual([6, 4]);
        expect(attempts[1]!.atMs).toBe(0);

        sockets[1]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        // The fallback timer was disarmed when IPv6 failed first.
        expect(clock.pendingCount).toBe(0);
        await transport.close();
    });

    it("surfaces the LAST-finishing sub-job's error on total failure", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet();
        // IPv6 (preferred) refuses fast; IPv4 hangs until the job deadline
        // kills it — the LAST-finishing sub-job is IPv4, so the timeout wins.
        const dns = fixedDns({ 6: [V6A], 4: [V4A] });
        const connectPromise = dualStackConnect(net, dns, clock);
        const attempt = track(connectPromise);

        await drain();
        sockets[0]!.emit("error", new Error("ECONNREFUSED-v6"));
        await drain();
        expect(attempts).toHaveLength(2);

        clock.advance(4_999);
        await drain();
        expect(attempt.done).toBe(false);

        clock.advance(1); // job deadline — kills the hanging IPv4 attempt
        await drain();
        expect(attempt.done).toBe(true);
        expect(attempt.error).toBeInstanceOf(ConnectTimeoutError);
        expect(attempt.error?.message).toMatch(/timed out after 5000ms/);
        expect(clock.pendingCount).toBe(0);
    });

    it("surfaces the SECOND sub-job's distinct error when both fail fast", async () => {
        const clock = new ManualClock();
        const { net, sockets } = fakeNet();
        const dns = fixedDns({ 6: [V6A], 4: [V4A] });
        const connectPromise = dualStackConnect(net, dns, clock);
        const attempt = track(connectPromise);

        await drain();
        sockets[0]!.emit("error", new Error("v6 exploded"));
        await drain();
        sockets[1]!.emit("error", new Error("v4 exploded"));
        await drain();

        expect(attempt.done).toBe(true);
        // Total failure surfaces the LAST-finishing sub-job's error: IPv4.
        expect(attempt.error?.message).toBe("v4 exploded");

        // Mirror the preference: IPv4 fails first, IPv6 last → v6 surfaced.
        const clock2 = new ManualClock();
        const net2 = fakeNet();
        const dns2 = fixedDns({ 6: [V6A], 4: [V4A] });
        const attempt2 = track(
            connect({
                host: "example.com",
                port: 443,
                connectTimeoutMs: 5_000,
                ipv6: false,
                net: net2.net,
                dns: dns2,
                events: createMockEventProvider(),
                clock: clock2,
            }),
        );
        await drain();
        net2.sockets[0]!.emit("error", new Error("v4 exploded first"));
        await drain();
        net2.sockets[1]!.emit("error", new Error("v6 exploded last"));
        await drain();
        expect(attempt2.error?.message).toBe("v6 exploded last");
    });

    it("ipv6:false dials IPv4 immediately and IPv6 only after the 300ms fallback", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet();
        const connectPromise = connect({
            host: "example.com",
            port: 443,
            connectTimeoutMs: 5_000,
            ipv6: false,
            net,
            dns: fixedDns({ 6: [V6A], 4: [V4A] }),
            events: createMockEventProvider(),
            clock,
        });

        await drain();
        expect(attempts.map((a) => a.family)).toEqual([4]); // IPv4 sub-job first
        expect(clock.arms).toEqual([5_000, 300]);

        clock.advance(300);
        await drain();
        expect(attempts.map((a) => a.family)).toEqual([4, 6]); // IPv6 joined

        sockets[1]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        await transport.close();
    });

    it("runs NO fallback timer for a single-family resolution", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet();
        const connectPromise = dualStackConnect(net, fixedDns({ 4: [V4A] }), clock);

        await drain();
        expect(clock.arms).toEqual([5_000]); // job deadline only
        expect(attempts.map((a) => a.family)).toEqual([4]);
        sockets[0]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        await transport.close();

        // Same for IPv6-only.
        const clock2 = new ManualClock();
        const net2 = fakeNet();
        const connectPromise2 = dualStackConnect(net2.net, fixedDns({ 6: [V6A] }), clock2);
        await drain();
        expect(clock2.arms).toEqual([5_000]);
        expect(net2.attempts.map((a) => a.family)).toEqual([6]);
        net2.sockets[0]!.emit("connect");
        const transport2 = await connectPromise2;
        expect(transport2.state.state).toBe("open");
        await transport2.close();
    });

    it("covers DNS with the job deadline and ignores a lookup settling after it", async () => {
        const clock = new ManualClock();
        const { net, attempts } = fakeNet();
        const { dns, settle } = deferredDns();
        const connectPromise = dualStackConnect(net, dns, clock);
        const attempt = track(connectPromise);

        await drain();
        expect(attempts).toHaveLength(0); // no dial before resolution

        clock.advance(4_999);
        await drain();
        expect(attempt.done).toBe(false);

        clock.advance(1); // the job deadline fires INSIDE the pending DNS
        await drain();
        expect(attempt.done).toBe(true);
        expect(attempt.error).toBeInstanceOf(ConnectTimeoutError);
        expect(clock.pendingCount).toBe(0);

        // The lookup settles late — it must be IGNORED: no dial, no revival.
        settle(6, [V6A]);
        settle(4, [V4A]);
        await drain();
        expect(attempts).toHaveLength(0);
        expect(attempt.done).toBe(true);
    });

    it("ignores a DNS REJECTION that lands after the deadline", async () => {
        const clock = new ManualClock();
        const { net, attempts } = fakeNet();
        const { dns, fail } = deferredDns();
        const connectPromise = dualStackConnect(net, dns, clock);
        const attempt = track(connectPromise);

        await drain();
        clock.advance(5_000); // deadline fires while DNS is still pending
        await drain();
        expect(attempt.done).toBe(true);
        expect(attempt.error).toBeInstanceOf(ConnectTimeoutError);

        // The lookups then REJECT late — the surfaced error must stay the
        // job-deadline timeout (no revival, no unhandled rejection).
        fail(6, new Error("late ENOTFOUND"));
        fail(4, new Error("late ENOTFOUND"));
        await drain();
        expect(attempt.error).toBeInstanceOf(ConnectTimeoutError);
        expect(attempts).toHaveLength(0);
    });

    it("yields exactly ONE dial for a passthrough resolver that ignores the family", async () => {
        // Cloudflare Workers shape: every lookup "resolves" to the same
        // hostname/address regardless of the requested family. The dedupe
        // must keep exactly ONE candidate so the transport dials it once.
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet();
        const passthrough: DnsResolver = {
            lookup: () => Promise.resolve([{ address: "edge.example", family: 6 }]),
        };
        const connectPromise = dualStackConnect(net, passthrough, clock);

        await drain();
        expect(attempts).toHaveLength(1);
        expect(attempts[0]!.host).toBe("edge.example");
        expect(clock.arms).toEqual([5_000]); // single candidate: no fallback timer

        sockets[0]!.emit("connect");
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        await transport.close();
    });

    it("refused first attempt of a passthrough resolver still dials exactly ONCE", async () => {
        // The dedupe's failure path: the passthrough resolver's single
        // candidate refuses — the transport must NOT re-dial the same
        // address from a duplicate candidate; the job surfaces the TCP
        // refusal as a total failure.
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet();
        const passthrough: DnsResolver = {
            lookup: () => Promise.resolve([{ address: "edge.example", family: 6 }]),
        };
        const connectPromise = dualStackConnect(net, passthrough, clock);
        const attempt = track(connectPromise);

        await drain();
        expect(attempts).toHaveLength(1); // one candidate → one dial

        sockets[0]!.emit("error", new Error("edge refused"));
        await drain();
        expect(attempts).toHaveLength(1); // exactly ONE dial ever
        expect(attempt.done).toBe(true);
        expect(attempt.error?.message).toBe("edge refused");
        expect(clock.pendingCount).toBe(0);
    });

    it("rejects with DnsResolutionError when neither family resolves", async () => {
        const clock = new ManualClock();
        const { net, attempts } = fakeNet();
        const attempt = track(
            dualStackConnect(
                net,
                fixedDns({
                    6: new Error("ENOTFOUND v6"),
                    4: new Error("ENOTFOUND v4"),
                }),
                clock,
            ),
        );

        await drain();
        expect(attempt.done).toBe(true);
        expect(attempt.error?.name).toBe("DnsResolutionError");
        expect(attempts).toHaveLength(0); // no dial without resolution
        expect(clock.pendingCount).toBe(0);
    });

    it("drops a LATE winner: the first-connected socket stays the winner", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet();
        // IPv6 hangs; IPv4 joins at the 300ms fallback and WINS. A racing
        // IPv6 `connect` in the SAME tick must be dropped and destroyed, not
        // revive the job. The IPv6 sub-job has a SECOND address queued — it
        // must never dial after the job settled.
        const dns = fixedDns({ 6: [V6A, V6B], 4: [V4A] });
        const connectPromise = dualStackConnect(net, dns, clock);
        const attempt = track(connectPromise);

        await drain();
        clock.advance(300);
        await drain();
        sockets[1]!.emit("connect"); // IPv4 wins first...
        sockets[0]!.emit("connect"); // ...IPv6 races in the same tick — dropped
        const transport = await connectPromise;
        expect(attempt.done).toBe(true);
        expect(attempt.error).toBeUndefined();
        expect(sockets[0]!.socket.destroyed).toBe(true); // IPv6 loser destroyed

        sockets[0]!.emit("connect"); // another late connect on the dead loser
        await drain();
        expect(transport.state.state).toBe("open"); // no revival
        expect(sockets[0]!.socket.destroyed).toBe(true);
        expect(attempts).toHaveLength(2); // no new dial
        await transport.close();
    });

    it("carries localAddress onto the dial", async () => {
        const clock = new ManualClock();
        let dialedLocalAddress: string | undefined;
        const net: Net = {
            connect: (options) => {
                dialedLocalAddress = options.localAddress;
                const fake = new FakeSocket();
                queueMicrotask(() => fake.emit("connect"));
                return fake.socket;
            },
        };
        const transport = await connect({
            host: "example.com",
            port: 443,
            localAddress: "10.0.0.5",
            net,
            dns: fixedDns({ 4: [V4A] }),
            events: createMockEventProvider(),
            clock,
        });
        expect(dialedLocalAddress).toBe("10.0.0.5");
        await transport.close();
    });

    it("never dials a queued same-family address after the job settled", async () => {
        const clock = new ManualClock();
        const { net, sockets, attempts } = fakeNet();
        // IPv6 hangs with a SECOND address queued; IPv4 wins at the fallback;
        // the v6 hang then fails (destroyed) — the sub-job must stop, never
        // dialing V6B.
        const dns = fixedDns({ 6: [V6A, V6B], 4: [V4A] });
        const connectPromise = dualStackConnect(net, dns, clock);

        await drain();
        clock.advance(300);
        await drain();
        sockets[1]!.emit("connect"); // IPv4 wins; the v6 hang is destroyed
        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        expect(attempts.map((a) => a.host)).toEqual(["2001:db8::1", "192.0.2.10"]);
        expect(sockets[0]!.socket.destroyed).toBe(true);
        await transport.close();
    });

    it("survives an adapter whose destroy() throws synchronously", async () => {
        const clock = new ManualClock();
        const throwingDestroy = new FakeSocket();
        throwingDestroy.socket.destroy = () => {
            throw new Error("destroy exploded");
        };
        let call = 0;
        const net: Net = {
            connect: () => {
                call += 1;
                if (call === 1) {
                    return throwingDestroy.socket; // destroy() throws on teardown
                }
                const ok = new FakeSocket();
                queueMicrotask(() => ok.emit("connect"));
                return ok.socket;
            },
        };
        const connectPromise = dualStackConnect(net, fixedDns({ 6: [V6A], 4: [V4A] }), clock);

        await drain();
        // v6a fails with ECONNREFUSED → its destroy() throws internally, the
        // job must keep going and land on IPv4.
        throwingDestroy.emit("error", new Error("ECONNREFUSED"));

        const transport = await connectPromise;
        expect(transport.state.state).toBe("open");
        await transport.close();
    });
});

describe("connect job cancellation surface", () => {
    it("cancel() destroys in-flight sockets, disarms timers, rejects once", async () => {
        const clock = new ManualClock();
        const { net, sockets } = fakeNet();
        const job = startConnectJob({
            host: "example.com",
            port: 443,
            noDelay: true,
            localAddress: undefined,
            net,
            dns: fixedDns({ 6: [V6A], 4: [V4A] }),
            clock,
            strategy: "chrome",
            preferIpv6: true,
            connectTimeoutMs: 5_000,
        });
        const attempt = track(job.done);

        await drain();
        expect(sockets).toHaveLength(1); // IPv6 sub-job dialing

        job.cancel(new Error("aborted by test"));
        await drain();
        expect(attempt.done).toBe(true);
        expect(attempt.error?.message).toBe("aborted by test");
        expect(sockets[0]!.socket.destroyed).toBe(true); // in-flight socket destroyed
        expect(clock.pendingCount).toBe(0); // all timers disarmed

        // Idempotent: a second cancel (or a late job outcome) must not move.
        job.cancel(new Error("second cancel"));
        sockets[0]!.emit("connect"); // late connect on the destroyed socket
        await drain();
        expect(attempt.error?.message).toBe("aborted by test");
        expect(sockets[0]!.socket.destroyed).toBe(true);
    });
});
