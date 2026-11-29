/**
 * IP-literal detection for @browsercore/transport.
 *
 * A literal host is an ADDRESS, not a name: Chrome dials it directly and
 * never asks the resolver (the WHATWG URL parser hands the host over in
 * canonical form — `http://0x7f.1/` and `http://2130706433/` arrive here
 * already rewritten to dotted decimal, and zone ids are rejected by the URL
 * parser outright — and IPv6 hosts keep the URL's bracket syntax, `[::1]`,
 * where the brackets are syntax, not part of the address). The parser answers
 * the one question the connect path needs — "is this an address, and which
 * family" — and returns the DIALABLE bare form with the bracket wrapper
 * stripped.
 *
 * The IPv6 half is the faithful port of Chromium's parser (the same code the
 * tls package's host classification ports: url/url_canon_ip.{h,cc} —
 * DoParseIPv6 + CheckIPv6ComponentsSize + DoIPv6AddressToNumber at tag
 * 140.0.7339.207): "::" compression at most once spanning
 * max(2, 16 − n) bytes, 1-4 hex-digit groups, at most 8 groups, and one
 * embedded dotted-quad IPv4 tail that terminates the address, occupies
 * exactly two groups and must be exactly four decimal parts without a
 * terminal dot. The tests carry the same vector table as the tls port.
 *
 * DISPOSITION (deliberate divergence from the canonicalizer, documented
 * contract): only CANONICAL spellings classify as literals here. The
 * composition root passes WHATWG-canonical hosts, so this only affects
 * direct callers of the transport API:
 *   - a non-canonical IPv4 spelling ("0x7f.1", "010.0.0.1", "127.1",
 *     "127.0.0.1.") is NOT a literal — it stays on the resolver path, where
 *     the injected resolver (getaddrinfo accepts the literal spellings)
 *     answers or fails with the typed DNS error;
 *   - an IP-like but INVALID host ("1:2:3:4:5:6::1.2.3.4", "[::1]x", a
 *     zone id) is NOT dialled — it also stays on the resolver path, which
 *     fails it with a typed error (Chrome marks such URLs BROKEN at URL
 *     level and never connects; dial-first would be worse, not better).
 */

/** A dialable literal: the bare address (brackets stripped) and its family. */
export interface IpLiteralAddress {
    /** The bare literal, ready for `Net.connect` (`::1`, `127.0.0.1`). */
    readonly address: string;
    /** Address family: 4 for IPv4, 6 for IPv6. */
    readonly family: 4 | 6;
}

/**
 * Parse `host` as a CANONICAL IP literal; `undefined` when it is a DNS name,
 * a non-canonical spelling, or an IP-like but invalid string — all of which
 * stay on the resolver path (see the module comment). Accepts the bracketed
 * IPv6 form (`[::1]` — the WHATWG hostname) and the bare forms (`::1`,
 * `127.0.0.1`); the returned address is always BARE.
 */
export function parseIpLiteralAddress(host: string): IpLiteralAddress | undefined {
    if (host.startsWith("[") && host.endsWith("]") && host.length >= 2) {
        const inner = host.slice(1, -1);
        // The brackets are IPv6 syntax only — `[1.2.3.4]` is invalid host
        // syntax (Chrome: BROKEN), not a dialable literal.
        return inner.includes(":") && ipv6LiteralValid(inner) ? { address: inner, family: 6 } : undefined;
    }
    if (host.includes(":")) {
        return ipv6LiteralValid(host) ? { address: host, family: 6 } : undefined;
    }
    return parseIpv4(host) ? { address: host, family: 4 } : undefined;
}

/** Strict dotted-quad IPv4 (exactly four decimal parts, no leading zeros, each octet 0-255). */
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
 * The faithful validity port of Chromium's IPv6 parser
 * (url/url_canon_ip.h): DoParseIPv6 (hex components ≤8, ≤4 digits each; at
 * most one "::"; an IPv4 tail can only terminate the address) +
 * CheckIPv6ComponentsSize (the counts must add up to exactly 128 bits, the
 * contraction spanning max(2, 16 − n) bytes) + the fill pass (which runs the
 * four-decimal-parts/no-terminal-dot rule on the embedded tail). The host is
 * bracket-wrapped first, exactly as internal::ParseIPLiteralToBytes does
 * (net/base/ip_address.h:124-153 — url::IPv6AddressToNumber requires the
 * bracket pair).
 */
function ipv6LiteralValid(host: string): boolean {
    return ipv6AddressToNumber(`[${host}]`) !== null;
}

/** The port's outcome: 16 network-order bytes, or null (not a valid IPv6 literal). */
type Ip6Address = { readonly bytes: Uint8Array } | null;

/** IsHexChar / IsIPv4Char from url_canon_internal.h's SharedCharTypes. */
function isHexChar(ch: string): boolean {
    const code = ch.codePointAt(0) ?? 0;
    return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}
function isIPv4Char(ch: string): boolean {
    return (ch >= "0" && ch <= "9") || ch === ".";
}

