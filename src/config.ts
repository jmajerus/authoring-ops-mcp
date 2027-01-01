import fs from "node:fs";
import { type ForkConfig, githubRepo } from "./github.js";
import { parseSkillsConfig } from "./skill-tree.mjs";
import type { InstalledSource } from "./installed.js";

/**
 * The suite this server watches. The code names no service: everything it probes comes from this file
 * (suites/<suite>.json, chosen with OPS_SUITE), so a second suite is a second file and a second host.
 */

export interface ServiceConfig {
  name: string;
  /** GET for the health contract (docs/health-contract.md). Without one, a tool listing says whether it's up. */
  health?: string;
  /** The service's MCP endpoint, for its tool listing. */
  mcp?: string;
  /** The repository that owns a fix, as owner/name. */
  repo?: string;
  admin?: string;
  /** The service's own public page, read only: where the public page links its name. */
  public?: string;
  /** Where a third party's project lives, for its page here. */
  upstream?: string;
  /** The fork the service runs, when it isn't upstream's own release: checked hourly against upstream. `installed`
   *  says where to read the commit the server runs; `deploy_command` is what a finding tells the fork's owner to run. */
  fork?: ForkConfig & { installed?: InstalledSource; deploy_command?: string };
  /** Numbers about what the service serves, kept by another service (GET → { libraries: [...] }, as holdings-mcp's /api/zotero/stats). */
  stats?: { url: string; owner: string };
  /** The server's id among Cloudflare's MCP servers, when its hostname (from `public` or `mcp`) doesn't find it. */
  portal_server?: string;
  third_party: boolean;
}

/**
 * One Cloudflare MCP portal and the tools it should expose, in named groups by service (this server is
 * `<suite>-ops-mcp`). The portals are disjoint, and together they hold every tool the suite lists: a client adds
 * a portal to get its tools, and never gets one twice.
 */
export interface PortalConfig {
  name: string;
  /** Its hostname in Cloudflare (authoring.example.com): how its settings are found. Unset: not created yet. */
  hostname?: string;
  /** The portal a working session uses, where the skills run. Exactly one has it. */
  skills: boolean;
  groups: Record<string, Record<string, string[]>>;
}

/**
 * Copies of one app, each in a container of its own with its own data: the sites of a publishing app. They are no
 * services of the suite: no agent connects to them, so there is no tool listing to ask for.
 */
export interface PublishingConfig {
  app: string;
  /** The repository that owns a fix, as owner/name. */
  repo?: string;
  instances: InstanceConfig[];
}
export interface InstanceConfig {
  name: string;
  /** GET for the health contract, with `published`: how many pieces readers can see. */
  health: string;
  /** The app itself, for its author. LAN only. */
  admin?: string;
  /** Where readers find what it publishes. */
  public?: string;
}

export interface SkillsConfig {
  repo: string;
  /** A pinned ref: deploys carry it, and a newer tag is a finding. Never with auto_sync. */
  ref?: string;
  /** Follow the vX.Y.Z tags at run time: each poll that finds a newer one fetches it, checks it, and serves it. */
  auto_sync?: boolean;
}

export interface SuiteConfig {
  suite: string;
  portal?: string;
  /** The portal's total tool count to stay under. Unset: the total is shown and nothing is reported. */
  tool_budget?: number;
  /** The portals and their tools, in the order the pages show them. Each poll checks them against the listings
   *  and the skills' tools-used.json, and, with a Cloudflare token, against what each portal really exposes.
   *  Unset: nothing is checked. */
  portals?: PortalConfig[];
  services: ServiceConfig[];
  publishing?: PublishingConfig;
  /** A terminology registry (GET → { head|version, subscribers: [...] }). */
  subscribers?: { url: string; owner: string; lag_minutes: number; stale_minutes: number };
  /** Cross-service checks kept by another service (GET → { checks: [...] }, as holdings-mcp's /api/checks). */
  checks?: { url: string; owner: string; worklist?: string };
  /** The skills repository, and either the ref a release carries (tools/vendor-skills.mjs copies it in at deploy)
   *  or auto_sync: the server follows the repository's vX.Y.Z tags itself, taking each new one that passes the
   *  safety gate (src/skills-sync.ts). One or the other, never both. */
  skills?: SkillsConfig;
  /** Suite-level routing for an agent, added to this server's MCP instructions. Keep it short: the portal joins
   *  every server's instructions and cuts the result off at a length. */
  guidance: string[];
  /** This server's own row in the services list: its repository, public page, and admin page. Unset: no row. */
  self?: { repo?: string; public?: string; admin?: string; portal_server?: string; health?: string };
  /** Gatus, which checks each service's /health, keeps response times, and sends alerts: its address, and the
   *  group the suite's checks are in. `npm run uptime` writes Gatus's checks from this config; the LAN pages link
   *  them and show their response times. The server never reads it. `public_page` is the public overview's
   *  address, for Gatus to check as a visitor gets it. */
  uptime?: { url: string; group: string; alerts?: string[]; public_page?: string };
}

