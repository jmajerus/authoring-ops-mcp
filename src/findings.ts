import { type PortalConfig, type ServiceConfig, type SuiteConfig, mergeToolGroups, skillsPortal } from "./config.js";
import type { PortalsState } from "./portals.js";
import type { ForkState, IssueState, SkillsUpstream } from "./github.js";
import type { ChecksState, HealthState, StatsState, SubscribersState, ToolsState } from "./probes.js";
import { compareTags } from "./skill-tree.mjs";
import { type SkillSet, hurtsProduct } from "./skills.js";
import type { Store } from "./store.js";

/**
 * What needs someone's attention, from one poll. Each finding names who owns the fix. Severities are
 * holdings-mcp's: `fail` is wrong now; `drift` should heal by itself or is waiting for a person.
 */

export interface ServiceState {
  name: string;
  repo?: string;
  admin?: string;
  /** Its check in Gatus: the page, and where its response-time images are. LAN only. */
  uptime?: { page: string; api: string };
  public?: string;
  upstream?: string;
  fork?: ForkState;
  stats?: StatsState;
  third_party: boolean;
  up: boolean;
  since: string;
  health?: HealthState;
  tools?: ToolsState;
}

export interface Finding {
  id: string;
  severity: "fail" | "drift";
  /** Who owns the fix: a repository, or what the source said. */
  fix: string;
  /** A sentence safe to show anyone: no addresses, no error text. */
  summary: string;
  /** What the failing source said (an error, a reason), for the LAN and the tools; the public page leaves it out. */
  detail?: string;
  /** Where the detail is, when another service keeps it. */
  link?: string;
  /** How many items it stands for, when more than one (a check's items waiting for one owner). */
  items?: number;
  /** The publishing instance it is about, when it is about one: several share the repository that `fix` names. */
  instance?: string;
  first_seen: string;
}

interface Candidate extends Omit<Finding, "first_seen"> {
  first_seen?: string;
  /** Reported only once it has lasted this long: a subscriber a few changes behind between its polls isn't news. */
  after_minutes?: number;
}

/** This server's own tools: status and findings, and list_skills and get_skill when it carries skills. */
export const ownToolNames = (skills?: SkillSet) => (skills ? ["status", "findings", "list_skills", "get_skill"] : ["status", "findings"]);
export const ownTools = (skills?: SkillSet) => ownToolNames(skills).length;

/** Every service's tools, and this server's: counted in its own row when it has one, added otherwise. */
export function toolsTotal(services: ServiceState[], skills?: SkillSet, selfListed = false): number {
  return services.reduce((n, s) => n + (s.tools?.names.length ?? 0), selfListed ? 0 : ownTools(skills));
}