/** DoParseIPv6: hex components (≤8, ≤4 digits each), at most one "::", an IPv4 tail only at the end. */
function parseIpv6(text: string): { hexComponents: string[]; indexOfContraction: number; ipv4Component: string | null } | null {
    if (text.length === 0) {
        return null;
    }
    const begin = 0;
    const end = text.length;
    const hexComponents: string[] = [];
    let indexOfContraction = -1;
    let ipv4Component: string | null = null;
    let curComponentBegin = begin;
    for (let i = begin; ; i++) {
        // spec[end] is NUL in the oracle — never a colon.
        const isColon = i < end && text[i] === ":";
        const isContraction = isColon && i < end - 1 && text[i + 1] === ":";
        if (isColon || i === end) {
            const componentLen = i - curComponentBegin;
            // A component should not have more than 4 hex digits.
            if (componentLen > 4) {
                return null;
            }
            // Don't allow empty components — except a contraction at the
            // beginning of the input, or at the end when the contraction
            // directly follows the hex components.
            if (componentLen === 0 && !((isContraction && i === begin) || (i === end && indexOfContraction === hexComponents.length))) {
                return null;
            }
            if (componentLen > 0) {
                // Can't have more than 8 components.
                if (hexComponents.length >= 8) {
                    return null;
                }
                hexComponents.push(text.slice(curComponentBegin, i));
            }
        }
        if (i === end) {
            break;
        }
        if (isContraction) {
            // There can be at most one contraction in the literal.
            if (indexOfContraction !== -1) {
                return null;
            }
            indexOfContraction = hexComponents.length;
            i++; // Consume the colon we peeked.
        }
        if (isColon) {
            curComponentBegin = i + 1;
        } else {
            if ((text.codePointAt(i) ?? 0) >= 0x80) {
                return null; // Not ASCII.
            }
            const ch = text[i] ?? "";
            if (!isHexChar(ch)) {
                // An IPv4 address can only appear at the end — assume the rest
                // of the string is the embedded IPv4 component.
                if (isIPv4Char(ch)) {
                    ipv4Component = text.slice(curComponentBegin, end);
                    break;
                }
                return null;
            }
        }
    }
    return { hexComponents, indexOfContraction, ipv4Component };
}

/** CheckIPv6ComponentsSize: exactly 128 bits; the contraction spans max(2, 16 − without) bytes. */
function checkIpv6ComponentsSize(hexCount: number, hasIpv4: boolean, hasContraction: boolean): number | null {
    let bytesWithoutContraction = hexCount * 2;
    if (hasIpv4) {
        bytesWithoutContraction += 4;
    }
    let contractionBytes = 0;
    if (hasContraction) {
        contractionBytes = 16 - bytesWithoutContraction;
        if (contractionBytes < 2) {
            contractionBytes = 2;
        }
    }
    return bytesWithoutContraction + contractionBytes === 16 ? contractionBytes : null;
}

/**
 * DoIPv6AddressToNumber: bracket-bound parse, size check, then the fill pass
 * — hex groups in order, zero bytes for the contraction, and (when present)
 * the embedded dotted-quad tail, which must be exactly four decimal parts
 * with no terminal dot (the URL standard's embedded-IPv4 rule).
 */
function ipv6AddressToNumber(spec: string): Ip6Address {
    // Make sure the component is bounded by '[' and ']'.
    if (spec.length === 0 || spec[0] !== "[" || spec.at(-1) !== "]") {
        return null;
    }
    const parsed = parseIpv6(spec.slice(1, -1));
    if (parsed === null) {
        return null;
    }
    const contractionBytes = checkIpv6ComponentsSize(
        parsed.hexComponents.length,
        parsed.ipv4Component !== null,
        parsed.indexOfContraction !== -1,
    );
    if (contractionBytes === null) {
        return null;
    }
    // The fill pass doubles as the embedded-tail validator: the IPv4 tail is
    // parsed through the strict dotted-quad rules and must occupy exactly the
    // last two groups.
    const address = new Uint8Array(16);
    let cursor = 0;
    for (let i = 0; i <= parsed.hexComponents.length; i++) {
        // Append the contraction if it appears before this component.
        if (i === parsed.indexOfContraction) {
            for (let j = 0; j < contractionBytes; j++) {
                address[cursor++] = 0;
            }
        }
        if (i !== parsed.hexComponents.length) {
            const value = Number.parseInt(parsed.hexComponents[i] ?? "", 16);
            address[cursor++] = (value & 0xff00) >> 8;
            address[cursor++] = value & 0xff;
        }
    }
    if (parsed.ipv4Component !== null) {
        // "The URL standard requires the embedded IPv4 address to be
        // concisely composed of 4 parts and disallows terminal dots."
        const trailingDot = parsed.ipv4Component.endsWith(".");
        if (trailingDot || !parseIpv4(parsed.ipv4Component.replace(/\.$/u, ""))) {
            return null;
        }
        address.set([0, 0], cursor); // the tail occupies the last two groups
    }
    return { bytes: address };
}
