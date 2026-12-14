import fs from "node:fs";
import path from "node:path";
import { type SuiteConfig, portalOf, skillsPortal } from "./config.js";
import { COST_KINDS, toolSections, workaroundsError } from "./skill-tree.mjs";

/**
 * The skills this release carries: a copy of the skills repository at a pinned ref, put in ./skills by
 * tools/vendor-skills.mjs at deploy. Read once at start; nothing is fetched at run time. They're served to
 * clients that can't install skills, and their tool list is checked against what the services list.
 */

export interface SkillsVersion { repo?: string; ref: string; commit?: string; dirty?: boolean; at?: string }
export interface Skill {
  name: string; description: string; files: string[];
  /** What its Markdown puts in backticks, in all its files (shared references too): the tools it may call, among field names. */
  mentioned: string[];
  /** What SKILL.md itself puts in backticks, without the references every skill carries. */
  own: string[];
}
/** One group of skills, as skill-groups.json orders them: its name, a line on what it's for, and its skills. */
export interface SkillGroup { name: string; about?: string; skills: string[] }

export interface SkillSet {
  dir: string;
  version: SkillsVersion;
  skills: Skill[];
  /** tools-used.json's used: the tools the skills call, by service, whichever portal they're in (the suite config
   *  says that). Undefined when that ref has no such file. */
  toolsUsed?: Record<string, string[]>;
  /** tools-used.json's mentioned: tools the skills' text names but no skill calls (to tell the owner a tool exists),
   *  by service. Watched for renames, but no skill needs them in a portal. */
  toolsMentioned?: Record<string, string[]>;
  /** Every `name` or `name_like_this` the skills' Markdown puts in backticks: tool names among field names. */
  mentioned: string[];
  /** skill-groups.json: the skills in groups, in the order they're shown. Undefined at a ref with none. */
  groups?: SkillGroup[];
  /** workarounds.json: where the skills route around a tool, worst first (byCost). Undefined at a ref with none. */
  workarounds?: Workaround[];
}

/** What a workaround costs: see COST_KINDS. */
export type CostKind = keyof typeof COST_KINDS;
export { COST_KINDS };

/**
 * One place the skills route around a tool, from workarounds.json: the service and tools at fault, what's wrong,
 * what the skills do instead, what would let them stop, what it costs, the skill files that carry it, and the
 * issue asking for the fix, if one is filed.
 */
export interface Workaround {
  id: string; service: string; tools: string[]; problem: string; workaround: string; wanted: string;
  cost: CostKind[]; in: string[]; issue?: string;
}

const COST_ORDER = Object.keys(COST_KINDS) as CostKind[];
const worst = (w: Workaround) => Math.min(...w.cost.map((c) => COST_ORDER.indexOf(c)));

/** Worst first: by the worst of its costs (silent-miss first), then by how many skill files carry it. */
export const byCost = (a: Workaround, b: Workaround) => worst(a) - worst(b) || b.in.length - a.in.length || a.id.localeCompare(b.id);

/** Costs that harm the finished piece, not only the run: these want an issue filed. */
export const hurtsProduct = (w: Workaround) => w.cost.includes("silent-miss") || w.cost.includes("degraded");

export class SkillError extends Error {}

/** Larger than any skill file should be; a file over it isn't sent whole into a context window. */
const MAX_BYTES = 200_000;

function filesUnder(dir: string, prefix = ""): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? filesUnder(path.join(dir, entry.name), relative) : entry.isFile() ? [relative] : [];
  }).sort();
}