export function findFindings(
  config: SuiteConfig, services: ServiceState[], subscribers: SubscribersState | undefined, checks: ChecksState | undefined,
  store: Store, at: string, skills?: SkillSet, portals?: PortalsState, upstream?: SkillsUpstream, issues: Record<string, IssueState> = {},
  instances: ServiceState[] = [],
): Finding[] {
  const found: Candidate[] = [];
  const owner = (name: string) => config.services.find((s: ServiceConfig) => s.name === name)?.repo ?? name;

  for (const s of [...services, ...instances]) {
    const push = (c: Candidate) => found.push(instances.includes(s) ? { ...c, instance: s.name } : c);
    const fix = s.repo ?? s.name;
    if (!s.up) {
      const summary = s.health ? `${s.name} isn't answering /health.` : `${s.name} isn't listing its tools.`;
      push({ id: `down:${s.name}`, severity: "fail", fix, summary, detail: (s.health ? s.health.error : s.tools?.error) ?? "no answer", first_seen: s.since });
      continue;
    }
    if (s.health && s.tools && !s.tools.ok) {
      push({ id: `mcp:${s.name}`, severity: "fail", fix, summary: `${s.name} answers /health but not an MCP tool listing.`, detail: s.tools.error ?? "no answer" });
    }
    const d = s.health?.deployed;
    if (d?.branch && d.branch !== "main") push({ id: `branch:${s.name}`, severity: "drift", fix, summary: `${s.name} is deployed from ${d.branch}, not main.`, first_seen: d.at });
    if (d?.dirty) push({ id: `dirty:${s.name}`, severity: "drift", fix, summary: `${s.name} was deployed from a checkout with uncommitted changes, so its commit doesn't say what it runs.`, first_seen: d.at });
    if (s.stats && !s.stats.ok) {
      push({ id: `source:stats:${s.name}`, severity: "drift", fix: s.stats.owner ?? fix, summary: `${s.name}'s numbers can't be read.`, detail: s.stats.error, after_minutes: 5 });
    }
    const f = s.fork;
    const command = config.services.find((c) => c.name === s.name)?.fork?.deploy_command;
    const forkFix = f ? (command ? `${f.repo}: ${command}` : f.repo) : fix;
    if (f?.installed_error) {
      push({
        id: `source:installed:${s.name}`, severity: "drift", fix: config.self?.repo ?? "authoring-ops-mcp", after_minutes: 30,
        summary: `Which commit ${s.name} runs can't be read from its server.`, detail: f.installed_error,
      });
    }
    if (f?.undeployed?.ahead) {
      push({
        id: `fork-undeployed:${s.name}`, severity: "drift", fix: forkFix, after_minutes: 60,
        summary: `${f.repo}'s ${f.branch} has ${f.undeployed.ahead} commit${f.undeployed.ahead === 1 ? "" : "s"} that ${s.name} doesn't run yet.`,
      });
    }
    if (f?.undeployed?.behind) {
      push({ id: `fork-off-branch:${s.name}`, severity: "drift", fix: forkFix, summary: `${s.name} runs a commit that isn't on ${f.repo}'s ${f.branch}.` });
    }
    for (const c of s.health?.dependencies ?? []) {
      if (!c.ok) push({ id: `dependency:${s.name}:${c.name}`, severity: "fail", fix, summary: `${s.name} reports that it can't reach ${c.name}.` });
    }
  }

  if (config.subscribers && subscribers) {
    if (!subscribers.ok) {
      found.push({ id: "source:subscribers", severity: "fail", fix: config.subscribers.owner, summary: "The subscriber registry can't be read.", detail: subscribers.error, after_minutes: 5 });
    }
    for (const sub of subscribers.items) {
      if (sub.blocked) found.push({ id: `subscriber-blocked:${sub.id}`, severity: "fail", fix: owner(sub.id), summary: `${sub.label} is blocked on the terminology.`, detail: sub.blocked });
      else if (sub.pending > 0) {
        const breaking = sub.pending_breaking ? `, ${sub.pending_breaking} breaking` : "";
        found.push({
          id: `subscriber-pending:${sub.id}`, severity: "drift", fix: owner(sub.id), after_minutes: config.subscribers.lag_minutes,
          summary: `${sub.label} is ${sub.pending} terminology change${sub.pending === 1 ? "" : "s"} behind${breaking}.`,
        });
      }
      const seen = sub.last_seen ? Date.parse(sub.last_seen) : NaN;
      if (!(Date.parse(at) - seen < config.subscribers.stale_minutes * 60_000)) {
        found.push({ id: `subscriber-quiet:${sub.id}`, severity: "drift", fix: owner(sub.id), summary: `${sub.label} hasn't asked the terminology for changes since ${sub.last_seen ?? "it registered"}.`, first_seen: sub.last_seen ?? undefined });
      }
    }
  }

  if (config.checks && checks) {
    if (!checks.ok) found.push({ id: "source:checks", severity: "fail", fix: config.checks.owner, summary: "The cross-service checks can't be read.", detail: checks.error, after_minutes: 5 });
    for (const c of checks.items) {
      if (c.result !== "fail" && c.result !== "drift") continue;
      if (c.waiting) {
        // A finding for each owner with items waiting, linked to the worklist of just theirs. Nothing waiting
        // (dismissed, or drift still within its allowance) is nothing for anyone to do.
        for (const [owner, n] of Object.entries(c.waiting)) {
          let link: string | undefined;
          if (config.checks.worklist) { const u = new URL(config.checks.worklist); u.searchParams.set("owner", owner); link = u.href; }
          found.push({
            id: `cross-service:${c.name}:${owner}`, severity: c.result, fix: owner, first_seen: c.first_seen, items: n,
            summary: `${c.name}: ${n} waiting for ${owner}.`, ...(link ? { link } : {}),
          });
        }
        continue;
      }
      found.push({
        id: `cross-service:${c.name}`, severity: c.result, fix: c.fix || config.checks.owner, first_seen: c.first_seen,
        // One line a check: the examples, and dismissing one, stay with the service that keeps them.
        summary: `${c.name}: ${c.count} found.`, ...(config.checks.worklist ? { link: config.checks.worklist } : {}),
      });
    }
  }

  if (skills) found.push(...skillFindings(config, services, skills), ...skillGroupFindings(skills), ...workaroundFindings(config, services, skills, issues),
    ...(config.skills?.auto_sync ? syncFindings(config, skills, upstream, store) : newerSkillsTag(config, skills, upstream)));
  if (config.portals) found.push(...toolListFindings(config, config.portals, services, skills), ...portalTextFindings(config, services));
  if (config.portals && portals) found.push(...portalFindings(config, config.portals, services, portals));

  const total = toolsTotal(services, skills, !!config.self);
  if (config.tool_budget !== undefined && total > config.tool_budget) {
    found.push({ id: "tool-budget", severity: "drift", fix: "the portal's tool toggles", summary: `The suite lists ${total} tools, over the budget of ${config.tool_budget}.` });
  }

  const now = Date.parse(at);
  const findings = found.map((c) => {
    const { after_minutes, ...rest } = c;
    const seen = store.firstSeen(c.id, at);
    const first_seen = c.first_seen && Date.parse(c.first_seen) < Date.parse(seen) ? c.first_seen : seen;
    return { finding: { ...rest, first_seen } as Finding, due: now - Date.parse(seen) >= (after_minutes ?? 0) * 60_000 };
  });
  store.keep([...services, ...instances].map((s) => s.name), found.map((c) => c.id));
  return findings.filter((f) => f.due).map((f) => f.finding)
    .sort((a, b) => (a.severity === b.severity ? a.first_seen.localeCompare(b.first_seen) : a.severity === "fail" ? -1 : 1));
}

