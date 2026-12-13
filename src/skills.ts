import fs from "node:fs";
import path from "node:path";
import { type SuiteConfig, portalOf, skillsPortal } from "./config.js";
import { toolSections } from "./skill-tree.mjs";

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
  /** tools-used.json's core: the tools the skills call through their own portal, by service. Undefined when that
   *  ref has no such file. */
  toolsUsed?: Record<string, string[]>;
  /** tools-used.json's extended: tools the skills call through another portal than theirs (authoring-ext, added
   *  beside it), by service. Checked like toolsUsed, but needed in some portal, not in the skills' own. */
  toolsExtended?: Record<string, string[]>;
  /** tools-used.json's mentioned: tools the skills' text names but no skill calls (to tell the owner a tool exists),
   *  by service. Watched for renames, but no skill needs them in a portal. */
  toolsMentioned?: Record<string, string[]>;
  /** Every `name` or `name_like_this` the skills' Markdown puts in backticks: tool names among field names. */
  mentioned: string[];
  /** skill-groups.json: the skills in groups, in the order they're shown. Undefined at a ref with none. */
  groups?: SkillGroup[];
}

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
  let toolsUsed: Record<string, string[]> | undefined, toolsMentioned: Record<string, string[]> | undefined, toolsExtended: Record<string, string[]> | undefined;
  // A section as { service: [tool, ...] } (lists only), or undefined when it's absent or holds nothing.
  const section = (value: unknown) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const by = Object.fromEntries(Object.entries(value).filter(([, tools]) => Array.isArray(tools)).map(([service, tools]) => [service, (tools as unknown[]).map(String)]));
    return Object.keys(by).length ? by : undefined;
  };
  try {
    const sections = toolSections(JSON.parse(fs.readFileSync(path.join(dir, "tools-used.json"), "utf8")));
    if (sections) {
      toolsUsed = section(sections.core) ?? {};
      toolsExtended = section(sections.extended);
      toolsMentioned = section(sections.mentioned);
    }
  } catch { /* A ref from before the file existed: the drift check says so instead of passing. */ }
  const groups = readGroups(dir);
  return {
    dir, version, skills, ...(toolsUsed ? { toolsUsed } : {}), ...(toolsExtended ? { toolsExtended } : {}), ...(toolsMentioned ? { toolsMentioned } : {}),
    mentioned: [...mentioned].sort(), ...(groups ? { groups } : {}),
  };
}

/** Which section of tools-used.json a tool is in: called through the skills' portal, through another, or only named. */
export type ToolSection = "core" | "extended" | "mentioned";

/** What each section means, for a cell's title on the pages. */
export const SECTION_TITLES: Record<ToolSection, string> = {
  core: "core: the skills call it through their own portal",
  extended: "extended: the skills call it through another portal, added beside theirs",
  mentioned: "mentioned: the skills' text names it, but no skill calls it",
};

/** Each tool tools-used.json has, by service, with its section. */
export function toolSectionMap(set: Pick<SkillSet, "toolsUsed" | "toolsExtended" | "toolsMentioned"> | undefined): Record<string, Record<string, ToolSection>> {
  const map: Record<string, Record<string, ToolSection>> = {};
  const add = (by: Record<string, string[]> | undefined, section: ToolSection) => {
    for (const [service, tools] of Object.entries(by ?? {})) for (const tool of tools) (map[service] ??= {})[tool] ??= section;
  };
  add(set?.toolsUsed, "core");
  add(set?.toolsExtended, "extended");
  add(set?.toolsMentioned, "mentioned");
  return map;
}

/** Every tool the skills call, by service: through their own portal (core) and through another (extended). */
export function calledTools(set: Pick<SkillSet, "toolsUsed" | "toolsExtended"> | undefined): Record<string, string[]> {
  const all: Record<string, string[]> = {};
  for (const by of [set?.toolsUsed, set?.toolsExtended]) {
    for (const [service, tools] of Object.entries(by ?? {})) all[service] = [...new Set([...(all[service] ?? []), ...tools])];
  }
  return all;
}

/**
 * The portals besides the skills' own that a skill needs: those holding the extended tools its SKILL.md names. Empty
 * for a skill that works in the skills' portal alone.
 */
export function extraPortals(config: SuiteConfig, set: SkillSet, skill: Skill): string[] {
  const home = skillsPortal(config)?.name;
  const names = new Set<string>();
  for (const [service, tools] of Object.entries(set.toolsExtended ?? {})) {
    for (const tool of tools.filter((t) => skill.own.includes(t))) {
      const portal = portalOf(config, service, tool)?.name;
      if (portal && portal !== home) names.add(portal);
    }
  }
  return [...names].sort();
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
