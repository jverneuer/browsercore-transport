# @browsercore/transport

[![npm version](https://img.shields.io/npm/v/@browsercore/transport)](https://www.npmjs.com/package/@browsercore/transport)
[![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-transport/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-transport/actions/workflows/ci.yml)

@browsercore/transport abstracts socket management, DNS resolution, connection lifecycle, backpressure, and timeouts behind a small, strongly typed interface. It deliberately knows nothing about TLS, HTTP, QUIC, proxies, or browser fingerprinting, making it the foundation on which higher protocol layers are built. This package forms the lowest layer of the BrowserCore networking stack.

This package contains **zero `node:*` imports** in `src/`. The event backend
is injected via `TransportOptions.events`, a composable `EventProvider` that
decouples the transport from `node:events`. Time and timers are injected via
`TransportOptions.clock`, the canonical `Clock` from `@browsercore/contracts`
(see [The clock seam](#the-clock-seam-deterministic-time)).

## Install

```bash
npm install @browsercore/transport
```

## Quick usage

```ts
import { connect } from "@browsercore/transport";
import { nodeDns, nodeEventProvider, nodeNet } from "browsersmith";

const transport = await connect({
    host: "example.com",
    port: 443,
    net: nodeNet,
    dns: nodeDns,
    events: nodeEventProvider,   // injected EventProvider
});

await transport.write(handshakeBytes);
const chunk = await transport.read();

// Events via the injected provider:
transport.on("data", (chunk: Uint8Array) => { /* ... */ });
transport.on("state", (s) => { /* connecting -> open -> closing -> closed */ });

await transport.close();
```

Event delivery is scoped per transport instance: registrations and emissions
are namespaced onto the injected provider under a transport-unique channel, so
a shared provider (e.g. a process-wide `nodeEventProvider` singleton) never
cross-delivers `data`/`close`/`error` events between transports. A transport
always ends with exactly one terminal `"close"` emission, and detaches its
channels once that emission (and the final `"closed"` state) has been
delivered, however it closes (user `close()`, server FIN, socket error/RST,
destroy, cancellation mid-connect). Closing a transport therefore leaves the
shared provider's listener counts exactly where they were before it
connected.

## The clock seam (deterministic time)

Every timer this package arms (the ONE job-level connect deadline, the
300 ms family-fallback timer (chrome strategy), the 50 ms resolution delay
and the 250 ms slow-attempt threshold (happy-eyeballs-v3), idle eviction,
the per-read deadline) and every timestamp it mints (correlation ids) runs
through the **canonical `Clock` contract** from `@browsercore/contracts`
(`@browsercore/contracts`'s `src/time.ts`), never through bare `setTimeout`/`Date.now`. The same
contract is the single time contract across the stack
(tls/http1/http2/http3/quic).

```ts
export interface Clock {
    now(): number;                                  // wall time (epoch ms), ids and logs
    monotonic(): number;                            // ms, never backwards, for deadlines
    sleep(ms: number): Promise<void>;               // setTimeout-as-sleep replacement
    setTimeout(ms: number, fn: () => void): TimerHandle;
    clearTimeout(handle: TimerHandle): void;        // TimerHandle = opaque object
}
```

Pass `clock` in `TransportOptions` (both `connect()` and
`TcpTransport.create()` accept it). Omit it and the transport runs on the
exported `systemClock` default, which delegates to the platform globals
(`Date.now()`, `performance.now()`, `setTimeout`). Composition roots that
assemble a `Platform` can thread
`platform.time` straight through: the field is already the `Clock` contract.

Unit contract honored throughout this package:

- **`monotonic()` for elapsed/deadline math**: the job-level connect
  deadline and the strategy timers (the 300 ms family fallback, the 50 ms
  resolution delay, the 250 ms slow-attempt threshold) all read the
  monotonic clock, so an NTP wall-clock step mid-connect can neither fire a
  timeout early nor stretch the budget.
- **`now()` only where wall time is semantically required**, for correlation-id
  minting (`connect()` ids are `transport_${clock.now().toString(36)}`).
- **`TimerHandle` is opaque**: timer tokens are `object`, never a runtime
  timer type, so no `NodeJS.Timeout` (or equivalent) leaks into the published
  `.d.ts`.

### Deterministic testing

Inject a manual-advance `Clock` and every lifecycle timeout becomes an exact
virtual instant. No real timers, no sleeps, no flakiness at boundary values:

```ts
import { connect, systemClock } from "@browsercore/transport";
import type { Clock, TimerHandle } from "@browsercore/transport";

class ManualClock implements Clock {
    /* now()/monotonic() return counters; advance(ms) fires due timers */
}

const clock = new ManualClock();
const attempt = connect({ host: "hang.example", port: 443,
    connectTimeoutMs: 5_000, net, dns, events, clock });

clock.advance(4_999);               // still pending, exactly
clock.advance(1);                   // ConnectTimeoutError, "timed out after 5000ms"
```

The package's own suite exercises both sides: the rest of the suite runs on
the default `systemClock` (real platform timers), while
`tests/deterministic-clock.test.ts` drives the connect deadline,
cancellation, idle eviction, and read deadlines at exact virtual deadlines,
including a wall-clock-jump simulation proving deadline math ignores
`now()`. `tests/connect-strategy.test.ts` and
`tests/happy-eyeballs-v3.test.ts` pin the two strategies' SYN order and
timing on the same virtual clock.

## Connect strategies

`connectStrategy` (default `"chrome"`) picks how a connect races the two
address families. Both strategies are modeled on Chromium
140.0.7339.100: `"chrome"` on the classic `TransportConnectJob`
(`net/socket/transport_connect_job.cc`), `"happy-eyeballs-v3"` on the
HappyEyeballsV3 experiment (`net/base/features.cc:86-89`, disabled by
default in Chrome). The default never changes: the experiment is opt-in.

### IP-literal hosts

An IP-LITERAL host is dialled directly, in BOTH strategies: the resolver is
never consulted (Chrome resolves names, never addresses; a bracketed literal
handed to a resolver fails with `getaddrinfo ENOTFOUND [::1]`). `connect({
host })` accepts IPv4 dotted-quad (`127.0.0.1`), bare IPv6 (`::1`), and the
bracketed WHATWG URL form (`[::1]`; the brackets are URL syntax and are
stripped before the socket dial); the socket dials the bare address with the
literal's own address family. `resolveHost` and `resolveHostCandidates`
return that single candidate for a literal without a lookup. A host that is
not a valid literal stays on the resolver path.

### DNS contract note

DNS runs INSIDE the connect budget. Resolution prefers ONE dual-family
lookup: a resolver that provides `DnsResolver.lookupAll?`
(`@browsercore/contracts` 0.2.9's optional member: "one system lookup
where the platform performs one") is called exactly once; otherwise the two
per-family `lookup` calls run awaited together. Addresses are deduped
across families, so a passthrough resolver that answers every family with
the same address (the Cloudflare Workers edge shim) yields exactly ONE
endpoint and the transport dials it once. The chrome strategy consumes the
full result before dialing; happy-eyeballs-v3 streams per-family `lookup`
results as they arrive. A lookup that settles after the deadline is
ignored.

### `"chrome"` (default): what a server observes

Resolution completes first; then per-family sub-jobs run. Inside a family,
addresses are tried STRICTLY SEQUENTIALLY: the next SYN only after the
previous attempt fails. `ipv6: true` (the default) prefers IPv6.

| Situation | SYN order and timing |
| --- | --- |
| IPv6 + IPv4 both resolve | SYN to IPv6 addr #1 at t=0; if unanswered, IPv6 addr #2 after it fails; IPv4 addr #1 SYN at t=300 ms (fallback timer), IPv4 addr #2 after it fails. IPv6 attempts keep running in parallel |
| IPv6 sub-job fails completely before 300 ms (e.g. both addresses refuse) | fallback timer cancelled; IPv4 SYN immediately (same tick as the last IPv6 failure) |
| IPv4 only (no AAAA / lookup failed) | IPv4 SYN at t=0; no fallback timer |
| IPv6 only (no A / lookup failed) | IPv6 SYNs strictly sequential from t=0; no fallback timer |
| `ipv6: false` | mirrored: IPv4 SYN at t=0, IPv6 SYN at t=300 ms (or immediately if IPv4 fails first) |
| Any address connects | first success wins; every other in-flight socket is destroyed (RST to the losers) |
| Everything fails | error of the LAST-finishing sub-job is surfaced |
| Host or an attempt hangs | ONE job-level deadline (`connectTimeoutMs`, default 10 000 ms) fails the connect with `ConnectTimeoutError`; it covers DNS too |

There are NO per-attempt timeouts in this strategy: Chrome bounds the
whole job, not each SYN; an unanswered SYN simply hangs until the job
deadline.

### `"happy-eyeballs-v3"` (opt-in): what a server observes

Resolution streams: the preferred family's lookup starts at t=0; the other
family's lookup starts no later than the earliest of: the 50 ms resolution
delay (when no endpoint is known yet), the 250 ms slow mark of a running
attempt, or the moment a failed attempt has no preferred endpoint left to
try. The first TCP attempt starts as soon as ANY endpoint is known: the first
SYN waits only for the first known endpoint, not for resolution to complete.

| Situation | SYN order and timing |
| --- | --- |
| Preferred DNS fast, endpoint connects | lookup at t=0, SYN at t≈0; no other lookup, no other SYN |
| Preferred DNS slow (>50 ms) | other family's lookup SYN-ready at t=50 ms; first SYN as soon as its endpoint lands |
| Attempt unconnected at 250 ms | marked slow; the alternate family's lookup starts NOW if it has not already, and a SYN to a DIFFERENT known endpoint (never a repeat) fires immediately at t_first+250 ms, in parallel with the slow attempt. A black-holed preferred family is raced, not left hanging until the job deadline: its alternate endpoint dials the moment the lookup resolves |
| Attempt fails | next SYN immediately (same tick), to the next untried endpoint |
| Endpoints of both families queued | preferred family's endpoints are picked first |
| Slow attempt to the non-preferred family then CONNECTS | it wins; every other in-flight socket is destroyed |
| Everything fails (both lookups done, queue empty) | the LAST TCP error (chronologically) is surfaced |
| Both lookups fail or return nothing | `DnsResolutionError` |
| DNS or an attempt hangs | ONE job-level deadline (`connectTimeoutMs`, default 10 000 ms); it covers DNS too |

### Error surface

| Failure | Surfaced as |
| --- | --- |
| Neither family resolves | `DnsResolutionError` (cause = preferred family's lookup error) |
| Job deadline exceeded (DNS or a hanging SYN) | `ConnectTimeoutError` `"timed out after Nms"` |
| All endpoints failed | chrome: LAST-finishing sub-job's error · v3: LAST TCP error |
| `close()` during connect | transport goes `"closed"` (client_close); the pending `connect()` rejects with `TransportError` `"connect aborted: transport closed during connect"`; all attempt sockets destroyed, no late `connect` can revive it |

### Deliberate divergences from Chrome

- **One 10 s job deadline, not 4 minutes.** Chrome's `TransportConnectJob`
  runs a 4-minute job timeout covering DNS and attempts; this package keeps
  the caller's single `connectTimeoutMs` (default 10 000 ms) as that ONE
  deadline. A crawler wants a bounded, caller-tuned connect.
- **`ipv6: false` flips the preferred family.** Chrome always prefers IPv6;
  here the flag chooses which family's sub-job/lookup starts first: the
  fallback and streaming mechanics are identical.
- **HappyEyeballsV3 is opt-in.** Chrome ships it behind a disabled-by-
  default feature flag; the default here is the same classic chrome shape.
- **Endpoint streaming (v3) consumes per-family `lookup` calls**, not a
  single `lookupAll`, so resolution order stays observable per family.

## Public API

| Export | Kind | Purpose |
| --- | --- | --- |
| `connect()` | function | Resolve DNS and establish a TCP transport |
| `resolveHost()` | function | Resolve a host to an address (injectable lookup) |
| `resolveHostCandidates()` | function | Resolve a host to EVERY address of both families, preferred family first (one `lookupAll` when provided, else two awaited `lookup` calls); an IP literal is returned as the single candidate without a lookup |
| `parseIpLiteralAddress()` | function | Parse a host as an IP literal (bracketed IPv6 accepted) into the dialable bare address + family; `undefined` for a DNS name |
| `TcpTransport` | class | Concrete `Transport` implementation |
| `Transport` | interface | Public contract higher layers depend on (extends `EventProvider`) |
| `StreamTransport` / `DatagramTransport` | types | Reliable ordered byte stream (alias of the canonical `Transport`) and datagram transport, re-exported from `@browsercore/contracts` |
| `TransportOptions` | interface | Options for `connect()` (timeouts, `connectStrategy`, IPv6, DNS, no-delay, events, clock) |
| `ConnectStrategy` | type | `"chrome" \| "happy-eyeballs-v3"`: dual-family connect strategy (default `"chrome"`) |
| `TransportState` | discriminated union | `connecting \| open \| closing \| closed` |
| `CloseReason` | discriminated union | Why a transport closed (`client_close`, `remote_close`, `error`, `timeout`) |
| `ResolvedAddress` | interface | Address family + IP returned by `resolveHost()` |
| `TransportError` | class | Base typed error (with `details` and `cause`) |
| `ensureTransportError()` | function | Narrow a caught error to a typed `TransportError`, wrapping foreign errors |
| `ConnectTimeoutError` | class | Connection timed out |
| `DnsResolutionError` | class | DNS lookup failed |
| `IdleTimeoutError` | class | No data flowed within the idle timeout |
| `ReadTimeoutError` | class | A `read()` saw no data within the per-read timeout |
| `DeterministicRandom` / `createRandomSource()` | class / function | Injectable `RandomSource` for downstream protocol layers. `DeterministicRandom` is a seeded xorshift32 for repeatable tests, NOT cryptographically secure; the default source uses Web Crypto |
| `createTypedEventEmitter()` | function | Typed event surface over an injected `EventProvider` (backend stays swappable) |
| `createScopedEventProvider()` | function | Per-instance view of a shared `EventProvider`; it namespaces every operation onto `<namespace>:<event>` channels (used by `TcpTransport`; exportable for higher layers that share a process-wide provider) |
| `Net` / `Socket` / `DnsResolver` / `ConnectOptions` / `IPAddress` | interfaces (re-export) | Platform adapter contracts re-exported from `@browsercore/contracts` |
| `systemClock` | const | Default `Clock`, platform globals (`Date.now`, `performance.now`, `setTimeout`) |
| `Clock` / `TimerHandle` | interface / type | Canonical time contract re-exported from `@browsercore/contracts` |


## Package Dependencies

```
@browsercore/transport
├── @browsercore/contracts  (interfaces only: Net, DnsResolver, Clock, EventProvider, Transport)
├── node:net   (injected via TransportOptions.net)
├── node:dns   (injected via TransportOptions.dns)
├── (event backend injected via TransportOptions.events, no node:events import)
└── (time + timers injected via TransportOptions.clock, no bare setTimeout/Date.now)
```

This package imports no other `@browsercore/*` packages (only interfaces from
`@browsercore/contracts`).

## Position in BrowserCore

```
Application
      │
 HTTP/3 / HTTP/2 / HTTP/1
      │
      TLS
      │
@browsercore/transport
      │
     TCP
      │
      IP
```

Every higher networking layer communicates with the network exclusively through the Transport interface.

## Documentation

Full API documentation is generated from the TSDoc annotations with
`npm run docs` (TypeDoc + typedoc-plugin-markdown, output in `docs/`).

## Contributing

Contributions are welcome: bug reports, reproductions, docs and code alike. Start with [CONTRIBUTING.md](CONTRIBUTING.md); the full guide lives in the [browsersmith repo](https://github.com/jverneuer/browsersmith/blob/main/CONTRIBUTING.md). First timer? Check the [`good first issue`](https://github.com/jverneuer/browsercore-transport/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) label. Security issues: [SECURITY.md](SECURITY.md), never a public issue.

## License

MIT