/**
 * Do the portals' lists still fit? A tool a list names that its service no longer lists is a toggle with nothing
 * behind it; a tool in no portal's list is one nobody has decided about yet; and a tool the skills call that their
 * portal leaves out is one a skill can't reach. This server's own tools are its row when it has one, and what it
 * serves otherwise. A listing that failed proves nothing and is passed over.
 */
function toolListFindings(config: SuiteConfig, portals: PortalConfig[], services: ServiceState[], skills?: SkillSet): Candidate[] {
  const repo = config.self?.repo ?? `${config.suite}-ops-mcp`;
  const self = `${config.suite}-ops-mcp`;
  const listing = (name: string) => listingOf(name, services, self, skills);
  const found: Candidate[] = [];
  const sorted = new Set<string>();
  for (const portal of portals) {
    for (const [name, tools] of Object.entries(mergeToolGroups(portal.groups))) {
      tools.forEach((t) => sorted.add(`${name} ${t}`));
      const listed = listing(name);
      if (!listed) continue;
      for (const tool of tools.filter((t) => !listed.includes(t))) {
        found.push({ id: `portal-list:gone:${portal.name}:${name}:${tool}`, severity: "drift", fix: `${repo} (portals.${portal.name})`, summary: `The ${portal.name} portal's list names ${name}'s ${tool}, which ${name} doesn't list.` });
      }
    }
  }
  for (const name of [...new Set([...services.map((s) => s.name), self])]) {
    for (const tool of (listing(name) ?? []).filter((t) => !sorted.has(`${name} ${t}`))) {
      found.push({
        id: `tools:unsorted:${name}:${tool}`, severity: "drift", fix: `${repo} (portals)`,
        summary: `${name} lists ${tool}, which no portal's list has: decide which portal it belongs in.`,
      });
    }
  }
  // A tool the skills call needs to be in some portal's list; which one is the suite config's call, not theirs.
  if (skills?.toolsUsed) {
    const skillsRepo = skills.version.repo ?? "the skills repository";
    for (const [name, tools] of Object.entries(skills.toolsUsed)) {
      if (name !== self && !services.some((s) => s.name === name)) continue; // skills:service says so already
      for (const tool of tools.filter((t) => !sorted.has(`${name} ${t}`))) {
        found.push({
          id: `portal-list:skill:${name}:${tool}`, severity: "drift", fix: `${repo} (portals); or ${skillsRepo}, if the skills shouldn't need it`,
          summary: `The skills call ${name}'s ${tool}, which no portal's list has, so no session can reach it.`,
        });
      }
    }
  }
  return found;
}

