/**
 * SSRF guard for HTTP tools: resolve host, reject private/loopback/link-local/ULA,
 * pin the connect to a vetted IP (hostname kept for SNI/TLS), re-validate redirects.
 * Operator opt-out: LICH_ALLOW_PRIVATE_URLS=1.
 */
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { IncomingMessage } from "node:http";
import type { LookupFunction } from "node:net";

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Credential-bearing request headers. Dropped when a redirect changes origin. */
const CROSS_ORIGIN_HEADER = /authorization|cookie|api[-_]?key|secret|token|password|credential/i;
/** Statuses whose `Response` must have a null body, or the constructor throws. */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** Optional fetch override for tests; otherwise uses pinned http(s).request. */
let fetch_override: typeof fetch | undefined;

/** Replace the fetch used by safe_fetch (test seam). */
export function set_url_guard_fetch(impl: typeof fetch): void {
  fetch_override = impl;
}

/** Clear the fetch override (test seam teardown). */
export function reset_url_guard_fetch(): void {
  fetch_override = undefined;
}

/** True when private-URL opt-out is active for local dev. */
export function private_urls_allowed(): boolean {
  return process.env["LICH_ALLOW_PRIVATE_URLS"] === "1";
}

/** Classify an IPv4 literal as blocked (loopback/link-local/private/CGNAT). */
function is_blocked_ipv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => Number.isFinite(n) === false)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  return a >= 224;
}

/** Eight hextets, or undefined when the literal is not a plain IPv6 address. */
function ipv6_hextets(address: string): number[] | undefined {
  const halves = address.toLowerCase().split("::");
  if (halves.length > 2) {
    return undefined;
  }
  const head = parse_ipv6_side(halves[0] ?? "");
  if (head === undefined) {
    return undefined;
  }
  if (halves.length === 1) {
    return head.length === 8 ? head : undefined;
  }
  const tail = parse_ipv6_side(halves[1] ?? "");
  if (tail === undefined) {
    return undefined;
  }
  const missing = 8 - head.length - tail.length;
  if (missing < 1) {
    return undefined;
  }
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
}

/** One side of a `::` split. A dotted IPv4 tail becomes the last two hextets. */
function parse_ipv6_side(side: string): number[] | undefined {
  if (side.length === 0) {
    return [];
  }
  const bits = side.split(":");
  const hextets: number[] = [];
  for (let index = 0; index < bits.length; index += 1) {
    const bit = bits[index] ?? "";
    if (bit.includes(".") === true) {
      const dotted = dotted_hextets(bit);
      if (dotted === undefined || index !== bits.length - 1) {
        return undefined;
      }
      hextets.push(dotted[0], dotted[1]);
      continue;
    }
    if (bit.length === 0 || bit.length > 4 || /^[0-9a-f]+$/.test(bit) === false) {
      return undefined;
    }
    hextets.push(Number.parseInt(bit, 16));
  }
  return hextets;
}

function dotted_hextets(text: string): [number, number] | undefined {
  const octets = text.split(".").map((part) => Number(part));
  if (octets.length !== 4 || octets.some((n) => Number.isInteger(n) === false || n < 0 || n > 255) === true) {
    return undefined;
  }
  const [a, b, c, d] = octets as [number, number, number, number];
  return [(a << 8) | b, (c << 8) | d];
}

function ipv4_from_hextets(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * IPv4 carried inside a transition address, if this literal is one.
 * Mapped (`::ffff:0:0/96`), translated (`::ffff:0:0:0/96`), NAT64
 * (`64:ff9b::/96`), and 6to4 (`2002::/16`).
 */
function embedded_ipv4(hextets: readonly number[]): string | undefined {
  const mapped = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0xffff;
  const translated = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0xffff && hextets[5] === 0;
  const nat64 = hextets[0] === 0x64 && hextets[1] === 0xff9b && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0;
  if (mapped === true || translated === true || nat64 === true) {
    return ipv4_from_hextets(hextets[6] ?? 0, hextets[7] ?? 0);
  }
  if (hextets[0] === 0x2002) {
    return ipv4_from_hextets(hextets[1] ?? 0, hextets[2] ?? 0);
  }
  return undefined;
}

/** Classify an IPv6 literal as blocked (loopback/link-local/ULA/embedded private IPv4). */
function is_blocked_ipv6(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::" || normalized === "::1") {
    return true;
  }
  const hextets = ipv6_hextets(normalized);
  if (hextets === undefined || hextets.slice(0, 6).every((part) => part === 0) === true) {
    return true;
  }
  // Local-use NAT64 (`64:ff9b:1::/48`, RFC 8215) is never a public address, and
  // where it embeds the IPv4 depends on the operator's prefix length.
  if (hextets[0] === 0x64 && hextets[1] === 0xff9b && hextets[2] === 1) {
    return true;
  }
  const embedded = embedded_ipv4(hextets);
  if (embedded !== undefined) {
    return is_blocked_ipv4(embedded);
  }
  const head = hextets[0] ?? 0;
  if ((head & 0xffc0) === 0xfe80) {
    return true;
  }
  if ((head & 0xfe00) === 0xfc00) {
    return true;
  }
  return false;
}

