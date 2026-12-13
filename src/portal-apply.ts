import { type PortalConfig, mergeToolGroups } from "./config.js";
import { type CloudflareGet, type CloudflarePost, type CloudflarePut, CloudflareError, hostOf, isObject, list, matchServers, str, toolNames } from "./portals.js";

/**
 * Sets each Cloudflare portal to what the suite config says, for `npm run portals -- plan | apply`, run by hand
 * with a token that can write (CLOUDFLARE_PORTALS_WRITE_TOKEN). The server itself never calls this.
 *
 * Every suite server a portal should have gets an allowlist: default_disabled, and each of its tools named, on if
 * the portal's list has it and off if not, so a tool the server adds later stays hidden until a list takes it.
 * A suite server with none of its tools in the portal's list is unlinked. Kept as they are: servers that are no
 * part of the suite, the other portal settings, each tool's alias and description, each link's on_behalf, and
 * which prompts a linked server shows. A server newly linked shows no prompts.
 *
 * Cloudflare replaces a portal's whole server list on each update, so the body carries every server.
 *
 * Before planning, apply has Cloudflare sync each suite server a portal's list names (syncServers), so a tool a
 * service has just added is in Cloudflare's copy and can be shown at once, not after its two-hourly sync.
 */

/** What changes for one server in one portal. */
export interface ServerChange {
  service: string;
  server_id: string;
  /** Linked now, or unlinked; neither when it stays linked. */
  link?: "add" | "remove";
  show: string[];
  hide: string[];
  /** Tools the list has that Cloudflare hasn't synced from the server yet: shown once it has. */
  unsynced: string[];
}

export interface PortalPlan {
  name: string;
  hostname: string;
  /** Cloudflare's id, when a portal has the hostname. */
  id?: string;
  changes: ServerChange[];
  /** Services the list names that no Cloudflare server matches: add the server in the dashboard first. */
  no_server: string[];
  /** Whether the portal's settings differ from the list at all, shown tools or not (an allowlist to set, say). */
  changed: boolean;
  /** What to PUT, when changed. */
  body?: Record<string, unknown>;
}

type Entry = { name: string; enabled: boolean; alias?: string; description?: string };

/** A tool or prompt setting, with only the fields a portal update takes. */
const entry = (name: string, enabled: boolean, was?: Record<string, unknown>): Entry => ({
  name, enabled, ...(str(was?.alias) ? { alias: str(was!.alias) } : {}), ...(str(was?.description) ? { description: str(was!.description) } : {}),
});
const entries = (v: unknown) => list(v).filter((t) => str(t.name)).map((t) => entry(str(t.name)!, t.enabled !== false, t));
const byName = (v: unknown) => new Map(list(v).filter((t) => str(t.name)).map((t) => [str(t.name)!, t]));

/** A link as a portal update takes it. */
function mapping(link: Record<string, unknown>) {
  return {
    server_id: str(link.server_id) ?? str(link.id),
    ...(typeof link.on_behalf === "boolean" ? { on_behalf: link.on_behalf } : {}),
    ...(typeof link.default_disabled === "boolean" ? { default_disabled: link.default_disabled } : {}),
    ...(Array.isArray(link.updated_tools) ? { updated_tools: entries(link.updated_tools) } : {}),
    ...(Array.isArray(link.updated_prompts) ? { updated_prompts: entries(link.updated_prompts) } : {}),
  };
}

/** Comparable: entries sorted by name. */
const canonical = (m: ReturnType<typeof mapping>) => JSON.stringify({
  ...m,
  ...(m.updated_tools ? { updated_tools: [...m.updated_tools].sort((a, b) => a.name.localeCompare(b.name)) } : {}),
  ...(m.updated_prompts ? { updated_prompts: [...m.updated_prompts].sort((a, b) => a.name.localeCompare(b.name)) } : {}),
});