/** Tool names in a text: snake_case names anywhere, and a one-word name only in backticks (`findings`), since
 *  "status" or "findings" in a sentence is as likely a plain word. */
export function mentionedTools(text: string): string[] {
  const names = [...text.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g), ...text.matchAll(/`([a-z][a-z0-9_]*)`/g)].map((m) => m[1] ?? m[0]);
  return [...new Set(names)];
}

/**
 * Text in the skills' portal must stand on its own, since it's the portal every client has: a tool's description
 * or a server's instructions there that names a tool only another portal has sends an agent after a tool it may not
 * see. A name counts as its own server's tool when that server lists it, else as any service's tool of that name;
 * it's fine when the skills' portal has it, or when the same sentence names the portal that does ("in the
 * authoring-ext portal", or just "in another portal"). One finding per service, naming each tool and where.
 */
function portalTextFindings(config: SuiteConfig, services: ServiceState[]): Candidate[] {
  const home = skillsPortal(config);
  if (!home || !config.portals || config.portals.length < 2) return [];
  const inHome = mergeToolGroups(home.groups);
  const portalOf = (service: string, tool: string) => config.portals!.find((p) => Object.values(p.groups).some((by) => by[service]?.includes(tool)));
  const found: Candidate[] = [];
  for (const service of services.filter((v) => v.tools?.ok && inHome[v.name])) {
    const tools = service.tools!;
    const texts: [string, string][] = [
      ...(tools.instructions ? [["its instructions", tools.instructions] as [string, string]] : []),
      ...inHome[service.name].filter((t) => tools.descriptions?.[t]).map((t) => [t, tools.descriptions![t]] as [string, string]),
    ];
    // Each tool named, with the texts that name it.
    const elsewhere = new Map<string, { portal: string; in: string[] }>();
    for (const [where, text] of texts) {
      for (const sentence of text.split(/(?<=[.;!?])\s+|\n+/)) {
        for (const tool of mentionedTools(sentence)) {
          const owners = tools.names.includes(tool) ? [service.name] : services.filter((v) => v.tools?.names.includes(tool)).map((v) => v.name);
          if (!owners.length || owners.some((o) => inHome[o]?.includes(tool))) continue;
          const portal = owners.map((o) => portalOf(o, tool)).find(Boolean);
          if (!portal || sentence.includes(portal.name) || /\banother portal\b/i.test(sentence)) continue;
          const seen = elsewhere.get(tool) ?? { portal: portal.name, in: [] };
          if (!seen.in.includes(where)) seen.in.push(where);
          elsewhere.set(tool, seen);
        }
      }
    }
    if (!elsewhere.size) continue;
    // Grouped by the text that names them: "its instructions: a, b; search_terms: c".
    const byText = new Map<string, string[]>();
    for (const [tool, e] of elsewhere) for (const where of e.in) byText.set(where, [...(byText.get(where) ?? []), tool]);
    const portals = [...new Set([...elsewhere.values()].map((e) => e.portal))].join(" or ");
    found.push({
      id: `portal-text:${service.name}`, severity: "drift",
      fix: `${service.name}; or ${config.self?.repo ?? `${config.suite}-ops-mcp`} (portals), to move the tool`,
      summary: `${service.name}'s text in the ${home.name} portal, which every client has, names ${elsewhere.size === 1 ? "a tool" : `${elsewhere.size} tools`} only ${portals} has, in ${[...byText].map(([where, t]) => `${where}: ${t.join(", ")}`).join("; ")}. Say where ${elsewhere.size === 1 ? "it is" : "they are"} ("in another portal"), or reword.`,
      items: elsewhere.size,
    });
  }
  return found;
}

