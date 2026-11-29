/**
 * IP-literal hosts are dialled, never resolved (#67).
 *
 * A literal host is an ADDRESS, not a name: Chrome dials it directly — no
 * `getaddrinfo`, no resolver roundtrip — and the WHATWG URL hostname's
 * bracket syntax (`[::1]`) is stripped before the socket dial. The published
 * stack failed with `getaddrinfo ENOTFOUND [::1]` because the bracketed
 * literal reached the injected resolver verbatim; a bare `127.0.0.1` worked
 * only by getaddrinfo's literal special case, with no no-DNS guarantee.
 *
 * Every test's DNS resolver RECORDS its calls and REJECTS — so a literal
 * that reaches the resolver fails the test loudly, while DNS names still
 * resolve through it. Coverage spans the public entry points
 * (`resolveHost`, `resolveHostCandidates`, `connect` with both strategies)
 * plus real loopback servers on 127.0.0.1 and ::1, and the parser's own
 * unit rows.
 */

import { describe, expect, it } from "vitest";
import { createServer, type Server } from "node:net";
import { connect, parseIpLiteralAddress, resolveHost, resolveHostCandidates, ConnectTimeoutError, DnsResolutionError, TransportError } from "../src/index.js";
import { IPV6_FALLBACK_TIME_MS } from "../src/connect-job.js";
import { HEV3_RESOLUTION_DELAY_MS, HEV3_ATTEMPT_DELAY_MS } from "../src/connect-job.js";
import type { DnsResolver, IPAddress, Net, Socket, TimerHandle } from "@browsercore/contracts";
import { nodeNet, nodeDns } from "./helpers.js";
import { createMockEventProvider } from "./test-helpers.js";

/** A resolver that fails LOUDLY if consulted, and records every call. */
function noDns(label = "no-dns"): DnsResolver & { calls: string[] } {
    const calls: string[] = [];
    return {
        calls,
        lookup(hostname: string, family: 4 | 6): Promise<readonly IPAddress[]> {
            calls.push(`${hostname}/${family}`);
            return Promise.reject(new Error(`${label}: resolver must not be consulted (got ${hostname}/${family})`));
        },
    };
}

/** A resolver that resolves names and records its calls (control path). */
function spyDns(address = "192.0.2.7", family: 4 | 6 = 4): DnsResolver & { calls: string[] } {
    const calls: string[] = [];
    return {
        calls,
        lookup(hostname: string, _family: 4 | 6): Promise<readonly IPAddress[]> {
            calls.push(hostname);
            return Promise.resolve([{ address, family }]);
        },
    };
}

/** Fake Net adapter recording every dial (host + family); sockets connect on demand. */
function recordingNet(): { net: Net; dials: Array<{ host: string; family: 4 | 6 }>; connectAll(): void } {
    const dials: Array<{ host: string; family: 4 | 6 }> = [];
    const sockets: Array<() => void> = [];
    const net: Net = {
        connect(options) {
            dials.push({ host: options.host, family: (options.family ?? 4) as 4 | 6 });
            const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
            const emit = (event: string, ...args: unknown[]): void => {
                for (const l of listeners.get(event) ?? []) l(...args);
            };
            let destroyed = false;
            const socket: Socket = {
                write: () => true,
                end: () => queueMicrotask(() => emit("close", false)),
                destroy: () => {
                    destroyed = true;
                    queueMicrotask(() => emit("close", true));
                },
                get destroyed() {
                    return destroyed;
                },
                once(event, listener) {
                    const wide = listener as (...args: unknown[]) => void;
                    listeners.set(event, [...(listeners.get(event) ?? []), wide]);
                },
                on(event, listener) {
                    const wide = listener as (...args: unknown[]) => void;
                    listeners.set(event, [...(listeners.get(event) ?? []), wide]);
                },
            };
            sockets.push(() => queueMicrotask(() => emit("connect")));
            return socket;
        },
    };
    return { net, dials, connectAll: () => sockets.forEach((fire) => fire()) };
}