/** Gatus's key for a service's check: the group and the name, lowercased, each with " /_,.#+&" made "-". */
export const gatusKey = (group: string, name: string) => {
  const clean = (x: string) => x.toLowerCase().replace(/[ /_,.#+&]/g, "-");
  return `${clean(group)}_${clean(name)}`;
};

/** A service's check in Gatus: its page, and the address of its response-time images (`${api}/24h/badge.svg`). */
export function uptimeLink(config: SuiteConfig, service: string): { page: string; api: string } | undefined {
  if (!config.uptime) return undefined;
  const key = encodeURIComponent(gatusKey(config.uptime.group, service));
  return { page: `${config.uptime.url}/endpoints/${key}`, api: `${config.uptime.url}/api/v1/endpoints/${key}/response-times` };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function httpUrl(value: unknown, where: string, required: true): string;
function httpUrl(value: unknown, where: string, required?: false): string | undefined;
function httpUrl(value: unknown, where: string, required = false): string | undefined {
  if (value === undefined && !required) return undefined;
  let url: URL | undefined;
  try { url = new URL(String(value)); } catch { /* reported below */ }
  if (typeof value !== "string" || !url || !/^https?:$/.test(url.protocol)) throw new Error(`${where} must be an http(s) URL, not ${JSON.stringify(value)}.`);
  return value;
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${where} must be a name, not ${JSON.stringify(value)}.`);
  return value.trim();
}

export function parseConfig(raw: unknown): SuiteConfig {
  if (!isObject(raw)) throw new Error("The suite config must be an object.");
  const suite = text(raw.suite, "suite");
  if (!Array.isArray(raw.services) || !raw.services.length) throw new Error("services must list at least one service.");
  const services = raw.services.map((s, i): ServiceConfig => {
    if (!isObject(s)) throw new Error(`services[${i}] must be an object.`);
    const name = text(s.name, `services[${i}].name`);
    const service: ServiceConfig = {
      name, third_party: s.third_party === true,
      health: httpUrl(s.health, `${name}.health`), mcp: httpUrl(s.mcp, `${name}.mcp`), admin: httpUrl(s.admin, `${name}.admin`),
      public: httpUrl(s.public, `${name}.public`), upstream: httpUrl(s.upstream, `${name}.upstream`),
      repo: s.repo === undefined ? undefined : text(s.repo, `${name}.repo`),
      ...(s.portal_server !== undefined ? { portal_server: text(s.portal_server, `${name}.portal_server`) } : {}),
    };
    if (s.fork !== undefined) {
      if (!isObject(s.fork)) throw new Error(`${name}.fork must be { repo, branch }.`);
      const repo = text(s.fork.repo, `${name}.fork.repo`);
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split("/").some((part) => /^\.+$/.test(part))) throw new Error(`${name}.fork.repo must be owner/name, not ${JSON.stringify(repo)}.`);
      if (!githubRepo(service.upstream)) throw new Error(`${name}.fork needs upstream to be a github.com project URL, to compare against.`);
      service.fork = { repo, branch: text(s.fork.branch, `${name}.fork.branch`) };
      if (s.fork.deploy !== undefined) throw new Error(`${name}.fork.deploy is gone: this server no longer deploys forks. Give fork.installed (where to read the commit) and fork.deploy_command instead.`);
      if (s.fork.installed !== undefined) {
        const i = s.fork.installed;
        if (!isObject(i)) throw new Error(`${name}.fork.installed must be { ssh, host_key, venv, package }.`);
        const ssh = text(i.ssh, `${name}.fork.installed.ssh`), host_key = text(i.host_key, `${name}.fork.installed.host_key`), venv = text(i.venv, `${name}.fork.installed.venv`), pkg = text(i.package, `${name}.fork.installed.package`);
        if (!/^[\w.-]+@[\w.-]+$/.test(ssh)) throw new Error(`${name}.fork.installed.ssh must be user@host.`);
        if (!/^\/[\w./-]+$/.test(venv) || !/^[\w.-]+$/.test(pkg)) throw new Error(`${name}.fork.installed has a venv or package that isn't a plain path or name.`);
        if (!/^(ssh-ed25519|ecdsa-sha2-nistp\d+|ssh-rsa) [A-Za-z0-9+/]+=*$/.test(host_key)) throw new Error(`${name}.fork.installed.host_key must be the host's public key ("ssh-ed25519 AAAA…"), as ssh-keyscan or its /etc/ssh/ssh_host_*_key.pub gives it.`);
        service.fork.installed = { ssh, host_key, venv, package: pkg };
      }
      if (s.fork.deploy_command !== undefined) service.fork.deploy_command = text(s.fork.deploy_command, `${name}.fork.deploy_command`);
    }
    if (s.stats !== undefined) {
      if (!isObject(s.stats)) throw new Error(`${name}.stats must be { url, owner }.`);
      service.stats = { url: httpUrl(s.stats.url, `${name}.stats.url`, true), owner: text(s.stats.owner, `${name}.stats.owner`) };
    }
    if (!service.health && !service.mcp) throw new Error(`${name} needs a health or an mcp URL: there is nothing to probe.`);
    return service;
  });
  const twice = services.find((s, i) => services.findIndex((o) => o.name === s.name) !== i);
  if (twice) throw new Error(`services lists ${twice.name} twice.`);
  const publishing = raw.publishing === undefined ? undefined : parsePublishing(raw.publishing, [...services.map((s) => s.name), `${suite}-ops-mcp`]);
  const minutes = (value: unknown, fallback: number, where: string) => {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !(value > 0)) throw new Error(`${where} must be a number of minutes above 0.`);
    return value;
  };
  const budget = raw.tool_budget;
  if (budget !== undefined && budget !== null && (typeof budget !== "number" || !(budget > 0))) throw new Error("tool_budget must be a number above 0.");
  if (raw.session_tools !== undefined || raw.other_tools !== undefined) {
    throw new Error("session_tools and other_tools are now portals: { <portal>: { hostname, skills, groups: { <group>: { service: [tool, ...] } } } }.");
  }
  const portals = parsePortals(raw.portals, suite, services);
  return {
    suite, services,
    portal: httpUrl(raw.portal, "portal"),
    ...(typeof budget === "number" ? { tool_budget: budget } : {}),
    ...(portals ? { portals } : {}),
    ...(publishing ? { publishing } : {}),
    ...(isObject(raw.subscribers) ? { subscribers: {
      url: httpUrl(raw.subscribers.url, "subscribers.url", true), owner: text(raw.subscribers.owner, "subscribers.owner"),
      lag_minutes: minutes(raw.subscribers.lag_minutes, 30, "subscribers.lag_minutes"),
      stale_minutes: minutes(raw.subscribers.stale_minutes, 60, "subscribers.stale_minutes"),
    } } : {}),
    ...(isObject(raw.checks) ? { checks: {
      url: httpUrl(raw.checks.url, "checks.url", true), owner: text(raw.checks.owner, "checks.owner"),
      ...(raw.checks.worklist !== undefined ? { worklist: httpUrl(raw.checks.worklist, "checks.worklist", true) } : {}),
    } } : {}),
    ...(raw.skills !== undefined ? { skills: parseSkills(raw.skills) } : {}),
    ...(isObject(raw.self) ? { self: {
      ...(raw.self.repo !== undefined ? { repo: text(raw.self.repo, "self.repo") } : {}),
      ...(raw.self.public !== undefined ? { public: httpUrl(raw.self.public, "self.public", true) } : {}),
      ...(raw.self.admin !== undefined ? { admin: httpUrl(raw.self.admin, "self.admin", true) } : {}),
      ...(raw.self.portal_server !== undefined ? { portal_server: text(raw.self.portal_server, "self.portal_server") } : {}),
      ...(raw.self.health !== undefined ? { health: httpUrl(raw.self.health, "self.health", true) } : {}),
    } } : {}),
    guidance: Array.isArray(raw.guidance) ? raw.guidance.map((line, i) => text(line, `guidance[${i}]`)) : [],
    ...(raw.uptime !== undefined ? { uptime: parseUptime(raw.uptime, suite) } : {}),
  };
}

