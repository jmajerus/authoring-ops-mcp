import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type SuiteConfig, portalOf, skillsPortal } from "./config.js";
import type { Poller, Snapshot } from "./poller.js";
import type { Deployed } from "./probes.js";
import { type SkillSet, SkillError, extraPortals, readSkillFile, versionLabel } from "./skills.js";

export { VERSION } from "./version.js";
import { VERSION } from "./version.js";

/**
 * How this server's text names one of its own tools: plainly when a client of the skills' portal has it, and with
 * the portal it's in when only another portal does, so a client without that portal reads it as optional.
 */
function named(config: SuiteConfig, tool: string): string {
  const home = skillsPortal(config);
  const portal = portalOf(config, `${config.suite}-ops-mcp`, tool);
  return home && portal && portal !== home ? `${tool} (in the ${portal.name} portal)` : tool;
}

/**
 * Short on purpose: the portal joins every server's instructions and cuts the result off at a length, so each
 * sentence here costs another server one. The suite's own routing comes from its config (guidance).
 */
export function instructionsFor(config: SuiteConfig, skills: boolean): string {
  return [
    `The front door to the ${config.suite} suite: which server does what, whether they're working, and the skills written for them.`,
    ...config.guidance,
    `If a tool fails or answers oddly, call status: one row per service (up or down, what it runs), and a line for each open finding with who owns the fix; ${named(config, "findings")} gives each one's detail. This server changes nothing.`,
    ...(skills ? ["Skills are step-by-step procedures for whole tasks (an article, a survey of sources, a check of a draft). If one is installed in this session, use that copy. If none is, list_skills names them and get_skill returns one to follow."] : []),
  ].join("\n");
}

export const instructions = (poller: Poller) => instructionsFor(poller.config, !!poller.skills);

/** What a client reads about each of this server's tools. */
export function ownDescriptions(config: SuiteConfig, skills: boolean): Record<string, string> {
  return {
    status: `Every service in the suite in one answer: up or down and since when, version, deployed branch and commit, how many tools it lists, and, for a service run from a fork, how far the fork is ahead of and behind upstream (checked hourly); each terminology subscriber's lag; each publishing instance (one site's essays or posts), up or down, and how many pieces it has published; the suite's tool total, and how many of those each portal's list holds; and each open finding in a line, with its severity and who owns the fix; ${named(config, "findings")} gives the detail. From the last poll, at most a minute or so old.`,
    findings: "What needs attention across the suite, worst and oldest first: services that are down, deployed from a branch, or deployed with uncommitted changes; subscribers behind or blocked on the terminology; tools the skills call that a service no longer lists, or that no portal's list has; tools in no portal's list yet; text in the skills' portal that names a tool only another portal has; and, with a Cloudflare token, a portal exposing what its list doesn't say; and one line for each cross-service check that isn't passing (the detail is at its link). Each has a severity (fail: wrong now; drift: healing or waiting for a person), who owns the fix, and when it was first seen. With workarounds: true, also the places the skills work around a tool, by service, worst first: what's wrong, what the skills do instead, what's wanted, what it costs, and the issue asking for the fix.",
    ...(skills ? {
      list_skills: `The skills written for the ${config.suite} suite, in groups (writing, research aids, and so on) when the skills have them: each one's name, its group, what it's for and when to use it, its files, and any other portal it needs (extra_portals: some of its tools are there, not here). For a session with no skills installed; an installed copy is the one to use. Fetch one with ${named(config, "get_skill")}.`,
      get_skill: "A skill's instructions (its SKILL.md), or another of its files, as text to follow. Read SKILL.md first; it says when to read the others. A skill may tell you to run a script: without a shell, say so and do the step it describes by hand, or skip it and tell the person what went unchecked.",
    } : {}),
  };
}

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** How many open findings status spells out; the rest are counted. */
const OPEN_SHOWN = 10;

/** The skills repository against what's served, for status: its highest tag and newer commits on its default branch. */
function upstreamOf(u: NonNullable<Snapshot["skills"]>["upstream"]) {
  if (!u) return {};
  return { upstream: {
    ok: u.ok, checked_at: u.checked_at, ...(u.error ? { error: u.error } : {}),
    ...(u.latest_tag ? { latest_tag: u.latest_tag.name, tag_ahead: u.latest_tag.ahead } : {}),
    ...(u.head ? { branch: u.head.branch, branch_ahead: u.head.ahead } : {}),
  } };
}

