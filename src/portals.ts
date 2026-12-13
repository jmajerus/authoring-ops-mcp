import type { PortalConfig, ServiceConfig } from "./config.js";

/**
 * What each Cloudflare MCP portal really exposes, read from Cloudflare's API with a read-only token, to compare
 * with what the suite config says it should. This server only reads: a portal is changed in the dashboard, or by
 * a command someone runs by hand.
 *
 * A portal's settings say, for each server it links, whether tools are hidden unless turned on (default_disabled)
 * and which tools are turned on or off (updated_tools). Which tools a server has comes from Cloudflare's own copy
 * of its list (synced about every two hours) when the API gives one, and from this server's listing otherwise.
 */

export type CloudflareGet = (path: string) => Promise<unknown>;
export type CloudflarePut = (path: string, body: unknown) => Promise<unknown>;
export type CloudflarePost = (path: string, body?: unknown) => Promise<unknown>;

/** A request Cloudflare refused or failed, with the result it gave anyway (a sync's server, say). */
export class CloudflareError extends Error {
  constructor(message: string, readonly result?: unknown) { super(message); }
}

/** A request to an account's API path (`/access/ai-controls/mcp/portals`), unwrapping Cloudflare's envelope.
 *  Errors say what Cloudflare said, never the token. */
function cloudflareRequest(account: string, token: string, method: "GET" | "PUT" | "POST", path: string, body?: unknown) {
  return (async () => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}${path}`, {
      method, signal: AbortSignal.timeout(method === "GET" ? 10_000 : method === "PUT" ? 30_000 : 90_000),
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let answer: { success?: boolean; result?: unknown; errors?: { message?: string }[] } | undefined;
    try { answer = await response.json() as typeof answer; } catch { /* reported below */ }
    if (!response.ok || !answer?.success) {
      // A failed sync is HTTP 200 with success false, its reason in the server it answers with.
      const details = isObject(answer?.result) && isObject(answer.result.error_details) ? answer.result.error_details : undefined;
      const why = answer?.errors?.[0]?.message ?? (details ? [str(details.cause), typeof details.status_code === "number" ? `upstream ${details.status_code}` : undefined].filter(Boolean).join(", ") : undefined);
      throw new CloudflareError(`Cloudflare: HTTP ${response.status}${why ? `, ${why}` : ""}`, answer?.result);
    }
    return answer.result;
  })();
}

export function cloudflareGet(account: string, token: string): CloudflareGet {
  return (path) => cloudflareRequest(account, token, "GET", path);
}

export function cloudflarePut(account: string, token: string): CloudflarePut {
  return (path, body) => cloudflareRequest(account, token, "PUT", path, body);
}

/** A POST, such as a server's sync, which answers once Cloudflare has listed the server again: given longer. */
export function cloudflarePost(account: string, token: string): CloudflarePost {
  return (path, body) => cloudflareRequest(account, token, "POST", path, body);
}

/** One configured portal, as Cloudflare has it. */
export interface PortalExposure {
  name: string;
  hostname: string;
  /** Whether Cloudflare has a portal with that hostname. */
  found: boolean;
  /** Its tools that are turned on, by suite service; undefined for a service whose tools can't be known. */
  exposed: Record<string, string[]>;
  /** Servers it links that match no service in the suite, by Cloudflare's id. */
  unmatched: string[];
}

export interface PortalsState {
  ok: boolean;
  error?: string;
  portals: PortalExposure[];
  /** Cloudflare's copy of each matched service's tool list, where the API gives one. */
  synced: Record<string, string[]>;
  checked_at: string;
}

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObject) : []);
export const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
export const hostOf = (v: unknown) => {
  const s = str(v);
  if (!s) return undefined;
  try { return new URL(s.includes("://") ? s : `https://${s}`).hostname.toLowerCase(); } catch { return undefined; }
};
/** A tool list as Cloudflare might give it: names, or objects with a name. */
export const toolNames = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.map((t) => (typeof t === "string" ? t : isObject(t) ? str(t.name) : undefined)).filter((t): t is string => !!t) : undefined;

/**
 * Which suite service each Cloudflare server is: the service's portal_server if it names one; else the id the
 * portal prefixes its tools with, which is the service's name without "-mcp" (corpus-mcp is corpus); else the
 * hostname of its public page or MCP address.
 */
export function matchServers(servers: Record<string, unknown>[], services: (ServiceConfig | { name: string; portal_server?: string; public?: string; mcp?: string })[]): Map<string, string> {
  const matched = new Map<string, string>();
  for (const server of servers) {
    const id = str(server.id);
    if (!id) continue;
    const host = hostOf(server.hostname) ?? hostOf(server.url) ?? hostOf(server.server_url) ?? hostOf(server.http_url);
    const service = services.find((s) => s.portal_server === id)
      ?? services.find((s) => !s.portal_server && (s.name.replace(/-mcp$/, "") === id || s.name === id))
      ?? (host ? services.find((s) => !s.portal_server && (hostOf(s.public) === host || hostOf(s.mcp) === host)) : undefined);
    if (service) matched.set(id, service.name);
  }
  return matched;
}

/**
 * Reads every configured portal that has a hostname. `listing` gives this server's own copy of a service's tools,
 * for a server whose Cloudflare copy the API doesn't show.
 */
export async function readPortals(
  portals: PortalConfig[], services: { name: string; portal_server?: string; public?: string; mcp?: string }[],
  listing: (service: string) => string[] | undefined, get: CloudflareGet, at: string,
): Promise<PortalsState> {
  try {
    const servers = list(await get("/access/ai-controls/mcp/servers"));
    const matched = matchServers(servers, services);
    const synced: Record<string, string[]> = {};
    for (const server of servers) {
      const name = matched.get(str(server.id) ?? "");
      const tools = toolNames(server.tools);
      if (name && tools) synced[name] = tools;
    }
    const found = list(await get("/access/ai-controls/mcp/portals"));
    const read: PortalExposure[] = [];
    for (const p of portals.filter((x): x is PortalConfig & { hostname: string } => !!x.hostname)) {
      const summary = found.find((f) => hostOf(f.hostname) === p.hostname);
      const id = summary && str(summary.id);
      if (!id) { read.push({ name: p.name, hostname: p.hostname, found: false, exposed: {}, unmatched: [] }); continue; }
      const detail = await get(`/access/ai-controls/mcp/portals/${encodeURIComponent(id)}`);
      const links = list(isObject(detail) ? detail.servers : undefined);
      const exposed: Record<string, string[]> = {};
      const unmatched: string[] = [];
      for (const link of links) {
        const serverId = str(link.server_id) ?? str(link.id);
        if (!serverId) continue;
        const service = matched.get(serverId);
        if (!service) { unmatched.push(serverId); continue; }
        const settings = list(link.updated_tools);
        const on = settings.filter((t) => t.enabled !== false).map((t) => str(t.name)).filter((t): t is string => !!t);
        const off = new Set(settings.filter((t) => t.enabled === false).map((t) => str(t.name)));
        if (link.default_disabled === true) { exposed[service] = on; continue; }
        const all = synced[service] ?? listing(service);
        if (all) exposed[service] = all.filter((t) => !off.has(t));
      }
      read.push({ name: p.name, hostname: p.hostname, found: true, exposed, unmatched });
    }
    return { ok: true, portals: read, synced, checked_at: at };
  } catch (error) {
    return { ok: false, error: (error as Error).message ?? String(error), portals: [], synced: {}, checked_at: at };
  }
}
