import { type PublishingConfig, type ServiceConfig, type SuiteConfig, uptimeLink } from "./config.js";
import { type Finding, type ServiceState, findFindings, ownToolNames, toolGroupCounts, toolsTotal } from "./findings.js";
import {
  type ChecksState, type Deployed, type FetchJson, type ListTools, type StatsState, type SubscribersState, type ToolsState,
  fetchJson, listTools, probeChecks, probeHealth, probeStats, probeSubscribers, probeTools,
} from "./probes.js";
import { type ForkState, type GitHubGet, type Installed, type IssueState, type SkillsUpstream, githubGet, githubRepo, probeFork, probeIssue, probeSkillsUpstream } from "./github.js";
import { type ReadInstalled, sshInstalled } from "./installed.js";
import { instructionsFor, ownDescriptions } from "./mcp.js";
import { type CloudflareGet, type PortalsState, readPortals } from "./portals.js";
import { type SkillSet, type SkillsVersion, type Workaround, describedServers, extraPortals, skillSummary } from "./skills.js";
import { type LiveSkills, type SyncSkills, gateBasis, gateProblems } from "./skills-sync.js";
import { compareTags } from "./skill-tree.mjs";
import type { SkillsSyncData, Store } from "./store.js";
import { VERSION } from "./version.js";

/** One poll's view of the suite. Everything the dashboard and the tools show comes from the last one. */
export interface Snapshot {
  suite: string;
  portal?: string;
  polled_at: string;
  services: ServiceState[];
  /** The publishing app's instances: a service's state each, with no tools. */
  publishing?: { app: string; repo?: string; instances: ServiceState[] };
  subscribers?: SubscribersState;
  checks?: ChecksState;
  tools_total: number;
  tool_budget?: number;
  /** Each portal in the suite config: its tool count by group, and, when Cloudflare can be read, whether it was found. */
  portals?: PortalRow[];
  /** When the portals were last read from Cloudflare, and whether that worked. Absent without a token. */
  portals_read?: { ok: boolean; checked_at: string };
  /** Gatus's address, for the LAN pages' link to response times and alerts. */
  uptime?: string;
  skills?: {
    version: SkillsVersion; names: string[]; tools_checked: number; list: SkillRow[]; groups?: { name: string; about?: string }[];
    /** The skills repository on GitHub against what's served: newer commits on its default branch, and its highest tag. */
    upstream?: SkillsUpstream;
    /** With skills.auto_sync: what the syncing remembers, and the tag a rollback would go back to. */
    sync?: SkillsSyncData & { rollback_to?: string };
    /** workarounds.json: where the skills route around a tool, worst first, with each issue's state when read. */
    workarounds?: WorkaroundRow[];
  };
  findings: Finding[];
}

/** One workaround the skills carry, for the pages: as workarounds.json has it, and whether its issue is open. */
/** issue_state_reason: GitHub's state_reason, given only for a closed issue (completed, not_planned, duplicate, or null). */
export type WorkaroundRow = Workaround & { issue_state?: "open" | "closed"; issue_state_reason?: string | null };

/** One portal, for the pages: what its list holds, and what Cloudflare said of it. */
export interface PortalRow { name: string; hostname?: string; skills: boolean; groups: Record<string, number>; found?: boolean }

/** One skill, for the pages: what it does, the services whose tools it calls, and any of those tools now gone; and
 *  the portals besides the skills' own it needs, for the tools it calls that the suite config puts there. */
export interface SkillRow { name: string; summary: string; services: string[]; missing: string[]; group?: string; extra_portals?: string[] }

/**
 * Which services each skill works through: those its description names ("… MCP servers (holdings, corpus)"),
 * else those whose tools (by tools-used.json's used) its own SKILL.md names; the references every skill carries name
 * them all. A tool is missing when any file of the skill names it and a listing that answered lacks it, as the
 * findings count it.
 */