/** A service's tools as this server last listed them; undefined when the listing failed or there is none. */
function listingOf(name: string, services: ServiceState[], self: string, skills?: SkillSet): string[] | undefined {
  const service = services.find((s) => s.name === name);
  return service ? (service.tools?.ok ? service.tools.names : undefined) : name === self ? ownToolNames(skills) : undefined;
}

/**
 * The workarounds the skills carry are known debt, listed on the pages, not raised one by one. A finding is for
 * something that changed or wants a decision: a tool the entry names is gone (renamed, so the entry is stale, or
 * replaced, so the workaround may be needless); its issue was closed (the tool may be fixed: drop the workaround);
 * or one that harms the finished piece (silent-miss, degraded) has no issue asking for the fix.
 */
function workaroundFindings(config: SuiteConfig, services: ServiceState[], skills: SkillSet, issues: Record<string, IssueState>): Candidate[] {
  const repo = skills.version.repo ?? "the skills repository";
  const self = `${config.suite}-ops-mcp`;
  // Where the running tool's code is: the fork, for a service run from one (an issue goes there), else its repository.
  const codeOf = (name: string) => {
    const service = config.services.find((s) => s.name === name);
    return service ? service.fork?.repo ?? service.repo ?? name : name === self ? config.self?.repo ?? self : name;
  };
  const found: Candidate[] = [];
  for (const w of skills.workarounds ?? []) {
    const known = w.service === self || services.some((s) => s.name === w.service);
    const listed = listingOf(w.service, services, self, skills);
    const gone = listed ? w.tools.filter((t) => !listed.includes(t)) : [];
    if (!known) {
      found.push({ id: `workarounds:tool-gone:${w.id}`, severity: "drift", fix: repo, summary: `The skills' workaround ${w.id} names ${w.service}, which isn't a service in the ${config.suite} suite.` });
    } else if (gone.length) {
      found.push({
        id: `workarounds:tool-gone:${w.id}`, severity: "drift", fix: repo,
        summary: `${w.service} no longer lists ${gone.join(", ")}, which the skills' workaround ${w.id} is for: update the entry, or drop the workaround if the new tool doesn't need it.`,
      });
    }
    if (w.issue && issues[w.issue]?.state === "closed") {
      // Why it was closed says what the skills do next: verify and drop, accept the limit, or follow the duplicate.
      const reason = issues[w.issue].state_reason;
      const summary = reason === "not_planned"
        ? `The issue behind the skills' workaround ${w.id} was closed as not planned: decide whether to drop the entry as an accepted limitation or file a new issue.`
        : reason === "duplicate"
          ? `The issue behind the skills' workaround ${w.id} was closed as a duplicate: point its issue URL at the open superseding issue.`
          : `The issue behind the skills' workaround ${w.id} is closed: if ${w.service} now does what's wanted, drop the workaround from ${w.in.length === 1 ? w.in[0] : `its ${w.in.length} files`} and its entry.`;
      found.push({ id: `workarounds:issue-closed:${w.id}`, severity: "drift", fix: repo, link: w.issue, summary });
    }
    if (!w.issue && hurtsProduct(w)) {
      found.push({
        id: `workarounds:no-issue:${w.id}`, severity: "drift", fix: codeOf(w.service),
        summary: `The skills work around ${w.service}'s ${w.tools.join(", ")}, in a way that can leave the finished piece wrong, and no issue asks for the fix: ${w.wanted}`,
      });
    }
  }
  return found;
}