/** `taken` has the services' names: what is kept between polls, and each check in Gatus, goes by name. */
function parsePublishing(raw: unknown, taken: string[]): PublishingConfig {
  if (!isObject(raw) || !Array.isArray(raw.instances) || !raw.instances.length) throw new Error("publishing must be { app, repo, instances: [{ name, health, admin, public }] }, with at least one instance.");
  const names = new Set(taken);
  return {
    app: text(raw.app, "publishing.app"), ...(raw.repo !== undefined ? { repo: text(raw.repo, "publishing.repo") } : {}),
    instances: raw.instances.map((i, at): InstanceConfig => {
      const where = `publishing.instances[${at}]`;
      if (!isObject(i)) throw new Error(`${where} must be { name, health, admin, public }.`);
      const name = text(i.name, `${where}.name`);
      if (names.has(name)) throw new Error(`${name} is listed twice: an instance needs a name that no service or other instance has.`);
      names.add(name);
      const admin = httpUrl(i.admin, `${name}.admin`), site = httpUrl(i.public, `${name}.public`);
      return { name, health: httpUrl(i.health, `${name}.health`, true), ...(admin ? { admin } : {}), ...(site ? { public: site } : {}) };
    }),
  };
}

/** In src/skill-tree.mjs, so the deploy's vendor script checks the same. */
const parseSkills = (raw: unknown): SkillsConfig => parseSkillsConfig(raw);

