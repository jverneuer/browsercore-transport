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
import { connect, parseIpLiteralAddress, resolveHost, resolveHostCandidates } from "../src/index.js";
import type { DnsResolver, IPAddress, Net, Socket } from "@browsercore/contracts";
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

describe("parseIpLiteralAddress", () => {
    it("accepts the IPv4 dotted-quad form", () => {
        expect(parseIpLiteralAddress("127.0.0.1")).toEqual({ address: "127.0.0.1", family: 4 });
        expect(parseIpLiteralAddress("192.0.2.5")).toEqual({ address: "192.0.2.5", family: 4 });
        expect(parseIpLiteralAddress("0.0.0.0")).toEqual({ address: "0.0.0.0", family: 4 });
    });

    it("accepts bare and bracketed IPv6 and returns the BARE address", () => {
        expect(parseIpLiteralAddress("[::1]")).toEqual({ address: "::1", family: 6 });
        expect(parseIpLiteralAddress("::1")).toEqual({ address: "::1", family: 6 });
        expect(parseIpLiteralAddress("[2001:db8::1]")).toEqual({ address: "2001:db8::1", family: 6 });
        expect(parseIpLiteralAddress("2001:db8::1")).toEqual({ address: "2001:db8::1", family: 6 });
        expect(parseIpLiteralAddress("[::ffff:192.0.2.9]")).toEqual({ address: "::ffff:192.0.2.9", family: 6 });
        expect(parseIpLiteralAddress("::")).toEqual({ address: "::", family: 6 });
        expect(parseIpLiteralAddress("1:2:3:4:5:6:7:8")).toEqual({ address: "1:2:3:4:5:6:7:8", family: 6 });
        expect(parseIpLiteralAddress("1:2:3:4:5:6:192.0.2.9")).toEqual({ address: "1:2:3:4:5:6:192.0.2.9", family: 6 });
    });

    it("rejects DNS names and almost-an-IP garbage", () => {
        expect(parseIpLiteralAddress("example.com")).toBeUndefined();
        expect(parseIpLiteralAddress("localhost")).toBeUndefined();
        expect(parseIpLiteralAddress("256.1.1.1")).toBeUndefined();
        expect(parseIpLiteralAddress("01.2.3.4")).toBeUndefined();
        expect(parseIpLiteralAddress("1.2.3")).toBeUndefined();
        expect(parseIpLiteralAddress("[1.2.3.4]")).toBeUndefined();
        expect(parseIpLiteralAddress("[::1]x")).toBeUndefined();
        expect(parseIpLiteralAddress("1::1::1")).toBeUndefined();
        expect(parseIpLiteralAddress("1:2:3:4:5:6:7:8::")).toBeUndefined();
        expect(parseIpLiteralAddress("[::1%25eth0]")).toBeUndefined();
        expect(parseIpLiteralAddress("")).toBeUndefined();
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
