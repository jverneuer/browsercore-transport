/**
 * DNS resolution for @browsercore/transport.
 *
 * `resolveHost` turns a hostname into a concrete address using the injected
 * {@link DnsResolver}, honoring the IPv6 preference. `resolveHostCandidates`
 * is the connect-job's entry point: it resolves EVERY address of BOTH
 * families — one dual-family `lookupAll` where the resolver provides it
 * (Chrome's "resolve the host fully" shape), otherwise two per-family
 * lookups awaited together — and orders candidates preferred-family first,
 * resolver order preserved within each family.
 *
 * An IP-LITERAL host never reaches the resolver: a literal is an address,
 * not a name, and Chrome dials it directly (no `getaddrinfo` roundtrip, no
 * ENOTFOUND). `parseIpLiteralAddress` recognizes the bare forms and the
 * bracketed WHATWG IPv6 hostname (`[::1]`) and yields the dialable bare
 * address with its family; both entry points return that single candidate
 * unchanged.
 */

import type { DnsResolver, IPAddress } from "@browsercore/contracts";
import type { ResolvedAddress } from "./types.js";
import { DnsResolutionError } from "./errors.js";
import { parseIpLiteralAddress } from "./ip-literal.js";

/**
 * Normalize one resolver answer into a {@link ResolvedAddress}.
 *
 * A lookup reporting family `0` means "unknown family" and must not
 * propagate a falsy value into `ResolvedAddress.family`. On the per-family
 * paths the family we asked for is the fallback (the historical `||` shape);
 * on the dual-family `lookupAll` path nothing was asked, so the address
 * literal's own shape decides.
 *
 * @param entry - The resolver's raw answer.
 * @param requestedFamily - The family the lookup asked for, or `undefined`
 *   on the `lookupAll` path (infer from the address literal).
 */
function normalizeAddress(entry: IPAddress, requestedFamily?: 4 | 6): ResolvedAddress {
    if (entry.family === 4 || entry.family === 6) {
        return { address: entry.address, family: entry.family };
    }
    const family: 4 | 6 = requestedFamily ?? (entry.address.includes(":") ? 6 : 4);
    return { address: entry.address, family };
}

/** Wrap an unknown DNS rejection cause into an `Error` for the typed error. */
function asError(cause: unknown): Error {
    return cause instanceof Error ? cause : new Error(String(cause));
}

/**
 * Dedupe the per-family batches (first occurrence wins) and order them
 * preferred family first — Chrome's `TransportConnectJob` shape: addresses
 * split by family preserving resolver order, preferred family's sub-job
 * first. Throws {@link DnsResolutionError} when no family produced anything.
 *
 * The dedupe is load-bearing for passthrough resolvers: one that returns the
 * same address for every family lookup (e.g. the Cloudflare Workers edge
 * shim, where resolution happens at the edge) must yield exactly ONE
 * candidate so the transport dials it once.
 */
function finishCandidates(
    preferred: readonly ResolvedAddress[],
    alternate: readonly ResolvedAddress[],
    host: string,
    preferredError?: unknown,
    alternateError?: unknown,
): ResolvedAddress[] {
    const candidates: ResolvedAddress[] = [];
    const seen = new Set<string>();
    for (const batch of [preferred, alternate]) {
        for (const resolved of batch) {
            if (seen.has(resolved.address)) {
                continue;
            }
            seen.add(resolved.address);
            candidates.push(resolved);
        }
    }
    if (candidates.length === 0) {
        const cause: unknown = preferredError ?? alternateError ?? new Error("DNS lookup returned no addresses");
        throw new DnsResolutionError(host, { cause: asError(cause) });
    }
    return candidates;
}

/**
 * Resolve a host to a concrete address using the injected DNS resolver.
 *
 * This is the single-address DNS entry point (kept for callers that want
 * one address); the connect job uses {@link resolveHostCandidates} instead
 * so a failed or unreachable first candidate can fall back within the
 * family and across families.
 *
 * @param host - DNS name (e.g. `"example.com"`) or IP literal to resolve.
 * @param ipv6 - Prefer IPv6 addresses when `true`, IPv4 otherwise.
 * @param dns - Injectable DNS resolver (defaults to Node's `dns.lookup` when injected by browsersmith).
 * @returns A promise that resolves with the {@link ResolvedAddress}.
 * @throws {DnsResolutionError} If the lookup fails.
 *
 * @example
 * ```ts
 * // With injected resolver:
 * const { address, family } = await resolveHost("example.com", false, dnsResolver);
 * ```
 *
 * @since 0.1.0
 */