export function skillRows(skills: SkillSet, services: ServiceState[], config?: SuiteConfig): SkillRow[] {
  const used = Object.entries(skills.toolsUsed ?? {});
  const known = new Set([...used.map(([s]) => s), ...services.map((s) => s.name)]);
  const resolve = (n: string) => [n, `${n}-mcp`].find((x) => known.has(x));
  return skills.skills.map((skill) => {
    const described = describedServers(skill.description).map(resolve).filter((s): s is string => !!s);
    const called = used.filter(([, tools]) => tools.some((t) => skill.own.includes(t))).map(([s]) => s);
    const missing = used.flatMap(([service, tools]) => {
      const listing = services.find((s) => s.name === service)?.tools;
      return listing?.ok ? tools.filter((t) => skill.mentioned.includes(t) && !listing.names.includes(t)).map((t) => `${service} ${t}`) : [];
    });
    const group = skills.groups?.find((g) => g.skills.includes(skill.name))?.name;
    const extra = config ? extraPortals(config, skills, skill) : [];
    return {
      name: skill.name, summary: skillSummary(skill.description), services: described.length ? described : called, missing,
      ...(group ? { group } : {}), ...(extra.length ? { extra_portals: extra } : {}),
    };
  }).sort((a, b) => rank(skills, a.name) - rank(skills, b.name));
}

/** Where a skill comes in skill-groups.json: by group, then as its group lists it; a skill in none comes last, in
 *  the order it was read (by name). */
function rank(skills: SkillSet, name: string): number {
  let at = 0;
  for (const g of skills.groups ?? []) {
    const i = g.skills.indexOf(name);
    if (i >= 0) return at + i;
    at += g.skills.length;
  }
  return at + skills.skills.findIndex((k) => k.name === name) + 1;
}

/**
 * Tools change at a deploy, not between polls. A service is listed again when its /health reports a new deploy
 * (version or deployed commit), when someone polls by hand, and otherwise every six hours, for a /health that
 * reports neither. A service with no /health is listed every poll: it's the only sign of life.
 */
const LISTING_SECONDS = 6 * 3600;

/** What a /health says about the deploy, to notice a new one. Empty when it says nothing. */
const deployOf = (h: { version?: string; deployed?: Deployed } | undefined) =>
  h?.version || h?.deployed?.commit ? JSON.stringify([h.version, h.deployed?.commit, h.deployed?.at]) : "";

/** A fork moves when someone pushes to it or upstream releases: once an hour is plenty, and well inside GitHub's anonymous limit. */
const FORK_SECONDS = 3600;

/** The portals change when someone edits them: once an hour is plenty, or at once on a poll by hand. */
const PORTALS_SECONDS = 3600;

/** How often to read the commit a fork's server runs: a deploy shows within this, or at once on a poll by hand. */
const INSTALLED_SECONDS = 600;

export interface PollerDeps {
  fetchJson?: FetchJson; listTools?: ListTools; github?: GitHubGet; clock?: () => Date; skills?: SkillSet;
  /** Reads the commit a fork's server has installed (fork.installed in the config). */
  readInstalled?: ReadInstalled;
  /** What this server's own deploy recorded (deployed.json), for its row. Read every poll: a deploy changes it. */
  deployed?: () => Deployed | undefined;
  /** Cloudflare's API, with a read-only token: what each portal exposes. Unset: the portals aren't read. */
  cloudflare?: CloudflareGet;
  /** The synced skills' folder (OPS_SKILLS_LIVE), for skills.auto_sync. Unset: nothing is synced at run time. */
  liveSkills?: LiveSkills;
  /** Fetches, checks, and serves a newer tag: the live folder's own syncer unless a test hands in another. */
  syncSkills?: SyncSkills;
}

export class Poller {
  snapshot: Snapshot | undefined;
  private running: Promise<Snapshot> | undefined;
  private readonly tools = new Map<string, ToolsState>();
  /** Each service's deploy as its /health reported it when last listed. */
  private readonly listedAt = new Map<string, string>();
  private readonly forks = new Map<string, ForkState>();
  private readonly stats = new Map<string, StatsState>();
  private readonly get: FetchJson;
  private readonly list: ListTools;
  private readonly github: GitHubGet;
  private readonly readInstalled: ReadInstalled;
  /** Each fork's installed commit as last read (kept when a read fails), and the last read's error. */
  private readonly installed = new Map<string, { installed?: Installed; error?: string; tried_at: string }>();
  private readonly deployed: () => Deployed | undefined;
  private readonly clock: () => Date;
  private readonly cloudflare: CloudflareGet | undefined;
  private portals: PortalsState | undefined;
  /** The skills repository on GitHub, as last checked: every FORK_SECONDS, or at once on a poll by hand. */
  private skillsUpstream: SkillsUpstream | undefined;
  /** Each workaround's issue on GitHub, by URL, as last read: every FORK_SECONDS, or at once on a poll by hand. */
  private readonly issues = new Map<string, IssueState>();
  /** The skills served: the release's own, or with skills.auto_sync the latest tag that passed the safety gate. */
  skills: SkillSet | undefined;
  private readonly live: LiveSkills | undefined;
  private readonly syncSkills: SyncSkills | undefined;