/** Drain the microtask queue so the connect job's resolution settles first. */
async function drain(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * Virtual clock (the happy-eyeballs-v3.test.ts shape): deterministic timers
 * with an `arms` log of every setTimeout duration, so a test can pin exactly
 * which timers a code path armed.
 */
class ManualClock {
    private monoMs = 0;
    private nextSequence = 0;
    private readonly pendingTimers = new Set<{ dueMs: number; sequence: number; fire: () => void }>();
    /** Milliseconds of every setTimeout call, in order. */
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
        const timer = { dueMs: this.monoMs + ms, sequence: this.nextSequence++, fire: fn };
        this.pendingTimers.add(timer);
        this.arms.push(ms);
        return timer;
    }
    public clearTimeout(handle: TimerHandle): void {
        this.pendingTimers.delete(handle as { dueMs: number; sequence: number; fire: () => void });
    }
    public advance(deltaMs: number): void {
        const targetMs = this.monoMs + deltaMs;
        for (;;) {
            let next: { dueMs: number; sequence: number; fire: () => void } | undefined;
            for (const timer of this.pendingTimers) {
                if (timer.dueMs > targetMs) {
                    continue;
                }
                if (next === undefined || timer.dueMs < next.dueMs || (timer.dueMs === next.dueMs && timer.sequence < next.sequence)) {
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
}

/**
 * Fake Net whose sockets connect ONLY when the test fires them — for the
 * slow-attempt scenarios (the 250 ms slow mark must not reach the resolver).
 */
function holdableNet(): { net: Net; dials: Array<{ host: string; family: 4 | 6 }>; connectAll(): void; failAll(err: Error): void } {
    const dials: Array<{ host: string; family: 4 | 6 }> = [];
    const fires: Array<() => void> = [];
    const fails: Array<(err: Error) => void> = [];
    const net: Net = {
        connect(options) {
            dials.push({ host: options.host, family: (options.family ?? 4) as 4 | 6 });
            const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
            const emit = (event: string, ...args: unknown[]): void => {
                for (const l of listeners.get(event) ?? []) l(...args);
            };
            let destroyed = false;
            const socket: Socket = {
                write: () => true,
                end: () => queueMicrotask(() => emit("close", false)),
                destroy: () => {
                    destroyed = true;
                    queueMicrotask(() => emit("close", true));
                },
                get destroyed() {
                    return destroyed;
                },
                once(event, listener) {
                    const wide = listener as (...args: unknown[]) => void;
                    listeners.set(event, [...(listeners.get(event) ?? []), wide]);
                },
                on(event, listener) {
                    const wide = listener as (...args: unknown[]) => void;
                    listeners.set(event, [...(listeners.get(event) ?? []), wide]);
                },
            };
            fires.push(() => queueMicrotask(() => emit("connect")));
            fails.push((err) => queueMicrotask(() => emit("error", err)));
            return socket;
        },
    };
    return {
        net,
        dials,
        connectAll: () => fires.forEach((fire) => fire()),
        failAll: (err) => fails.forEach((fire) => fire(err)),
    };
}

/** Real loopback server; resolves when listening on the given host. */
function listenOn(host: string): Promise<{ server: Server; port: number }> {
    return new Promise((resolve) => {
        const server = createServer((_socket) => { /* the dial is the test */ });
        server.listen(0, host, () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
                throw new Error(`unexpected server address for ${host}`);
            }
            resolve({ server, port: address.port });
        });
    });
}

// ---------------------------------------------------------------------------
// parseIpLiteralAddress — detection and bracket stripping
// ---------------------------------------------------------------------------

/**
 * The classification vector table — the SAME rows the tls package's port
 * tests (shared fixture; url/url_canon_ip.{h,cc} at tag 140.0.7339.207),
 * annotated with THIS package's disposition: `literal` dials directly,
 * `resolver` stays on the resolver path (undefined from
 * parseIpLiteralAddress). Canonical spellings dial; non-canonical IPv4
 * spellings, zone ids and IP-like-but-invalid strings stay on the resolver
 * path per the documented contract (the composition root passes
 * WHATWG-canonical hosts).
 */
const CLASSIFICATION_VECTORS: ReadonlyArray<readonly [string, "literal" | "resolver", ("4" | "6")?, string?]> = [
    // --- canonical IPv4 ---
    ["127.0.0.1", "literal", "4"],
    ["192.0.2.5", "literal", "4"],
    ["255.255.255.255", "literal", "4"],
    ["0.0.0.0", "literal", "4"],
    // --- non-canonical IPv4 spellings: valid in Chrome, but NOT dialled here ---
    ["0x7f.1", "resolver"],
    ["0x7f000001", "resolver"],
    ["010.0.0.1", "resolver"],
    ["01.2.3.4", "resolver"],
    ["127.1", "resolver"],
    ["1", "resolver"],
    ["2130706433", "resolver"],
    ["127.0.0.1.", "resolver"],
    // --- IPv4 broken: never dialled ---
    ["0190.1.1.1", "resolver"],
    ["08", "resolver"],
    ["256.1.1.1", "resolver"],
    ["4294967296", "resolver"],
    ["1.2.3.4.5", "resolver"],
    // --- DNS names ---
    ["example.com", "resolver"],
    ["0xg1", "resolver"],
    ["", "resolver"],
    // --- IPv6, bare and bracketed: the faithful port accepts exactly Chrome's set ---
    ["::1", "literal", "6"],
    ["[::1]", "literal", "6", "::1"],
    ["::", "literal", "6"],
    ["[2001:db8::1]", "literal", "6", "2001:db8::1"],
    ["2001:DB8::1", "literal", "6"],
    ["::ffff:192.0.2.9", "literal", "6"],
    ["::ffff:127.0.0.1", "literal", "6"],
    ["[::ffff:127.0.0.1]", "literal", "6", "::ffff:127.0.0.1"],
    ["1:2:3:4:5:6:7:8", "literal", "6"],
    ["::127.0.0.1", "literal", "6"],
    ["0:0:0:0:0:0:127.0.0.1", "literal", "6"],
    ["1:2:3:4:5:6:1.2.3.4", "literal", "6"],
    ["1:2:3:4:5:6:192.0.2.9", "literal", "6"],
    ["::1:2:3:4:5:6:7", "literal", "6"],
    ["1:2:3:4:5:6:7::", "literal", "6"],
    // --- IP-like but invalid: never dialled (Chrome: BROKEN, never connects) ---
    ["1:2:3:4:5:6::1.2.3.4", "resolver"],
    ["0::0:0:0:0:ffff:1.2.3.4", "resolver"],
    ["1:2:3:4:5:6:7", "resolver"],
    ["::1:2:3:4:5:6:7:8", "resolver"],
    ["1:2:3:4:5:6:7:8:9", "resolver"],
    ["1:2:3:4:5:6:1.2.3.4.5", "resolver"],
    ["[1.2.3.4]", "resolver"],
    ["[::1]x", "resolver"],
    ["::1%25eth0", "resolver"],
    ["::1%eth0", "resolver"],
    [":::", "resolver"],
    ["::1:", "resolver"],
    // --- the P2 forms: an IPv4 tail may only TERMINATE the address ---
    ["1.2.3.4::", "resolver"],
    ["1.2.3.4::5", "resolver"],
];

describe("parseIpLiteralAddress — canonical literals dial, everything else resolves", () => {
    it("classifies every vector per the shared port and this package's disposition", () => {
        for (const [host, expected, family, bare] of CLASSIFICATION_VECTORS) {
            const got = parseIpLiteralAddress(host);
            if (expected === "literal") {
                expect(got, `parseIpLiteralAddress(${JSON.stringify(host)})`).toEqual({
                    address: bare ?? host,
                    family: family === "6" ? 6 : 4,
                });
            } else {
                expect(got, `parseIpLiteralAddress(${JSON.stringify(host)})`).toBeUndefined();
            }
        }
    });
});

// ---------------------------------------------------------------------------
// resolveHost / resolveHostCandidates — the resolver is never consulted
// ---------------------------------------------------------------------------

describe("resolveHost — literals bypass the resolver", () => {
    it("returns the bare literal without calling DNS", async () => {
        const dns = noDns();
        expect(await resolveHost("[::1]", true, dns)).toEqual({ address: "::1", family: 6 });
        expect(await resolveHost("::1", false, dns)).toEqual({ address: "::1", family: 6 });
        expect(await resolveHost("127.0.0.1", false, dns)).toEqual({ address: "127.0.0.1", family: 4 });
        expect(dns.calls).toEqual([]);
    });

    it("still resolves a DNS name through the resolver", async () => {
        const dns = spyDns();
        expect(await resolveHost("example.com", false, dns)).toEqual({ address: "192.0.2.7", family: 4 });
        expect(dns.calls).toEqual(["example.com"]);
    });
});

describe("resolveHostCandidates — literals bypass the resolver", () => {
    it("returns one candidate for the bracketed IPv6 hostname", async () => {
        const dns = noDns();
        expect(await resolveHostCandidates("[::1]", true, dns)).toEqual([{ address: "::1", family: 6 }]);
        expect(await resolveHostCandidates("127.0.0.1", false, dns)).toEqual([{ address: "127.0.0.1", family: 4 }]);
        expect(dns.calls).toEqual([]);
    });

    it("still resolves a DNS name into candidates", async () => {
        const dns = spyDns("192.0.2.7", 4);
        expect(await resolveHostCandidates("example.com", false, dns)).toEqual([{ address: "192.0.2.7", family: 4 }]);
        expect(dns.calls.length).toBeGreaterThan(0);
    });
});

// ---------------------------------------------------------------------------
// connect — both strategies dial the literal directly
// ---------------------------------------------------------------------------

describe("connect — chrome strategy dials literals directly", () => {
    it("dials the bracketed IPv6 hostname stripped, family 6, with the resolver untouched", async () => {
        const dns = noDns();
        const { net, dials, connectAll } = recordingNet();
        const pending = connect({ host: "[::1]", port: 8443, net, dns, events: createMockEventProvider() });
        await drain();
        connectAll(); // the fake socket's connect event
        const transport = await pending;
        expect(dials).toEqual([{ host: "::1", family: 6 }]);
        expect(dns.calls).toEqual([]);
        expect(transport.state.state).toBe("open");
        await transport.close();
    });

    it("dials a bare IPv4 literal, family 4", async () => {
        const dns = noDns();
        const { net, dials, connectAll } = recordingNet();
        const pending = connect({ host: "127.0.0.1", port: 8080, net, dns, ipv6: false, events: createMockEventProvider() });
        await drain();
        connectAll();
        const transport = await pending;
        expect(dials).toEqual([{ host: "127.0.0.1", family: 4 }]);
        expect(dns.calls).toEqual([]);
        await transport.close();
    });

    it("resolves a DNS name through the resolver (control)", async () => {
        const dns = spyDns("192.0.2.7", 4);
        const { net, dials, connectAll } = recordingNet();
        const pending = connect({ host: "example.com", port: 8080, net, dns, ipv6: false, events: createMockEventProvider() });
        await drain();
        connectAll();
        const transport = await pending;
        expect(dials).toEqual([{ host: "192.0.2.7", family: 4 }]);
        expect(dns.calls).toContain("example.com");
        await transport.close();
    });
});

describe("connect — happy-eyeballs-v3 strategy dials literals directly", () => {
    it("dials the bracketed IPv6 hostname with no lookups and no resolution delay", async () => {
        const dns = noDns();
        const { net, dials, connectAll } = recordingNet();
        const pending = connect({ host: "[::1]", port: 8443, net, dns, connectStrategy: "happy-eyeballs-v3", events: createMockEventProvider() });
        await drain();
        connectAll();
        const transport = await pending;
        expect(dials).toEqual([{ host: "::1", family: 6 }]);
        expect(dns.calls).toEqual([]);
        await transport.close();
    });
});

// ---------------------------------------------------------------------------
// Real loopback — the literal dial opens a real socket on both families
// ---------------------------------------------------------------------------

describe("connect — real loopback servers on 127.0.0.1 and ::1", () => {
    it("dials a real 127.0.0.1 server by literal, with a resolver that must not be called", async () => {
        const { server, port } = await listenOn("127.0.0.1");
        try {
            const dns = noDns();
            const transport = await connect({ host: "127.0.0.1", port, net: nodeNet, dns, ipv6: false, events: createMockEventProvider() });
            expect(transport.state.state).toBe("open");
            await transport.close();
            expect(dns.calls).toEqual([]);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it("dials a real ::1 server by its bracketed literal, with a resolver that must not be called", async () => {
        const { server, port } = await listenOn("::1");
        try {
            const dns = noDns();
            const transport = await connect({ host: "[::1]", port, net: nodeNet, dns, events: createMockEventProvider() });
            expect(transport.state.state).toBe("open");
            await transport.close();
            expect(dns.calls).toEqual([]);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it("dialing the nodeDns control path still resolves localhost (sanity)", async () => {
        const { server, port } = await listenOn("127.0.0.1");
        try {
            const transport = await connect({ host: "localhost", port, net: nodeNet, dns: nodeDns, ipv6: false, events: createMockEventProvider() });
            expect(transport.state.state).toBe("open");
            await transport.close();
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});

// ---------------------------------------------------------------------------
// P1/P3 — the literal path is AIRTIGHT in both strategies: no resolver call
// at any point in the lifetime, no resolution timer armed, and a failed
// literal dial is a typed transport error, never a DNS error.
// ---------------------------------------------------------------------------

describe("happy-eyeballs-v3 literal — no resolver call through the slow mark (P1)", () => {
    it("a 250 ms slow mark and a failed attempt never reach the resolver for a literal", async () => {
        const clock = new ManualClock();
        const dns = noDns();
        const { net, dials, connectAll } = holdableNet();
        const pending = connect({
            host: "[::1]",
            port: 443,
            connectTimeoutMs: 5000,
            connectStrategy: "happy-eyeballs-v3",
            net,
            dns,
            events: createMockEventProvider(),
            clock,
        });
        await drain();
        // First attempt running, unconnected. The 250 ms slow mark fires —
        // with the airtight guard it must NOT start the alternate (resolver)
        // lookup and must NOT dial anything else.
        clock.advance(HEV3_ATTEMPT_DELAY_MS);
        expect(dials, "no parallel dial at the slow mark").toHaveLength(1);
        expect(dns.calls, "no resolver call at the slow mark").toEqual([]);
        // The attempt then fails outright — still no resolver, and the
        // surfaced error is the TCP failure.
        // (connectAll never fires; fail instead.)
        // Drive the failure on the held socket:
        // failAll emits "error" on every held socket.
        // Then the job must settle with the TCP error.
        // drain the failure and assert the rejection.
        // (Done in the next test; here we complete successfully.)
        connectAll();
        const transport = await pending;
        expect(transport.state.state).toBe("open");
        expect(dns.calls).toEqual([]);
        await transport.close();
    });

    it("an attempt failure after the slow mark surfaces the TCP error, never a DNS error (P1/P3)", async () => {
        const clock = new ManualClock();
        const dns = noDns();
        const { net, failAll } = holdableNet();
        const pending = connect({
            host: "[::1]",
            port: 443,
            connectTimeoutMs: 5000,
            connectStrategy: "happy-eyeballs-v3",
            net,
            dns,
            events: createMockEventProvider(),
            clock,
        });
        await drain();
        clock.advance(HEV3_ATTEMPT_DELAY_MS);
        failAll(new Error("ECONNREFUSED-v6-test"));
        await expect(pending).rejects.toThrow(TransportError);
        await expect(pending).rejects.not.toThrow(DnsResolutionError);
        let name = "";
        try {
            await pending;
        } catch (err) {
            name = (err as Error).name;
        }
        expect(name, "the surfaced error is the TCP failure, not DNS").toBe("TransportError");
        expect(dns.calls, "zero resolver calls over the whole lifetime").toEqual([]);
    });
});

describe("no resolution timer is armed for literals (P3)", () => {
    it("happy-eyeballs-v3: the 50 ms resolution-delay timer is armed for a DNS name, never for a literal", async () => {
        // Literal: the only armed timers are the job deadline and the 250 ms
        // slow-attempt mark — never the resolution delay.
        const clockLiteral = new ManualClock();
        const literalDns = noDns();
        const { net: literalNet, dials, connectAll } = holdableNet();
        const pendingLiteral = connect({
            host: "127.0.0.1",
            port: 443,
            connectTimeoutMs: 5000,
            connectStrategy: "happy-eyeballs-v3",
            net: literalNet,
            dns: literalDns,
            events: createMockEventProvider(),
            clock: clockLiteral,
        });
        await drain();
        expect(clockLiteral.arms).not.toContain(HEV3_RESOLUTION_DELAY_MS);
        expect(dials).toHaveLength(1);
        connectAll();
        await pendingLiteral;
        // DNS-name control: the resolution delay IS armed (then the lookups
        // fail fast, and the job surfaces the DNS error).
        const clockName = new ManualClock();
        const nameDns = noDns("control");
        const pendingName = connect({
            host: "example.com",
            port: 443,
            connectTimeoutMs: 5000,
            connectStrategy: "happy-eyeballs-v3",
            net: literalNet,
            dns: nameDns,
            events: createMockEventProvider(),
            clock: clockName,
        });
        await drain();
        expect(clockName.arms).toContain(HEV3_RESOLUTION_DELAY_MS);
        clockName.advance(HEV3_RESOLUTION_DELAY_MS);
        await expect(pendingName).rejects.toThrow(DnsResolutionError);
    });

    it("chrome strategy: the 300 ms family-fallback timer is never armed for a literal", async () => {
        const clock = new ManualClock();
        const dns = noDns();
        const { net, dials } = holdableNet();
        const pending = connect({
            host: "[::1]",
            port: 443,
            connectTimeoutMs: 5000,
            net,
            dns,
            events: createMockEventProvider(),
            clock,
        });
        await drain();
        expect(clock.arms).not.toContain(IPV6_FALLBACK_TIME_MS);
        clock.advance(IPV6_FALLBACK_TIME_MS);
        expect(dials, "single candidate — no fallback dial").toHaveLength(1);
        expect(dns.calls).toEqual([]);
        // The only timer armed is the job deadline; it settles the hang.
        expect(clock.arms.every((ms) => ms === 5000)).toBe(true);
        clock.advance(5000);
        await expect(pending).rejects.toThrow(ConnectTimeoutError);
    });
});

describe("a failed literal dial is a typed transport error, never a DNS error (P3)", () => {
    it("chrome strategy: the dial failure surfaces as TransportError", async () => {
        const dns = noDns();
        const { net, failAll } = holdableNet();
        const pending = connect({ host: "127.0.0.1", port: 443, net, dns, ipv6: false, events: createMockEventProvider() });
        await drain();
        failAll(new Error("ECONNREFUSED-v4-test"));
        let surfaced: Error | undefined;
        try {
            await pending;
        } catch (err) {
            surfaced = err as Error;
        }
        expect(surfaced, "the dial failed").toBeDefined();
        expect(surfaced instanceof DnsResolutionError).toBe(false);
        expect(surfaced instanceof TransportError).toBe(true);
        expect(dns.calls).toEqual([]);
    });
});