/** "a, b, c and 4 more" */
const some = (tools: string[]) => (tools.length > 4 ? `${tools.slice(0, 3).join(", ")} and ${tools.length - 3} more` : tools.join(", "));

/**
 * Does each portal expose what its list says? Read from Cloudflare: a portal not found by its hostname, tools it
 * exposes that belong to another portal or none, tools of its own it leaves off, servers it links that the suite
 * doesn't know, and Cloudflare's copy of a service's tools gone out of date. One finding per portal and service,
 * counting its tools.
 */
function portalFindings(config: SuiteConfig, portals: PortalConfig[], services: ServiceState[], state: PortalsState): Candidate[] {
  const repo = config.self?.repo ?? `${config.suite}-ops-mcp`;
  const self = `${config.suite}-ops-mcp`;
  if (!state.ok) {
    return [{ id: "source:portals", severity: "drift", fix: "CLOUDFLARE_PORTALS_TOKEN (read-only)", summary: "The portals' settings can't be read from Cloudflare.", detail: state.error, after_minutes: 30 }];
  }
  const found: Candidate[] = [];
  for (const read of state.portals) {
    const portal = portals.find((p) => p.name === read.name)!;
    const toggles = `the ${read.name} portal's tool toggles`;
    if (!read.found) {
      found.push({ id: `portal:missing:${read.name}`, severity: "drift", fix: `Cloudflare: create the ${read.name} portal, or ${repo} (portals.${read.name}.hostname)`, summary: `No Cloudflare portal has the hostname ${read.hostname}.` });
      continue;
    }
    const should = mergeToolGroups(portal.groups);
    for (const name of [...new Set([...Object.keys(should), ...Object.keys(read.exposed)])]) {
      const exposed = read.exposed[name];
      const listed = listingOf(name, services, self) ?? exposed ?? [];
      if (!exposed) {
        if (should[name]?.length) found.push({ id: `portal:no-server:${read.name}:${name}`, severity: "drift", fix: toggles, summary: `The ${read.name} portal doesn't link ${name}, though its list has ${should[name].length === 1 ? "one of its tools" : `${should[name].length} of its tools`}.`, items: should[name].length });
        continue;
      }
      const extra = exposed.filter((t) => !should[name]?.includes(t));
      const lacking = (should[name] ?? []).filter((t) => !exposed.includes(t) && listed.includes(t));
      if (extra.length) found.push({ id: `portal:extra:${read.name}:${name}`, severity: "drift", fix: toggles, items: extra.length, summary: `The ${read.name} portal exposes ${extra.length} of ${name}'s tools its list leaves out: ${some(extra)}.` });
      if (lacking.length) found.push({ id: `portal:lacking:${read.name}:${name}`, severity: "drift", fix: toggles, items: lacking.length, summary: `The ${read.name} portal leaves out ${lacking.length} of ${name}'s tools its list has: ${some(lacking)}.` });
    }
    for (const id of read.unmatched) {
      found.push({ id: `portal:unmatched:${read.name}:${id}`, severity: "drift", fix: `${repo} (a service's portal_server)`, summary: `The ${read.name} portal links a server, ${id}, that matches no service in the suite.` });
    }
  }
  for (const [name, tools] of Object.entries(state.synced)) {
    const listed = listingOf(name, services, self);
    if (!listed) continue;
    const missing = listed.filter((t) => !tools.includes(t)), gone = tools.filter((t) => !listed.includes(t));
    if (missing.length || gone.length) {
      found.push({
        id: `portal:stale:${name}`, severity: "drift", fix: `Cloudflare: Sync capabilities on ${name}`, after_minutes: 150,
        summary: `Cloudflare's copy of ${name}'s tools is out of date${missing.length ? `: it lacks ${some(missing)}` : ""}${gone.length ? `${missing.length ? ", and" : ":"} still has ${some(gone)}` : ""}.`,
      });
    }
  }
  return found;
}

