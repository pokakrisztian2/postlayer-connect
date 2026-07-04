import { UpstreamError, ConfigMissingError } from "../lib/errors.js";

/**
 * Shared helpers for connectors. Thin, honest wrappers over the global `fetch`
 * (Node 18+) — every call is real; a non-2xx throws UpstreamError with the
 * platform name + a truncated body so failures are debuggable and never
 * silently swallowed.
 */

type Body = string | ArrayBuffer | Uint8Array;

export interface HttpOptions {
  method?: string;
  headers?: Record<string, string>;
  /** JSON body (sets content-type + stringifies). */
  json?: unknown;
  /** Raw body (form-urlencoded string, bytes, etc.). */
  body?: Body;
  query?: Record<string, string | number | undefined>;
}

function buildUrl(url: string, query?: HttpOptions["query"]): string {
  if (!query) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined) u.searchParams.set(k, String(v));
  }
  return u.toString();
}

/** Perform an HTTP call and parse JSON. Throws UpstreamError on non-2xx. */
export async function http<T = unknown>(platform: string, url: string, opts: HttpOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  let body: string | ArrayBuffer | Uint8Array | undefined = opts.body;
  if (opts.json !== undefined) {
    headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
    body = JSON.stringify(opts.json);
  }
  let res: Response;
  try {
    res = await fetch(buildUrl(url, opts.query), { method: opts.method ?? "GET", headers, body });
  } catch (e) {
    throw new UpstreamError(platform, `network error: ${String(e)}`);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new UpstreamError(platform, `${opts.method ?? "GET"} ${new URL(url).pathname} -> ${res.status}`, res.status, text.slice(0, 600));
  }
  if (!text) return undefined as T;
  const ctype = res.headers.get("content-type") ?? "";
  if (ctype.includes("application/json") || text.startsWith("{") || text.startsWith("[")) {
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }
  return text as unknown as T;
}

/** Like http() but also returns response headers (some APIs return the id in a header). */
export async function httpRaw(platform: string, url: string, opts: HttpOptions = {}): Promise<{ status: number; headers: Headers; text: string }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  let body: string | ArrayBuffer | Uint8Array | undefined = opts.body;
  if (opts.json !== undefined) {
    headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
    body = JSON.stringify(opts.json);
  }
  let res: Response;
  try {
    res = await fetch(buildUrl(url, opts.query), { method: opts.method ?? "GET", headers, body });
  } catch (e) {
    throw new UpstreamError(platform, `network error: ${String(e)}`);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new UpstreamError(platform, `${opts.method ?? "GET"} ${new URL(url).pathname} -> ${res.status}`, res.status, text.slice(0, 600));
  }
  return { status: res.status, headers: res.headers, text };
}

/** Require an env credential or throw a typed 503 (never a fake success). */
export function requireCred(value: string | undefined, name: string, consoleHint: string): string {
  if (!value) throw new ConfigMissingError(name, consoleHint);
  return value;
}

/** Form-urlencode a flat record. */
export function formEncode(data: Record<string, string>): string {
  return Object.entries(data)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

/** Convert plain text -> the minimal HTML LinkedIn/Threads-style editors accept. */
export function textToHtml(text: string): string {
  if (/<\w+[^>]*>/.test(text)) return text;
  return text
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, "<br/>")}</p>`)
    .join("");
}

/** Convert HTML -> plain text (for platforms that only take plain text). */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>(?=)/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