const owed = (s: Snapshot, service: string) => (s.skills?.workarounds ?? []).filter((w) => w.service === service).length;

/** What a /health says was deployed, in short. */
function deployedOf(health: { deployed?: Deployed } | undefined) {
  const d = health?.deployed;
  return d ? { deployed: {
    ...(d.branch ? { branch: d.branch } : {}), ...(d.commit ? { commit: d.commit.slice(0, 7) } : {}), ...(d.at ? { at: d.at } : {}), ...(d.dirty ? { dirty: true } : {}),
  } } : {};
}

export function statusOf(s: Snapshot) {
  return {
    suite: s.suite,
    polled_at: s.polled_at,
    services: s.services.map((v) => ({
      name: v.name, up: v.up, since: v.since,
      ...(v.health?.version ?? v.tools?.version ? { version: v.health?.version ?? v.tools?.version } : {}),
      ...(v.stats?.libraries.length ? { libraries: v.stats.libraries.map((l) => ({
        library: l.library, items: l.items, collections: l.collections, notes: l.notes, attachments: l.attachments, trashed: l.trashed, synced_at: l.synced_at,
      })) } : {}),
      ...(v.fork ? { fork: {
        repo: v.fork.repo, branch: v.fork.branch, upstream: v.fork.upstream, checked_at: v.fork.checked_at,
        ...(v.fork.installed ? { installed: v.fork.installed } : {}), ...(v.fork.installed_error ? { installed_error: v.fork.installed_error } : {}), ...(v.fork.undeployed ? { undeployed: v.fork.undeployed } : {}),
        ...(v.fork.release ? { release: v.fork.release } : {}), ...(v.fork.head ? { head: v.fork.head } : {}),
        ...(!v.fork.ok ? { error: v.fork.error } : {}),
      } } : {}),
      ...deployedOf(v.health),
      ...(v.tools ? { tools: v.tools.names.length } : {}),
      // The skills' known workarounds for its tools: an oddity an agent meets may be a known one (findings has them).
      ...(owed(s, v.name) ? { workarounds: owed(s, v.name) } : {}),
      ...(v.third_party ? { third_party: true } : {}),
      ...(!v.up ? { error: v.health?.error ?? v.tools?.error } : {}),
    })),
    ...(s.subscribers ? { subscribers: s.subscribers.ok
      ? s.subscribers.items.map((u) => ({ id: u.id, pending: u.pending, blocked: u.blocked, last_seen: u.last_seen }))
      : { error: s.subscribers.error } } : {}),
    ...(s.publishing ? { publishing: { app: s.publishing.app, instances: s.publishing.instances.map((i) => ({
      name: i.name, up: i.up, since: i.since, ...(i.health?.published !== undefined ? { published: i.health.published } : {}), ...(i.public ? { public: i.public } : {}),
      ...deployedOf(i.health), ...(!i.up ? { error: i.health?.error } : {}),
    })) } } : {}),
    ...(s.skills ? { skills: { ref: s.skills.version.ref, ...(s.skills.version.commit ? { commit: s.skills.version.commit.slice(0, 7) } : {}), count: s.skills.names.length, ...upstreamOf(s.skills.upstream) } } : {}),
    tools_total: s.tools_total,
    ...(s.tool_budget !== undefined ? { tool_budget: s.tool_budget } : {}),
    ...(s.portals ? { portals: s.portals.map((p) => ({ name: p.name, ...(p.hostname ? { hostname: p.hostname } : {}), tools: Object.values(p.groups).reduce((n, c) => n + c, 0), groups: p.groups, ...(p.found !== undefined ? { found: p.found } : {}) })) } : {}),
    ...(s.portals_read ? { portals_read: s.portals_read } : {}),
    findings: {
      fail: s.findings.filter((f) => f.severity === "fail").length, drift: s.findings.filter((f) => f.severity === "drift").length,
      // Enough to act on without the findings tool, which may be in another portal: worst and oldest first.
      open: s.findings.slice(0, OPEN_SHOWN).map((f) => ({ severity: f.severity, summary: f.summary, fix: f.fix })),
      ...(s.findings.length > OPEN_SHOWN ? { more: s.findings.length - OPEN_SHOWN } : {}),
    },
  };
}