/** How many tools each group of a portal names, for the status and the pages. */
export const toolGroupCounts = (groups: Record<string, Record<string, string[]>>): Record<string, number> =>
  Object.fromEntries(Object.entries(groups).map(([group, byService]) => [group, Object.values(byService).flat().length]));

/**
 * A pinned skills.ref with a newer vX.Y.Z tag in the skills repository: drift, to bump skills.ref and deploy. Commits on
 * the default branch with no newer tag are work in progress, shown on the skills page but never a finding.
 */
function newerSkillsTag(config: SuiteConfig, skills: SkillSet, upstream: SkillsUpstream | undefined): Candidate[] {
  const tag = upstream?.latest_tag;
  if (!tag || tag.ahead <= 0 || tag.name === skills.version.ref) return [];
  const { ref } = skills.version;
  return [{
    id: "skills:newer-tag", severity: "drift",
    fix: `${config.self?.repo ?? `${config.suite}-ops-mcp`} (bump skills.ref to ${tag.name} and deploy)`,
    summary: `The skills repository has ${tag.name} (${tag.ahead} commit${tag.ahead === 1 ? "" : "s"} ahead of ${ref}); bump skills.ref and deploy to serve it.`,
  }];
}

/**
 * skills.auto_sync: a newer tag the safety gate holds back, one skipped after a rollback, or one that couldn't be
 * fetched. A newer tag that syncs is no finding at all: the next poll serves it.
 */
function syncFindings(config: SuiteConfig, skills: SkillSet, upstream: SkillsUpstream | undefined, store: Store): Candidate[] {
  const repo = config.self?.repo ?? `${config.suite}-ops-mcp`;
  const active = skills.version.ref;
  const above = (tag: string) => compareTags(tag, active) > 0;
  const { blocked, skip_tag, failed } = store.skills();
  const latest = upstream?.latest_tag;
  const found: Candidate[] = [];
  if (blocked && above(blocked.tag)) {
    found.push({
      id: "skills:sync-blocked", severity: "drift", fix: blocked.fixes?.join("; ") || repo,
      summary: `Auto-sync is holding ${blocked.tag} back, still serving ${active}: ${blocked.reasons.join("; ")}.`,
    });
  }
  if (skip_tag && latest && above(latest.name) && !(compareTags(latest.name, skip_tag) > 0)) {
    found.push({
      id: "skills:sync-paused", severity: "drift", fix: `${repo} (/admin: Resume auto-sync); or ${skills.version.repo ?? "the skills repository"} (a newer tag)`,
      summary: `Auto-sync skipped ${skip_tag} after rollback; resume on /admin or ship a newer tag.`,
    });
  }
  if (failed && above(failed.tag) && failed.tag !== blocked?.tag) {
    found.push({
      id: "skills:sync-failed", severity: "drift", fix: repo, after_minutes: 120,
      summary: `Auto-sync can't fetch ${failed.tag} from GitHub; it tries again hourly.`, detail: failed.error,
    });
  }
  return found;
}

/**
 * Is every skill in exactly one group of skill-groups.json, and every skill a group names in this release? A skill
 * in none is listed apart from the rest; one in two is shown in the first. Nothing to check at a ref with no groups.
 */