function parseUptime(raw: unknown, suite: string): { url: string; group: string; alerts?: string[]; public_page?: string } {
  if (!isObject(raw)) throw new Error("uptime must be { url, group }.");
  if (raw.monitors !== undefined) throw new Error("uptime.monitors is gone: Gatus finds each check by its group and name. Give uptime.group.");
  if (raw.alerts !== undefined && !Array.isArray(raw.alerts)) throw new Error("uptime.alerts must list Gatus alert provider types, such as [\"ntfy\"].");
  return {
    url: httpUrl(raw.url, "uptime.url", true).replace(/\/+$/, ""), group: raw.group === undefined ? suite : text(raw.group, "uptime.group"),
    ...(Array.isArray(raw.alerts) && raw.alerts.length ? { alerts: raw.alerts.map((a, i) => text(a, `uptime.alerts[${i}]`)) } : {}),
    ...(raw.public_page !== undefined ? { public_page: httpUrl(raw.public_page, "uptime.public_page", true) } : {}),
  };
}

/** Groups of tools as one list by service, whatever group each tool is in. */
export function mergeToolGroups(groups: Record<string, Record<string, string[]>> | undefined): Record<string, string[]> {
  const merged: Record<string, string[]> = {};
  for (const byService of Object.values(groups ?? {})) {
    for (const [name, tools] of Object.entries(byService)) (merged[name] ??= []).push(...tools);
  }
  return merged;
}

/** The portal the skills run in, if the config has portals. */
export const skillsPortal = (config: SuiteConfig) => config.portals?.find((p) => p.skills);

function parsePortals(value: unknown, suite: string, services: ServiceConfig[]): PortalConfig[] | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value) || !Object.keys(value).length) throw new Error("portals must be { <portal>: { hostname, skills, groups } }.");
  const known = [...services.map((s) => s.name), `${suite}-ops-mcp`];
  const seen = new Map<string, string>();
  const portals = Object.entries(value).map(([name, p]): PortalConfig => {
    if (!isObject(p)) throw new Error(`portals.${name} must be { hostname, skills, groups }.`);
    const where = `portals.${name}`;
    let hostname: string | undefined;
    if (p.hostname !== undefined) {
      hostname = text(p.hostname, `${where}.hostname`).toLowerCase();
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(hostname)) throw new Error(`${where}.hostname must be a hostname (authoring.example.com), not a URL.`);
    }
    if (!isObject(p.groups) || !Object.keys(p.groups).length) throw new Error(`${where}.groups must be { group: { service: [tool, ...] } }.`);
    const groups = Object.fromEntries(Object.entries(p.groups).map(([group, byService]) => {
      if (!isObject(byService)) throw new Error(`${where}.groups.${group} must be { service: [tool, ...] }.`);
      return [group, Object.fromEntries(Object.entries(byService).map(([service, tools]) => {
        if (!known.includes(service)) throw new Error(`${where}.groups.${group} names ${service}, which isn't a service in the ${suite} suite.`);
        if (!Array.isArray(tools) || !tools.length) throw new Error(`${where}.groups.${group}.${service} must list at least one tool.`);
        const list = tools.map((t, i) => text(t, `${where}.groups.${group}.${service}[${i}]`));
        for (const tool of list) {
          const before = seen.get(`${service} ${tool}`);
          if (before) throw new Error(`${service}'s ${tool} is listed twice (${before} and ${name}.${group}): the portals share no tools.`);
          seen.set(`${service} ${tool}`, `${name}.${group}`);
        }
        return [service, list];
      }))];
    })) as Record<string, Record<string, string[]>>;
    return { name, ...(hostname ? { hostname } : {}), skills: p.skills === true, groups };
  });
  if (portals.filter((p) => p.skills).length !== 1) throw new Error(`Exactly one portal must have "skills": true: the one a working session uses.`);
  const twice = portals.find((p, i) => p.hostname && portals.findIndex((o) => o.hostname === p.hostname) !== i);
  if (twice) throw new Error(`Two portals have the hostname ${twice.hostname}.`);
  return portals;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SuiteConfig {
  const file = env.OPS_SUITE ?? "suites/authoring.json";
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { throw new Error(`OPS_SUITE (${file}): ${(error as Error).message}`); }
  try { return parseConfig(raw); } catch (error) { throw new Error(`${file}: ${(error as Error).message}`); }
}

/** The portal whose list has a service's tool; undefined when none does, or the suite has no portals. */
export function portalOf(config: SuiteConfig, service: string, tool: string): PortalConfig | undefined {
  return config.portals?.find((p) => Object.values(p.groups).some((by) => by[service]?.includes(tool)));
}