  constructor(readonly config: SuiteConfig, private readonly store: Store, deps: PollerDeps = {}) {
    this.get = deps.fetchJson ?? fetchJson;
    this.list = deps.listTools ?? listTools;
    this.github = deps.github ?? githubGet;
    this.readInstalled = deps.readInstalled ?? sshInstalled;
    this.deployed = deps.deployed ?? (() => undefined);
    this.clock = deps.clock ?? (() => new Date());
    this.skills = deps.skills;
    this.cloudflare = deps.cloudflare;
    this.live = deps.liveSkills;
    this.syncSkills = config.skills?.auto_sync ? deps.syncSkills ?? this.live?.sync : undefined;
  }

  /** The last poll by hand (Poll now, POST /api/poll): when, how long it took, and the findings it opened and closed. */
  lastByHand: { at: string; took_ms: number; opened: Finding[]; closed: Finding[] } | undefined;

  /** A poll by hand: everything read afresh (relist), and what it changed kept in lastByHand for the admin page. */
  async pollByHand(): Promise<Snapshot> {
    const before = this.snapshot?.findings ?? [];
    const started = Date.now();
    const s = await this.poll(true);
    const ids = (fs: Finding[]) => new Set(fs.map((f) => f.id));
    const was = ids(before), now = ids(s.findings);
    this.lastByHand = {
      at: s.polled_at, took_ms: Date.now() - started,
      opened: s.findings.filter((f) => !was.has(f.id)), closed: before.filter((f) => !now.has(f.id)),
    };
    return s;
  }

  /**
   * Polls now. Calls made while a poll is running share it. `relist` lists every service's tools afresh, for a
   * poll by hand (after a deploy, say); while another poll is running, it waits for that one and polls again.
   */
  poll(relist = false): Promise<Snapshot> {
    if (relist && this.running) return this.running.catch(() => undefined).then(() => this.poll(true));
    return (this.running ??= this.pollOnce(relist).finally(() => { this.running = undefined; }));
  }

  /** The last snapshot, or the first poll's. */
  async current(): Promise<Snapshot> {
    return this.snapshot ?? this.poll();
  }

  /** Polls now and then every `seconds`. A poll that throws is logged; the last snapshot stands. */
  start(seconds: number): NodeJS.Timeout | undefined {
    const run = () => void this.poll().catch((error) => console.error(`poll: ${(error as Error).message}`));
    run();
    return seconds > 0 ? setInterval(run, seconds * 1000).unref() : undefined;
  }