function skillGroupFindings(skills: SkillSet): Candidate[] {
  if (!skills.groups) return [];
  const repo = skills.version.repo ?? "the skills repository";
  const found: Candidate[] = [];
  const names = skills.skills.map((k) => k.name);
  for (const name of names) {
    const in_ = skills.groups.filter((g) => g.skills.includes(name)).map((g) => g.name);
    if (!in_.length) found.push({ id: `skills:ungrouped:${name}`, severity: "drift", fix: repo, summary: `The skill ${name} is in no group of skill-groups.json, so it's listed apart from the others.` });
    else if (in_.length > 1) found.push({ id: `skills:grouped-twice:${name}`, severity: "drift", fix: repo, summary: `The skill ${name} is in ${in_.length} groups of skill-groups.json (${in_.join(", ")}): it's shown in the first.` });
  }
  for (const g of skills.groups) {
    for (const name of g.skills.filter((k) => !names.includes(k))) {
      found.push({ id: `skills:group-unknown:${name}`, severity: "drift", fix: repo, summary: `skill-groups.json puts ${name} in ${g.name}, but the skills at ${skills.version.ref} have no ${name}.` });
    }
  }
  return found;
}

/**
 * Do the services still list the tools the skills call? A renamed or dropped tool otherwise shows only when a
 * skill trips over it mid-run. A service whose listing failed is left out: it has its own finding, and an old
 * listing proves nothing.
 */
function skillFindings(config: SuiteConfig, services: ServiceState[], skills: SkillSet): Candidate[] {
  const repo = skills.version.repo ?? "the skills repository";
  if (!skills.toolsUsed) {
    return [{ id: "skills:no-tool-list", severity: "drift", fix: repo, summary: `The skills at ${skills.version.ref} have no tools-used.json, so nothing checks that the tools they call still exist.` }];
  }
  const found: Candidate[] = [];
  // A tool the skills call that's gone is a broken skill, whichever portal it was in.
  for (const [name, tools] of Object.entries(skills.toolsUsed)) {
    const service = services.find((s) => s.name === name);
    if (!service) {
      found.push({ id: `skills:service:${name}`, severity: "fail", fix: repo, summary: `The skills call tools on ${name}, which isn't a service in the ${config.suite} suite.` });
      continue;
    }
    if (!service.tools?.ok) continue;
    for (const tool of tools.filter((t) => !service.tools!.names.includes(t))) {
      found.push({
        id: `skills:missing:${name}:${tool}`, severity: "fail", fix: `${service.repo ?? name}; or ${repo}, if the rename was meant`,
        summary: `${name} no longer lists ${tool}, which the skills call.`,
      });
    }
  }
  // Tools the skills' text names but no skill calls (mentioned): a rename leaves their text wrong, not a run broken.
  for (const [name, tools] of Object.entries(skills.toolsMentioned ?? {})) {
    const service = services.find((s) => s.name === name);
    if (!service) {
      found.push({ id: `skills:service:${name}`, severity: "drift", fix: repo, summary: `tools-used.json's mentioned section names tools on ${name}, which isn't a service in the ${config.suite} suite.` });
      continue;
    }
    if (!service.tools?.ok) continue;
    for (const tool of tools.filter((t) => !service.tools!.names.includes(t))) {
      found.push({
        id: `skills:mentioned-missing:${name}:${tool}`, severity: "drift", fix: repo,
        summary: `The skills name ${name}'s ${tool} without calling it, and ${name} no longer lists it: their text is out of date.`,
      });
    }
  }
  // The other direction: a tool a skill names that tools-used.json has in neither used nor mentioned is a tool
  // nothing watches. A name two services share is taken as covered when either lists it.
  const covered = new Set([...Object.values(skills.toolsUsed).flat(), ...Object.values(skills.toolsMentioned ?? {}).flat()]);
  for (const service of services) {
    if (!service.tools?.ok) continue;
    for (const tool of skills.mentioned.filter((t) => service.tools!.names.includes(t) && !covered.has(t))) {
      found.push({ id: `skills:unwatched:${service.name}:${tool}`, severity: "drift", fix: repo, summary: `The skills name ${service.name}'s ${tool}, but tools-used.json has it in neither used nor mentioned, so a rename would go unseen.` });
    }
  }
  return found;
}
