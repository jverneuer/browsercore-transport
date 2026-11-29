/**
 * IP-literal detection for @browsercore/transport.
 *
 * A literal host is an ADDRESS, not a NAME: Chrome dials it directly and
 * never asks the resolver (the WHATWG URL parser hands the host over in
 * canonical form — `http://0x7f.1/` and `http://2130706433/` arrive here
 * already rewritten to dotted decimal — and IPv6 hosts keep the URL's
 * bracket syntax, `[::1]`, where the brackets are syntax, not part of the
 * address). The parser answers the one question the connect path needs —
 * "is this an address, and which family" — and returns the DIALABLE bare
 * form with the bracket wrapper stripped.
 *
 * Detection is deliberately strict: a host that is not a valid literal is a
 * DNS name and stays on the resolver path. ("Almost an IP" input —
 * Chromium's BROKEN canonicalization class, e.g. `[::1]x` or a four-octet
 * overflow — is a name-resolution failure in Chrome, never a dialled
 * socket.)
 */

/** A dialable literal: the bare address (brackets stripped) and its family. */
export interface IpLiteralAddress {
    /** The bare literal, ready for `Net.connect` (`::1`, `127.0.0.1`). */
    readonly address: string;
    /** Address family: 4 for IPv4, 6 for IPv6. */
    readonly family: 4 | 6;
}

/**
 * Parse `host` as an IP literal; `undefined` when it is a DNS name (or a
 * malformed "almost an IP" string, which must not be dialled). Accepts the
 * bracketed IPv6 form (`[::1]` — the WHATWG hostname) and the bare forms
 * (`::1`, `127.0.0.1`); the returned address is always BARE.
 *
 * IPv4: strict dotted-quad (four decimal octets 0-255, no leading zeros —
 * the URL parser has already normalized the exotic forms). IPv6: `::`
 * compression at most once (absorbing at least one group, so an
 * eight-group address cannot carry a `::`), 1-4 hex-digit groups, and one
 * embedded dotted-quad IPv4 tail replacing the last two groups
 * (`::ffff:192.0.2.9`), compressed or not.
 */
export function parseIpLiteralAddress(host: string): IpLiteralAddress | undefined {
    if (host.startsWith("[") && host.endsWith("]") && host.length >= 2) {
        const inner = host.slice(1, -1);
        // The brackets are IPv6 syntax only — `[1.2.3.4]` is not a literal.
        return inner.includes(":") && parseIpv6(inner) ? { address: inner, family: 6 } : undefined;
    }
    if (host.includes(":")) {
        return parseIpv6(host) ? { address: host, family: 6 } : undefined;
    }
    return parseIpv4(host) ? { address: host, family: 4 } : undefined;
}

/** Strict dotted-quad IPv4 (no leading zeros, each octet 0-255). */
function parseIpv4(host: string): boolean {
    const parts = host.split(".");
    if (parts.length !== 4) {
        return false;
    }
    for (const part of parts) {
        if (!/^[0-9]+$/u.test(part) || (part.length > 1 && part[0] === "0")) {
            return false;
        }
        if (Number(part) > 255) {
            return false;
        }
    }
    return true;
}

/**
 * IPv6 textual form (RFC 4291 §2.2): `::` compression at most once, 1-4 hex
 * digit groups, one optional embedded dotted-quad IPv4 tail replacing the
 * last two groups. Validity only — the address is dialled as written.
 */
function parseIpv6(host: string): boolean {
    const doubleColon = host.indexOf("::");
    if (doubleColon !== -1 && host.includes("::", doubleColon + 1)) {
        // At most one "::" — a second occurrence is invalid.
        return false;
    }
    const head = doubleColon === -1 ? host : host.slice(0, doubleColon);
    const tail = doubleColon === -1 ? "" : host.slice(doubleColon + 2);
    const headGroups = head.length === 0 ? [] : head.split(":");
    const tailGroups = tail.length === 0 ? [] : tail.split(":");
    // An IPv4 tail is the LAST group of either side, dotted-quad shaped, and
    // replaces exactly two hex groups.
    let ipv4Groups = 0;
    const lastTail = tailGroups.at(-1);
    if (lastTail !== undefined && lastTail.includes(".")) {
        if (!parseIpv4(lastTail)) {
            return false;
        }
        ipv4Groups = 2;
        tailGroups.pop();
    } else {
        const lastHead = headGroups.at(-1);
        if (lastHead !== undefined && lastHead.includes(".")) {
            if (!parseIpv4(lastHead)) {
                return false;
            }
            ipv4Groups = 2;
            headGroups.pop();
        }
    }
    for (const group of [...headGroups, ...tailGroups]) {
        if (!/^[0-9a-fA-F]{1,4}$/u.test(group)) {
            return false;
        }
    }
    const total = headGroups.length + tailGroups.length + ipv4Groups;
    if (doubleColon !== -1) {
        // "::" absorbs the missing groups — at least one, so an eight-group
        // address cannot carry a compression, and the bare "::" (all zeros)
        // is valid.
        return total <= 7;
    }
    return total === 8;
}