  private async pollOnce(relist = false): Promise<Snapshot> {
    const { config } = this;
    const at = this.clock().toISOString();
    const [probed, subscribers, checks, publishing] = await Promise.all([
      Promise.all(config.services.map(async (service) => {
        const last = this.tools.get(service.name);
        const lastFork = this.forks.get(service.name);
        const read = await this.installedOf(service, at, relist);
        const now = read?.installed;
        // A deploy since the last check is news now, not in up to an hour.
        const forkFresh = lastFork && lastFork.installed?.commit === now?.commit && Date.parse(at) - Date.parse(lastFork.checked_at) < FORK_SECONDS * 1000;
        const [health, fork, stats] = await Promise.all([
          service.health ? probeHealth(service.health, this.get, at) : undefined,
          !service.fork ? undefined : forkFresh ? lastFork : probeFork(githubRepo(service.upstream)!, service.fork, this.github, at, lastFork, now),
          service.stats ? probeStats(service.stats.url, this.get, at, this.stats.get(service.name)) : undefined,
        ]);
        // After /health, which says whether there's been a deploy since the last listing. While /health is down,
        // the last listing stands, however old: asking a service that's down for its tools tells nothing new.
        const deploy = health?.ok ? deployOf(health) : "";
        const down = !!health && !health.ok && !!last;
        const fresh = down || (!relist && last?.ok && last.ok_at && Date.parse(at) - Date.parse(last.ok_at) < LISTING_SECONDS * 1000
          && deploy === (this.listedAt.get(service.name) ?? ""));
        const tools = !service.mcp ? undefined : service.health && fresh ? last : await probeTools(service.mcp, this.list, at, last);
        if (tools && tools !== last) this.listedAt.set(service.name, deploy);
        if (tools) this.tools.set(service.name, tools);
        if (fork) this.forks.set(service.name, fork);
        // The latest read, not the copy a cached comparison carries: the same commit can be read again with more
        // (an install time, once the server's command gives one), and a read can fail while the comparison stands.
        const forkShown = fork && (read ? { ...fork, ...(now ? { installed: now } : {}), ...(read.error ? { installed_error: read.error } : {}) } : fork);
        if (stats) this.stats.set(service.name, stats);
        return { service, health, tools, fork: forkShown, stats };
      })),
      config.subscribers ? probeSubscribers(config.subscribers.url, this.get, at) : undefined,
      config.checks ? probeChecks(config.checks.url, this.get, at) : undefined,
      config.publishing ? this.publishingOf(config.publishing, at) : undefined,
    ]);
    const services = probed.map(({ service, health, tools, fork, stats }): ServiceState => {
      const up = health ? health.ok : tools?.ok === true;
      const admin = health?.admin ?? service.admin;
      return {
        name: service.name, third_party: service.third_party, up, since: this.store.since(service.name, up, at),
        ...(service.repo ? { repo: service.repo } : {}), ...(admin ? { admin } : {}), ...(uptimeLink(config, service.name) ? { uptime: uptimeLink(config, service.name) } : {}),
        ...(service.public ? { public: service.public } : {}), ...(service.upstream ? { upstream: service.upstream } : {}), ...(fork ? { fork } : {}), ...(stats ? { stats: { ...stats, owner: service.stats!.owner } } : {}), ...(health ? { health } : {}), ...(tools ? { tools } : {}),
      };
    });
    if (config.self) services.push(this.selfRow(at));
    // By name, so a row is where you'd look for it, whatever order the config lists them in.
    services.sort((a, b) => a.name.localeCompare(b.name));
    const portals = await this.portalsOf(services, at, relist);
    let upstream = await this.skillsUpstreamOf(at, relist);
    // A newer tag served now shows in this same poll: its findings, its rows, and its numbers against GitHub.
    if (await this.autoSync(services, upstream, at, relist)) upstream = await this.skillsUpstreamOf(at, true);
    const issues = await this.issuesOf(at, relist);
    const findings = findFindings(config, services, subscribers, checks, this.store, at, this.skills, portals, upstream, issues, publishing?.instances);
    this.store.save();
    this.snapshot = {
      suite: config.suite, ...(config.portal ? { portal: config.portal } : {}), polled_at: at, services, ...(config.uptime ? { uptime: config.uptime.url } : {}),
      ...(publishing ? { publishing } : {}), ...(subscribers ? { subscribers } : {}), ...(checks ? { checks } : {}),
      tools_total: toolsTotal(services, this.skills, !!config.self), ...(config.tool_budget !== undefined ? { tool_budget: config.tool_budget } : {}),
      ...(config.portals ? { portals: config.portals.map((p): PortalRow => {
        const read = portals?.ok ? portals.portals.find((r) => r.name === p.name) : undefined;
        return { name: p.name, ...(p.hostname ? { hostname: p.hostname } : {}), skills: p.skills, groups: toolGroupCounts(p.groups), ...(read ? { found: read.found } : {}) };
      }) } : {}),
      ...(portals ? { portals_read: { ok: portals.ok, checked_at: portals.checked_at } } : {}),
      ...(this.skills ? { skills: {
        version: this.skills.version, names: this.skills.skills.map((s) => s.name),
        tools_checked: Object.values(this.skills.toolsUsed ?? {}).flat().length,
        list: skillRows(this.skills, services, config),
        ...(this.skills.groups ? { groups: this.skills.groups.map(({ name, about }) => ({ name, ...(about ? { about } : {}) })) } : {}),
        ...(upstream ? { upstream } : {}),
        ...(config.skills?.auto_sync ? { sync: this.syncView() } : {}),
        ...(this.skills.workarounds ? { workarounds: this.skills.workarounds.map((w): WorkaroundRow => {
          const issue = w.issue ? issues[w.issue] : undefined;
          return { ...w, ...(issue?.state ? { issue_state: issue.state } : {}),
            ...(issue?.state === "closed" ? { issue_state_reason: issue.state_reason ?? null } : {}) };
        }) } : {}),
      } } : {}),
      findings,
    };
    return this.snapshot;
  }

  private async publishingOf({ app, repo, instances }: PublishingConfig, at: string): Promise<NonNullable<Snapshot["publishing"]>> {
    return {
      app, ...(repo ? { repo } : {}),
      instances: await Promise.all(instances.map(async ({ health: url, ...instance }): Promise<ServiceState> => {
        const health = await probeHealth(url, this.get, at);
        const uptime = uptimeLink(this.config, instance.name);
        return { ...instance, repo: repo ?? app, third_party: false, up: health.ok, since: this.store.since(instance.name, health.ok, at), ...(uptime ? { uptime } : {}), health };
      })),
    };
  }