/** The skills in `dir`, or undefined when this release carries none. */
export function loadSkills(dir: string): SkillSet | undefined {
  let version: SkillsVersion;
  try { version = JSON.parse(fs.readFileSync(path.join(dir, "version.json"), "utf8")) as SkillsVersion; } catch { return undefined; }
  const mentioned = new Set<string>();
  const skills = fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, "SKILL.md"))).sort().map((name): Skill => {
    const files = filesUnder(path.join(dir, name));
    const all = new Set<string>();
    const own = new Set<string>();
    for (const file of files.filter((f) => f.endsWith(".md"))) {
      for (const m of fs.readFileSync(path.join(dir, name, file), "utf8").matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)*)`/g)) {
        mentioned.add(m[1]);
        all.add(m[1]);
        if (file === "SKILL.md") own.add(m[1]);
      }
    }
    const front = fs.readFileSync(path.join(dir, name, "SKILL.md"), "utf8").match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
    return {
      name, description: front.match(/^description: (.*)$/m)?.[1]?.trim() ?? "", files: ["SKILL.md", ...files.filter((f) => f !== "SKILL.md")],
      mentioned: [...all].sort(), own: [...own].sort(),
    };
  });
  let toolsUsed: Record<string, string[]> | undefined, toolsMentioned: Record<string, string[]> | undefined;
  try {
    const sections = toolSections(JSON.parse(fs.readFileSync(path.join(dir, "tools-used.json"), "utf8")));
    toolsUsed = sections?.used;
    toolsMentioned = sections?.mentioned;
  } catch { /* A ref from before the file existed: the drift check says so instead of passing. */ }
  const groups = readGroups(dir);
  const workarounds = readWorkarounds(dir);
  return {
    dir, version, skills, ...(toolsUsed ? { toolsUsed } : {}), ...(toolsMentioned ? { toolsMentioned } : {}),
    mentioned: [...mentioned].sort(), ...(groups ? { groups } : {}), ...(workarounds ? { workarounds } : {}),
  };
}

/** How the skills relate to a tool, as tools-used.json says: they call it, or their text only names it. */
export type ToolUsage = "used" | "mentioned";

/** Each tool tools-used.json has, by service, with its usage. */
export function toolUsageMap(set: Pick<SkillSet, "toolsUsed" | "toolsMentioned"> | undefined): Record<string, Record<string, ToolUsage>> {
  const map: Record<string, Record<string, ToolUsage>> = {};
  const add = (by: Record<string, string[]> | undefined, usage: ToolUsage) => {
    for (const [service, tools] of Object.entries(by ?? {})) for (const tool of tools) (map[service] ??= {})[tool] ??= usage;
  };
  add(set?.toolsUsed, "used");
  add(set?.toolsMentioned, "mentioned");
  return map;
}

/**
 * The portals besides the skills' own that a skill needs: those the suite config puts the tools it calls in (the
 * used tools its SKILL.md names). Empty for a skill that works in the skills' portal alone.
 */
export function extraPortals(config: SuiteConfig, set: SkillSet, skill: Skill): string[] {
  const home = skillsPortal(config)?.name;
  const names = new Set<string>();
  for (const [service, tools] of Object.entries(set.toolsUsed ?? {})) {
    for (const tool of tools.filter((t) => skill.own.includes(t))) {
      const portal = portalOf(config, service, tool)?.name;
      if (portal && portal !== home) names.add(portal);
    }
  }
  return [...names].sort();
}

/** workarounds.json, worst first; undefined when there's none, or it's malformed (the copy refuses that one). */
function readWorkarounds(dir: string): Workaround[] | undefined {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(path.join(dir, "workarounds.json"), "utf8")); } catch { return undefined; }
  if (workaroundsError(raw)) return undefined;
  return ((raw as { workarounds: Workaround[] }).workarounds).map((w) => ({ ...w })).sort(byCost);
}

/** skill-groups.json ({ "groups": [{ "name", "about", "skills": [...] }] }), keeping only well-formed groups. */
function readGroups(dir: string): SkillGroup[] | undefined {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(path.join(dir, "skill-groups.json"), "utf8")); } catch { return undefined; }
  const list = typeof raw === "object" && raw !== null && Array.isArray((raw as { groups?: unknown }).groups) ? (raw as { groups: unknown[] }).groups : [];
  return list.flatMap((g) => {
    if (typeof g !== "object" || g === null) return [];
    const { name, about, skills } = g as Record<string, unknown>;
    if (typeof name !== "string" || !name.trim() || !Array.isArray(skills)) return [];
    return [{ name: name.trim(), ...(typeof about === "string" && about.trim() ? { about: about.trim() } : {}), skills: skills.filter((k): k is string => typeof k === "string") }];
  });
}

/** One file of a skill. Only files the listing names can be read, so a path can't leave the skill's folder. */
export function readSkillFile(set: SkillSet, name: string, file = "SKILL.md"): string {
  const skill = set.skills.find((s) => s.name === name);
  if (!skill) throw new SkillError(`There is no skill "${name}". The skills are: ${set.skills.map((s) => s.name).join(", ")}.`);
  if (!skill.files.includes(file)) throw new SkillError(`${name} has no file "${file}". Its files are: ${skill.files.join(", ")}.`);
  const body = fs.readFileSync(path.join(set.dir, name, file));
  if (body.includes(0)) throw new SkillError(`${name}/${file} isn't text.`);
  if (body.length > MAX_BYTES) throw new SkillError(`${name}/${file} is ${body.length} bytes, too large to send whole.`);
  return body.toString("utf8");
}

/**
 * A description's first sentence, without the "through the … servers (…)" every skill says: what the skill does,
 * for a line on a page.
 */
export function skillSummary(description: string): string {
  const first = description.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? description;
  return first.replace(/,? through the (?:[\w ]+ )?MCP (?:servers|tools)(?: \([^)]*\))?/, "").replace(/\s+,/g, ",").trim();
}

/** The servers a description says the skill works through ("… MCP servers (holdings, corpus, quote)"), or none. */
export function describedServers(description: string): string[] {
  return description.match(/MCP servers \(([^)]*)\)/)?.[1].split(",").map((s) => s.trim()).filter(Boolean) ?? [];
}

export function versionLabel(v: SkillsVersion): string {
  return `${v.repo ?? "skills"} at ${v.ref}${v.commit ? ` (${v.commit.slice(0, 7)}${v.dirty ? ", with uncommitted changes" : ""})` : ""}`;
}