/** What a link shows now: with default_disabled, the names turned on; otherwise every name but those turned off. */
function visible(link: Record<string, unknown> | undefined, field: "updated_tools" | "updated_prompts", all: string[]): string[] {
  if (!link) return [];
  const settings = list(link[field]);
  if (link.default_disabled === true) return settings.filter((t) => t.enabled !== false).map((t) => str(t.name)).filter((t): t is string => !!t);
  const off = new Set(settings.filter((t) => t.enabled === false).map((t) => str(t.name)));
  return all.filter((t) => !off.has(t));
}

/** Reads Cloudflare and works out, for each configured portal with a hostname, what would change. Changes nothing. */
export async function planPortals(
  portals: PortalConfig[], services: { name: string; portal_server?: string; public?: string; mcp?: string }[], get: CloudflareGet,
): Promise<PortalPlan[]> {
  const servers = list(await get("/access/ai-controls/mcp/servers"));
  const matched = matchServers(servers, services);
  const idOf = new Map([...matched].map(([id, service]) => [service, id]));
  const serverById = new Map(servers.map((s) => [str(s.id) ?? "", s]));
  const found = list(await get("/access/ai-controls/mcp/portals"));
  const plans: PortalPlan[] = [];

  for (const p of portals.filter((x): x is PortalConfig & { hostname: string } => !!x.hostname)) {
    const want = mergeToolGroups(p.groups);
    const summary = found.find((f) => hostOf(f.hostname) === p.hostname);
    const id = summary && str(summary.id);
    const no_server = Object.keys(want).filter((service) => !idOf.has(service));
    if (!id) { plans.push({ name: p.name, hostname: p.hostname, changes: [], no_server, changed: false }); continue; }

    const detail = await get(`/access/ai-controls/mcp/portals/${encodeURIComponent(id)}`);
    if (!isObject(detail)) throw new Error(`Cloudflare gave no settings for the ${p.name} portal.`);
    const links = list(detail.servers);
    const linked = new Map(links.map((l) => [str(l.server_id) ?? str(l.id) ?? "", l]));
    const changes: ServerChange[] = [];
    const after: ReturnType<typeof mapping>[] = [];

    const allowlist = (serverId: string, service: string, link?: Record<string, unknown>) => {
      const server = serverById.get(serverId);
      const synced = toolNames(server?.tools) ?? [];
      const prompts = toolNames(server?.prompts) ?? [];
      const tools = want[service];
      const was = byName(link?.updated_tools), wasPrompts = byName(link?.updated_prompts);
      const shownPrompts = new Set(visible(link, "updated_prompts", prompts));
      const before = visible(link, "updated_tools", synced);
      changes.push({
        service, server_id: serverId, ...(link ? {} : { link: "add" as const }),
        show: tools.filter((t) => !before.includes(t)), hide: before.filter((t) => !tools.includes(t)),
        unsynced: synced.length ? tools.filter((t) => !synced.includes(t)) : [],
      });
      return {
        server_id: serverId,
        on_behalf: typeof link?.on_behalf === "boolean" ? link.on_behalf : false,
        default_disabled: true,
        updated_tools: [...new Set([...synced, ...tools])].map((t) => entry(t, tools.includes(t), was.get(t))),
        updated_prompts: prompts.map((t) => entry(t, shownPrompts.has(t), wasPrompts.get(t))),
      };
    };

    for (const link of links) {
      const serverId = str(link.server_id) ?? str(link.id) ?? "";
      const service = matched.get(serverId);
      if (!service) { after.push(mapping(link)); continue; }
      if (!want[service]) {
        changes.push({ service, server_id: serverId, link: "remove", show: [], hide: visible(link, "updated_tools", toolNames(serverById.get(serverId)?.tools) ?? []), unsynced: [] });
        continue;
      }
      after.push(allowlist(serverId, service, link));
    }
    for (const service of Object.keys(want)) {
      const serverId = idOf.get(service);
      if (serverId && !linked.has(serverId)) after.push(allowlist(serverId, service));
    }

    const set = (ms: ReturnType<typeof mapping>[]) => JSON.stringify(ms.map(canonical).sort());
    const changed = set(after) !== set(links.map(mapping));
    const settings = Object.fromEntries(["name", "hostname", "description", "secure_web_gateway", "code_mode"]
      .filter((k) => detail[k] !== undefined && detail[k] !== null).map((k) => [k, detail[k]]));
    plans.push({
      name: p.name, hostname: p.hostname, id, no_server, changed,
      changes: changes.filter((c) => c.link || c.show.length || c.hide.length || c.unsynced.length),
      ...(changed ? { body: { ...settings, servers: after } } : {}),
    });
  }
  return plans;
}