  /**
   * skills.auto_sync: serves the repository's highest tag when it's above the one served, and passes the safety gate.
   * A tag held back isn't fetched again until something the gate looked at changes, or on a poll by hand; a fetch
   * that failed is tried again hourly. A tag up to the one rolled back from (skip_tag) is left alone. True when
   * the skills served changed.
   */
  private async autoSync(services: ServiceState[], upstream: SkillsUpstream | undefined, at: string, relist: boolean): Promise<boolean> {
    const { config } = this;
    if (!this.syncSkills || !config.skills || !upstream?.ok || !upstream.latest_tag) return false;
    const tag = upstream.latest_tag;
    const active = this.skills?.version.ref;
    const state = this.store.skills();
    // What a deploy (a newer seed) or an earlier sync has overtaken is no longer held back.
    const above = (t: string) => !active || compareTags(t, active) > 0;
    if (state.blocked && !above(state.blocked.tag)) this.store.skills({ blocked: undefined });
    if (state.failed && !above(state.failed.tag)) this.store.skills({ failed: undefined });
    if (!above(tag.name)) return false;
    if (state.skip_tag && !(compareTags(tag.name, state.skip_tag) > 0)) return false;
    const basis = gateBasis(config, services);
    const b = state.blocked;
    if (!relist && b && b.tag === tag.name && b.commit === tag.commit && b.basis === basis) return false;
    const f = state.failed;
    if (!relist && f && f.tag === tag.name && f.commit === tag.commit && Date.parse(at) - Date.parse(f.at) < FORK_SECONDS * 1000) return false;
    const result = await this.syncSkills(
      { repo: config.skills.repo, tag: tag.name, commit: tag.commit, at },
      (candidate) => gateProblems(config, services, candidate), this.skills,
    );
    if (result.status === "failed") {
      this.store.skills({ failed: { tag: tag.name, commit: tag.commit, at, error: result.error } });
      return false;
    }
    if (result.status === "blocked") {
      this.store.skills({ blocked: {
        tag: tag.name, commit: tag.commit, checked_at: at, basis,
        reasons: result.problems.map((p) => p.reason), fixes: [...new Set(result.problems.map((p) => p.fix))],
      }, failed: undefined });
      return false;
    }
    this.skills = result.skills;
    this.store.skills({ last_sync: { from: active ?? "none", to: tag.name, at }, blocked: undefined, failed: undefined, skip_tag: undefined });
    return true;
  }

  /** What the pages show of auto-sync. */
  private syncView(): SkillsSyncData & { rollback_to?: string } {
    const back = this.rollbackTarget();
    return { ...this.store.skills(), ...(back ? { rollback_to: back } : {}) };
  }

  /** The synced tag a rollback would serve: the highest below the one served. */
  rollbackTarget(): string | undefined {
    return this.config.skills?.auto_sync ? this.live?.previous(this.skills?.version.ref) : undefined;
  }

  /**
   * Serves the synced tag below the one served, and skips tags up to the highest one rolled back from until a later
   * one ships or auto-sync is resumed. Waits for a running poll, so a sync can't land after it. Returns the tag served.
   */
  async rollbackSkills(): Promise<string> {
    await this.running?.catch(() => undefined);
    const from = this.skills?.version.ref;
    const to = this.rollbackTarget();
    const set = to ? this.live!.load(to) : undefined;
    if (!to || !set) throw new Error("There is no earlier synced tag to roll back to.");
    // Never lowered: rolled back from v0.5.2 and then from v0.5.1, v0.5.2 is still unwanted.
    const before = this.store.skills().skip_tag;
    const skip = from && (!before || compareTags(from, before) > 0) ? from : before;
    this.live!.point(to);
    this.skills = set;
    this.skillsUpstream = undefined;
    this.store.skills({
      ...(skip ? { skip_tag: skip } : {}), last_sync: { from: from ?? "none", to, at: this.clock().toISOString(), rollback: true },
      blocked: undefined, failed: undefined,
    });
    return to;
  }

  /** Lets auto-sync take the latest tag again, rolled back from or held back: the next poll fetches it afresh. */
  resumeSkills(): void {
    this.store.skills({ skip_tag: undefined, blocked: undefined, failed: undefined });
  }