/** True for loopback, link-local, private, ULA, and other non-public addresses. */
export function is_blocked_ip(address: string): boolean {
  if (net.isIPv4(address) === true) {
    return is_blocked_ipv4(address);
  }
  if (net.isIPv6(address) === true) {
    return is_blocked_ipv6(address);
  }
  return true;
}

/** Reject non-http(s) URLs (shared with fetch_url.valid_http_url messaging). */
export function parse_http_url(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`invalid_url: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`invalid_url: unsupported protocol ${parsed.protocol}`);
  }
  return parsed;
}

/** Strip IPv6 brackets Node may leave on URL.hostname. */
function normalize_hostname(hostname: string): string {
  if (hostname.startsWith("[") === true && hostname.endsWith("]") === true) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

/** Resolve hostname to a public IP, or throw blocked_url. */
export async function resolve_public_ip(raw_hostname: string): Promise<string> {
  const hostname = normalize_hostname(raw_hostname);
  if (private_urls_allowed() === true) {
    if (net.isIP(hostname) !== 0) {
      return hostname;
    }
    const hit = await dns.lookup(hostname);
    return hit.address;
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new Error(`blocked_url: ${hostname}`);
  }
  if (net.isIP(hostname) !== 0) {
    if (is_blocked_ip(hostname) === true) {
      throw new Error(`blocked_url: ${hostname}`);
    }
    return hostname;
  }
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (records.length === 0) {
    throw new Error(`blocked_url: ${hostname}`);
  }
  for (const record of records) {
    if (is_blocked_ip(record.address) === true) {
      throw new Error(`blocked_url: ${hostname}`);
    }
  }
  return records[0]?.address ?? hostname;
}

/** Lookup that always returns the already-vetted address (IPv4 or IPv6). */
function pinned_lookup(ip: string): LookupFunction {
  const family = net.isIPv6(ip) === true ? 6 : 4;
  return ((_hostname, options, callback) => {
    const cb = typeof options === "function" ? options : callback;
    const opts = typeof options === "function" ? undefined : options;
    if (typeof cb !== "function") {
      return;
    }
    if (opts !== undefined && opts.all === true) {
      cb(null, [{ address: ip, family }]);
      return;
    }
    cb(null, ip, family);
  }) as LookupFunction;
}

/** Flatten RequestInit headers into a plain object for http.request. */
function request_headers(init: RequestInit | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}

/** Body bytes for http.request; strings and Uint8Array only (tool callers). */
function request_body(init: RequestInit | undefined): string | Uint8Array | undefined {
  const body = init?.body;
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === "string" || body instanceof Uint8Array) {
    return body;
  }
  throw new Error("blocked_url: unsupported_body");
}

function incoming_headers(incoming: IncomingMessage): Headers {
  const response_headers = new Headers();
  for (const [key, value] of Object.entries(incoming.headers)) {
    if (typeof value === "string") {
      response_headers.set(key, value);
    } else if (Array.isArray(value) === true) {
      for (const part of value) {
        response_headers.append(key, part);
      }
    }
  }
  return response_headers;
}

/**
 * Stream the socket instead of buffering until `end`. Callers that stop early
 * (the byte clamp, a redirect) cancel this and the download stops with them.
 */
function stream_response_body(incoming: IncomingMessage): ReadableStream<Uint8Array> {
  let stopped = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      incoming.on("data", (chunk: Buffer) => {
        if (stopped === true) {
          return;
        }
        controller.enqueue(new Uint8Array(chunk));
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          incoming.pause();
        }
      });
      incoming.on("end", () => {
        if (stopped === true) {
          return;
        }
        stopped = true;
        controller.close();
      });
      incoming.on("error", (error: Error) => {
        if (stopped === true) {
          return;
        }
        stopped = true;
        controller.error(error);
      });
    },
    pull() {
      if (stopped === false) {
        incoming.resume();
      }
    },
    cancel() {
      stopped = true;
      incoming.destroy();
    },
  });
}

/**
 * Connect with hostname kept for SNI/Host, but DNS forced to the vetted IP.
 * Does not follow redirects (caller handles Location). Resolves on headers so
 * a huge or unfinished body cannot fill memory before the caller reads it.
 */
function pinned_http_fetch(url: URL, ip: string, init: RequestInit): Promise<Response> {
  const lib = url.protocol === "https:" ? https : http;
  const method = (init.method ?? "GET").toUpperCase();
  const headers = request_headers(init);
  const body = request_body(init);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error): void => {
      if (settled === true) {
        return;
      }
      settled = true;
      reject(error);
    };
    const succeed = (response: Response): void => {
      if (settled === true) {
        return;
      }
      settled = true;
      resolve(response);
    };
    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port.length > 0 ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        lookup: pinned_lookup(ip),
      },
      (incoming) => {
        const status = incoming.statusCode ?? 0;
        // This runs in a socket callback: a throw here is an uncaught exception
        // that exits the process, so a status Response refuses must reject.
        try {
          const body_stream = NULL_BODY_STATUSES.has(status) === true ? null : stream_response_body(incoming);
          succeed(new Response(body_stream, { status, headers: incoming_headers(incoming) }));
          if (body_stream === null) {
            incoming.resume();
          }
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
          incoming.destroy();
        }
      },
    );
    req.on("error", fail);
    const signal = init.signal;
    if (signal !== undefined && signal !== null) {
      if (signal.aborted === true) {
        req.destroy(new Error("aborted"));
        return;
      }
      signal.addEventListener("abort", () => {
        req.destroy(new Error("aborted"));
      }, { once: true });
    }
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

/** Copy of `headers` without credentials, so a cross-origin hop cannot receive them. */
function drop_cross_origin_headers(headers: RequestInit["headers"]): Headers {
  const kept = new Headers(headers);
  for (const name of [...kept.keys()]) {
    if (CROSS_ORIGIN_HEADER.test(name) === true) {
      kept.delete(name);
    }
  }
  return kept;
}

function redirect_target(current: URL, response: Response): URL | undefined {
  if (REDIRECT_STATUSES.has(response.status) === false) {
    return undefined;
  }
  const location = response.headers.get("location");
  if (location === null || location.length === 0) {
    return undefined;
  }
  return new URL(location, current);
}

/**
 * Fetch with SSRF checks: pin each hop to a public IP, redirect:"manual",
 * re-validate every Location. A hop that changes origin drops credential
 * headers (the body is already cleared). Opt out with LICH_ALLOW_PRIVATE_URLS=1.
 * HTTPS keeps the original hostname for TLS/SNI; the connect IP is pinned.
 */
export async function safe_fetch(raw_url: string, init?: RequestInit): Promise<Response> {
  let current = parse_http_url(raw_url);
  let request_init: RequestInit = { ...(init ?? {}), redirect: "manual" };
  for (let hop = 0; hop < MAX_REDIRECTS; hop += 1) {
    const ip = await resolve_public_ip(current.hostname);
    const response =
      fetch_override !== undefined
        ? await fetch_override(current.href, { ...request_init, redirect: "manual" })
        : await pinned_http_fetch(current, ip, request_init);
    const next = redirect_target(current, response);
    if (next === undefined) {
      return response;
    }
    const cross_origin = next.origin !== current.origin;
    // Drop the redirect body. Waiting for it would download a payload the
    // caller never sees, and a body that never ends would stall the next hop.
    await response.body?.cancel().catch(() => undefined);
    current = next;
    request_init = {
      ...request_init,
      method: "GET",
      body: undefined,
      ...(cross_origin === true ? { headers: drop_cross_origin_headers(request_init.headers) } : {}),
    };
  }
  throw new Error("blocked_url: too_many_redirects");
}
