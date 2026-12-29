// Shared loopback checks for local HTTP services (plugin server, MCP daemon).
// Builtins only: entries load this without native dependencies.

const LOOPBACK_HOSTNAMES: Record<string, true> = {
  "127.0.0.1": true,
  localhost: true,
  "::1": true,
  "[::1]": true,
};

/**
 * True when an HTTP `Host` header names a loopback address, with or without a
 * numeric port. Handles bracketed IPv6 (`[::1]:3001`) and a bare `::1`.
 *
 * Design: check a bare `::1` before the IPv4/hostname port strip — stripping
 * `:1` would leave `:` and reject loopback.
 */
export function hostIsLoopback(host: string | undefined): boolean {
  if (typeof host !== "string") return false;
  const value = host.trim().toLowerCase();
  if (!value) return false;
  if (value === "::1") return true;
  if (/^\[::1\](?::\d+)?$/.test(value)) return true;
  const withoutPort = value.replace(/:\d+$/, "");
  return withoutPort === "127.0.0.1" || withoutPort === "localhost";
}

/** No Origin means a native client (allowed); a present Origin must be loopback. */
export function originIsLoopback(origin: string | undefined): boolean {
  if (origin === undefined || origin === "") return true;
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return LOOPBACK_HOSTNAMES[url.hostname.toLowerCase()] === true;
  } catch {
    return false;
  }
}

/** Normalize an http(s) loopback URL to its origin, or null when it is not one. */
export function loopbackUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!hostIsLoopback(url.hostname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}