  /** The served skills against their repository on GitHub, checked every FORK_SECONDS, or now on a poll by hand. */
  private async skillsUpstreamOf(at: string, relist: boolean): Promise<SkillsUpstream | undefined> {
    if (!this.skills) return undefined;
    const last = this.skillsUpstream;
    if (last && !relist && Date.parse(at) - Date.parse(last.checked_at) < FORK_SECONDS * 1000) return last;
    this.skillsUpstream = await probeSkillsUpstream(this.skills.version, this.github, at, last);
    return this.skillsUpstream;
  }

  /** The issues the skills' workarounds link to, each read every FORK_SECONDS (or now, on a poll by hand), by URL. */
  private async issuesOf(at: string, relist: boolean): Promise<Record<string, IssueState>> {
    const urls = [...new Set((this.skills?.workarounds ?? []).flatMap((w) => (w.issue ? [w.issue] : [])))];
    await Promise.all(urls.map(async (url) => {
      const last = this.issues.get(url);
      if (last && !relist && Date.parse(at) - Date.parse(last.checked_at) < FORK_SECONDS * 1000) return;
      this.issues.set(url, await probeIssue(url, this.github, at, last));
    }));
    return Object.fromEntries(urls.flatMap((url) => { const i = this.issues.get(url); return i ? [[url, i]] : []; }));
  }

  /** What the portals expose, read from Cloudflare every PORTALS_SECONDS, or now on a poll by hand. */
  private async portalsOf(services: ServiceState[], at: string, relist: boolean): Promise<PortalsState | undefined> {
    const { config } = this;
    if (!this.cloudflare || !config.portals) return undefined;
    if (this.portals && !relist && Date.parse(at) - Date.parse(this.portals.checked_at) < PORTALS_SECONDS * 1000) return this.portals;
    const self = `${config.suite}-ops-mcp`;
    const known = [...config.services, { name: self, ...(config.self?.portal_server ? { portal_server: config.self.portal_server } : {}) }];
    const listing = (name: string) => { const t = services.find((s) => s.name === name)?.tools; return t?.ok ? t.names : name === self ? ownToolNames(this.skills) : undefined; };
    this.portals = await readPortals(config.portals, known, listing, this.cloudflare, at);
    return this.portals;
  }

  /**
   * The commit a fork's server has installed, read every INSTALLED_SECONDS (or now, on a poll by hand). A failed
   * read keeps the last commit read, with the error, even across a restart (the store keeps it); undefined for a
   * service with nowhere to read it from.
   */
  private async installedOf(service: ServiceConfig, at: string, relist: boolean) {
    const source = service.fork?.installed;
    if (!source) return undefined;
    const last = this.installed.get(service.name);
    if (last && !relist && Date.parse(at) - Date.parse(last.tried_at) < INSTALLED_SECONDS * 1000) return last;
    let next: { installed?: Installed; error?: string; tried_at: string };
    try {
      const installed = { ...await this.readInstalled(source), read_at: at };
      this.store.installed(service.name, installed);
      next = { installed, tried_at: at };
    } catch (error) {
      const kept = last?.installed ?? this.store.installed(service.name);
      next = { ...(kept ? { installed: kept } : {}), error: (error as Error).message ?? String(error), tried_at: at };
    }
    this.installed.set(service.name, next);
    return next;
  }

  /**
   * This server, as it knows itself: up while it can answer at all (when it can't, nothing shows this row), its
   * version and deploy from deployed.json, and its own tools. The same findings apply as to any service: a deploy
   * from a branch or an unclean checkout.
   */
  private selfRow(at: string): ServiceState {
    const { suite, self } = this.config;
    const name = `${suite}-ops-mcp`;
    const deployed = this.deployed();
    return {
      name, third_party: false, up: true, since: this.store.since(name, true, at),
      ...(self!.repo ? { repo: self!.repo } : {}), ...(self!.admin ? { admin: self!.admin } : {}), ...(uptimeLink(this.config, name) ? { uptime: uptimeLink(this.config, name) } : {}), ...(self!.public ? { public: self!.public } : {}),
      health: { ok: true, version: VERSION, ...(deployed ? { deployed } : {}), checked_at: at },
      tools: {
        ok: true, names: ownToolNames(this.skills), version: VERSION, checked_at: at, ok_at: at,
        descriptions: ownDescriptions(this.config, !!this.skills), instructions: instructionsFor(this.config, !!this.skills),
      },
    };
  }
}