/** One server's sync: the tools Cloudflare gained and lost, or why it failed. */
export interface ServerSync {
  service: string;
  server_id: string;
  ok: boolean;
  added: string[];
  removed: string[];
  error?: string;
}

/**
 * Has Cloudflare sync, one at a time, each server of a suite service that some portal's list names, and says what
 * each gained or lost. A server that fails is reported and the rest still sync. Servers no list names are left to
 * Cloudflare's own sync.
 */
export async function syncServers(
  portals: PortalConfig[], services: { name: string; portal_server?: string; public?: string; mcp?: string }[], get: CloudflareGet, post: CloudflarePost,
): Promise<ServerSync[]> {
  const servers = list(await get("/access/ai-controls/mcp/servers"));
  const matched = matchServers(servers, services);
  const named = new Set(portals.flatMap((p) => Object.keys(mergeToolGroups(p.groups))));
  const done: ServerSync[] = [];
  for (const server of servers) {
    const id = str(server.id);
    const service = id ? matched.get(id) : undefined;
    if (!id || !service || !named.has(service)) continue;
    const before = toolNames(server.tools) ?? [];
    const attempt = async () => {
      try {
        const result = await post(`/access/ai-controls/mcp/servers/${encodeURIComponent(id)}/sync`);
        const status = isObject(result) ? str(result.status) : undefined;
        return { result, failed: status !== undefined && !/^ready$/i.test(status) ? `status ${status}` : undefined, retryable: false };
      } catch (error) {
        // Cloudflare answers a failed sync with the server as it stands: its tools, status and why.
        const result = error instanceof CloudflareError ? error.result : undefined;
        const details = isObject(result) && isObject(result.error_details) ? result.error_details : undefined;
        const status = isObject(result) ? str(result.status) : undefined;
        return { result, failed: `${(error as Error).message ?? String(error)}${status ? ` (status ${status})` : ""}`, retryable: details?.retryable === true || !result };
      }
    };
    let tried = await attempt();
    if (tried.failed && tried.retryable) tried = await attempt();
    // The answer is the server after syncing; read it again if it doesn't carry the tools.
    let after = isObject(tried.result) ? toolNames(tried.result.tools) : undefined;
    if (!after) {
      try { after = toolNames(list(await get("/access/ai-controls/mcp/servers")).find((s) => str(s.id) === id)?.tools); } catch { /* keep what was there */ }
    }
    after ??= before;
    const details = isObject(tried.result) && isObject(tried.result.error_details) ? tried.result.error_details : undefined;
    const reauth = details?.status_code === 401 || /reauth/i.test(str(details?.cause) ?? "");
    done.push({
      service, server_id: id, ok: !tried.failed, added: after.filter((t) => !before.includes(t)), removed: before.filter((t) => !after.includes(t)),
      ...(tried.failed ? { error: `${tried.failed}${reauth ? ": reauthenticate the server in Cloudflare (MCP servers, the three dots)" : ""}` } : {}),
    });
  }
  return done;
}

/** Puts each changed portal, those that hide nothing first, so no tool is in neither portal along the way. */
export async function applyPortals(plans: PortalPlan[], put: CloudflarePut, done: (plan: PortalPlan) => void = () => {}) {
  const hides = (p: PortalPlan) => p.changes.some((c) => c.hide.length > 0);
  for (const plan of [...plans].filter((p) => p.changed && p.id).sort((a, b) => Number(hides(a)) - Number(hides(b)))) {
    await put(`/access/ai-controls/mcp/portals/${encodeURIComponent(plan.id!)}`, plan.body);
    done(plan);
  }
}
