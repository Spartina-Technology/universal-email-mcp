/**
 * Trusted-network identification for the admin console.
 *
 * When CONSOLE_TRUSTED_IPS is configured (comma-separated exact IPs and IPv4
 * CIDR ranges), requests originating from those addresses may obtain a
 * console session without re-entering the password — the Owner's intranet
 * convenience path. The public internet path ALWAYS requires the full
 * username + password login because the list is empty by default.
 *
 * Security notes:
 *  - The list is empty unless an operator explicitly configures it; unset
 *    means "no trusted network, password login everywhere".
 *  - The client IP comes from Vercel's platform-controlled
 *    x-forwarded-for / x-real-ip headers, which clients cannot spoof.
 *  - Only IPv4 CIDR ranges are supported; IPv6 entries must be exact.
 */

export interface TrustedIpList {
  exact: Set<string>;
  cidrs: Array<{ network: bigint; prefix: number }>;
}

function ipv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

function normalizeIp(ip: string): string {
  // ::ffff:a.b.c.d → a.b.c.d so IPv4-mapped IPv6 clients compare cleanly.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip.trim());
  return mapped !== null ? mapped[1]!.toLowerCase() : ip.trim().toLowerCase();
}

export function parseTrustedIpList(raw: string | undefined | null): string[] {
  if (raw === undefined || raw === null) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .filter((entry) => {
      if (entry.includes('/')) {
        const slash = entry.indexOf('/');
        const ipPart = entry.slice(0, slash);
        const prefixPart = entry.slice(slash + 1);
        return ipv4ToBigInt(ipPart) !== null && /^\d{1,2}$/.test(prefixPart) && Number(prefixPart) <= 32;
      }
      return ipv4ToBigInt(entry) !== null || entry.includes(':');
    });
}

export function buildTrustedIpIndex(list: string[]): TrustedIpList {
  const exact = new Set<string>();
  const cidrs: Array<{ network: bigint; prefix: number }> = [];
  for (const entry of list) {
    if (entry.includes('/')) {
      const slash = entry.indexOf('/');
      const network = ipv4ToBigInt(entry.slice(0, slash));
      const prefix = Number(entry.slice(slash + 1));
      if (network !== null) cidrs.push({ network, prefix });
    } else {
      exact.add(normalizeIp(entry));
    }
  }
  return { exact, cidrs };
}

export function isTrustedClientIp(clientIp: string | null, list: string[] | TrustedIpList | undefined): boolean {
  if (clientIp === null || clientIp.length === 0) return false;
  if (list === undefined) return false;
  const entries = Array.isArray(list) ? list : [];
  if (!Array.isArray(list) && list.exact.size === 0 && list.cidrs.length === 0) return false;
  if (Array.isArray(list) && entries.length === 0) return false;
  const index = Array.isArray(list) ? buildTrustedIpIndex(list) : list;
  const normalized = normalizeIp(clientIp);
  if (index.exact.has(normalized)) return true;
  const ipv4 = ipv4ToBigInt(normalized);
  if (ipv4 === null) return false;
  for (const { network, prefix } of index.cidrs) {
    const mask = prefix === 0 ? 0n : (~0n << BigInt(32 - prefix)) & 0xffffffffn;
    if ((ipv4 & mask) === (network & mask)) return true;
  }
  return false;
}

/** First real client hop from proxy headers (Vercel sets these; not client-spoofable). */
export function clientIpFromHeaders(
  headers: Record<string, string | string[] | undefined> | Headers,
): string | null {
  const get = (name: string): string | undefined => {
    if (typeof (headers as Headers).get === 'function') {
      const value = (headers as Headers).get(name);
      return value ?? undefined;
    }
    const value = (headers as Record<string, unknown>)[name];
    if (Array.isArray(value)) return value[0];
    return typeof value === 'string' ? value : undefined;
  };
  const forwarded = get('x-forwarded-for');
  if (forwarded !== undefined) {
    const first = forwarded.split(',')[0]?.trim();
    if (first !== undefined && first.length > 0) return first;
  }
  const real = get('x-real-ip')?.trim();
  return real !== undefined && real.length > 0 ? real : null;
}