export function resolveHost(
    host: string,
    ipv6: boolean,
    dns: DnsResolver,
): Promise<ResolvedAddress> {
    // An IP literal IS the answer — dial it, never resolve it (#67).
    const literal = parseIpLiteralAddress(host);
    if (literal !== undefined) {
        return Promise.resolve(literal);
    }
    const family = ipv6 ? 6 : 4;
    return dns.lookup(host, family).then(
        (addresses) => {
            const first = addresses[0];
            if (!first) {
                throw new DnsResolutionError(host, { cause: new Error("DNS lookup returned no addresses") });
            }
            // `||` (not `??`) is intentional: a lookup reporting `0` means
            // "unknown family" and must fall back to the family we requested.
            const fam = (first.family || family) as ResolvedAddress["family"];
            return { address: first.address, family: fam };
        },
        (err) => {
            // Wrap the underlying DNS error in a typed DnsResolutionError.
            throw new DnsResolutionError(host, { cause: err instanceof Error ? err : new Error(String(err)) });
        },
    );
}

/**
 * Resolve a host to EVERY address of BOTH families, ordered preferred
 * family first with the resolver's own order preserved inside each family.
 *
 * Chrome's connect job resolves the host FULLY before dialing (one
 * `AF_UNSPEC` lookup with the system resolver); this function mirrors that
 * with a single `DnsResolver.lookupAll` call when the resolver provides one
 * (contracts 0.2.9's optional dual-family lookup), and falls back to two
 * per-family `lookup` calls awaited together otherwise. A family whose
 * lookup fails or returns nothing is simply absent; only when BOTH families
 * are unavailable is a {@link DnsResolutionError} thrown (surfacing the
 * preferred family's error).
 *
 * @param host - DNS name (e.g. `"example.com"`) or IP literal to resolve.
 * @param ipv6 - Prefer IPv6 addresses when `true`, IPv4 otherwise (ordering only).
 * @param dns - Injectable DNS resolver.
 * @returns A promise resolving with at least one candidate address.
 * @throws {DnsResolutionError} If neither family resolves.
 *
 * @since 0.2.12
 */
export async function resolveHostCandidates(
    host: string,
    ipv6: boolean,
    dns: DnsResolver,
): Promise<ResolvedAddress[]> {
    // An IP literal IS the answer — one candidate, dialled directly, the
    // resolver never consulted (#67).
    const literal = parseIpLiteralAddress(host);
    if (literal !== undefined) {
        return [literal];
    }
    const preferred: 4 | 6 = ipv6 ? 6 : 4;
    const alternate: 4 | 6 = ipv6 ? 4 : 6;

    if (dns.lookupAll) {
        // One dual-family lookup — the "resolve the host fully" path. The
        // resolver's own order is preserved inside each family bucket.
        const all = await dns.lookupAll(host).catch((err: unknown) => {
            throw new DnsResolutionError(host, { cause: asError(err) });
        });
        const preferredList: ResolvedAddress[] = [];
        const alternateList: ResolvedAddress[] = [];
        for (const entry of all) {
            const resolved = normalizeAddress(entry);
            if (resolved.family === preferred) {
                preferredList.push(resolved);
            } else {
                alternateList.push(resolved);
            }
        }
        return finishCandidates(preferredList, alternateList, host);
    }

    // The resolver cannot enumerate both families in one call: two
    // per-family lookups, awaited together (allSettled so one family's
    // failure never fails the resolution on its own).
    const [preferredSettled, alternateSettled] = await Promise.allSettled([
        dns.lookup(host, preferred),
        dns.lookup(host, alternate),
    ]);

    const preferredList: ResolvedAddress[] =
        preferredSettled.status === "fulfilled"
            ? preferredSettled.value.map((entry) => normalizeAddress(entry, preferred))
            : [];
    const alternateList: ResolvedAddress[] =
        alternateSettled.status === "fulfilled"
            ? alternateSettled.value.map((entry) => normalizeAddress(entry, alternate))
            : [];

    return finishCandidates(
        preferredList,
        alternateList,
        host,
        preferredSettled.status === "rejected" ? preferredSettled.reason : undefined,
        alternateSettled.status === "rejected" ? alternateSettled.reason : undefined,
    );
}