export function createServer(poller: Poller): McpServer {
  const { suite } = poller.config;
  const server = new McpServer({ name: `${suite}-ops-mcp`, version: VERSION }, { instructions: instructions(poller) });
  const described = ownDescriptions(poller.config, !!(poller.skills || poller.config.skills));

  server.registerTool("status", {
    title: "Suite status",
    description: described.status,
    inputSchema: {},
    annotations: readOnly,
  }, async () => json(statusOf(await poller.current())));

  server.registerTool("findings", {
    title: "Open findings",
    description: described.findings,
    inputSchema: { workarounds: z.boolean().optional().describe("Also list the skills' workarounds for each service's tools: what the skills wish a tool did.") },
    annotations: readOnly,
  }, async ({ workarounds }) => {
    const s = await poller.current();
    const by: Record<string, unknown[]> = {};
    if (workarounds) for (const w of s.skills?.workarounds ?? []) (by[w.service] ??= []).push(w);
    return json({ suite: s.suite, polled_at: s.polled_at, findings: s.findings, ...(workarounds ? { workarounds: by } : {}) });
  });

  // Read at each call, not here: with skills.auto_sync a poll can serve a newer tag while a session is open.
  const served = () => {
    if (!poller.skills) throw new SkillError("No skills are served yet: the server has none to start from, and hasn't fetched any.");
    return poller.skills;
  };
  const failed = (error: unknown) => {
    if (error instanceof SkillError) return { isError: true, content: [{ type: "text" as const, text: error.message }] };
    throw error;
  };
  if (poller.skills || poller.config.skills) {
    server.registerTool("list_skills", {
      title: "List the skills",
      description: described.list_skills!,
      inputSchema: {},
      annotations: readOnly,
    }, () => {
      let skills: SkillSet;
      try { skills = served(); } catch (error) { return failed(error); }
      // In skill-groups.json's order, each with its group, when the release has one.
      const groupOf = (name: string) => skills.groups?.find((g) => g.skills.includes(name))?.name;
      const at = (name: string) => { const i = (skills.groups ?? []).flatMap((g) => g.skills).indexOf(name); return i < 0 ? Infinity : i; };
      // A skill with tools in another portal says which, so a session with only the skills' portal knows up front.
      const listed = [...skills.skills].sort((a, b) => at(a.name) - at(b.name)).map((skill) => {
        const { name, description, files } = skill;
        const group = groupOf(name);
        const extra = extraPortals(poller.config, skills, skill);
        return { name, ...(group ? { group } : {}), description, ...(extra.length ? { extra_portals: extra } : {}), files };
      });
      const groups = skills.groups?.filter((g) => g.skills.some((k) => listed.some((l) => l.name === k)))
        .map(({ name, about }) => ({ name, ...(about ? { about } : {}) }));
      return json({ source: versionLabel(skills.version), ...(groups ? { groups } : {}), skills: listed });
    });

    server.registerTool("get_skill", {
      title: "Get a skill",
      description: described.get_skill!,
      inputSchema: {
        name: z.string().describe("A skill's name, from list_skills"),
        file: z.string().optional().describe("One of the skill's files, from list_skills. Default SKILL.md"),
      },
      annotations: readOnly,
    }, ({ name, file }) => {
      try {
        const skills = served();
        const text = readSkillFile(skills, name, file);
        const others = skills.skills.find((s) => s.name === name)!.files.filter((f) => f !== (file ?? "SKILL.md"));
        const head = `[${name}/${file ?? "SKILL.md"}, from ${versionLabel(skills.version)}. Links in it are to the skill's other files${others.length ? ` (${others.join(", ")})` : ""}: fetch one with get_skill's file.]`;
        return { content: [{ type: "text", text: `${head}\n\n${text}` }] };
      } catch (error) {
        return failed(error);
      }
    });
  }

  return server;
}
