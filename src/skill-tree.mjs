// The skills tree as this server serves it, made the same way at deploy (tools/vendor-skills.mjs, from a checkout)
// and at run time (src/skills-sync.ts, from a GitHub tarball): each skill folder, tools-used.json, and
// skill-groups.json. Plain JavaScript typed by JSDoc, so the deploy script can use it without a build; tsc (allowJs)
// emits it into dist beside the rest.
import fs from "node:fs";
import path from "node:path";

/**
 * "v1.2.3" as [1, 2, 3]; undefined for anything else, pre-releases included.
 * @param {string | undefined} tag
 * @returns {[number, number, number] | undefined}
 */
export function semverOf(tag) {
  const m = typeof tag === "string" ? tag.match(/^v(\d+)\.(\d+)\.(\d+)$/) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/**
 * Above 0 when a is the later vX.Y.Z tag, below when b is, 0 when equal; NaN when either isn't one.
 * @param {string | undefined} a
 * @param {string | undefined} b
 * @returns {number}
 */
export function compareTags(a, b) {
  const x = semverOf(a), y = semverOf(b);
  if (!x || !y) return NaN;
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/**
 * The highest vX.Y.Z among names, or undefined.
 * @param {Iterable<string>} names
 * @returns {string | undefined}
 */
export function highestTagName(names) {
  /** @type {string | undefined} */
  let best;
  for (const n of names) if (semverOf(n) && (best === undefined || compareTags(n, best) > 0)) best = n;
  return best;
}

/**
 * Copies the skills tree at `source` into `out` (which must not exist yet, or be empty): each folder holding a
 * SKILL.md, then tools-used.json and skill-groups.json when there. Returns the skills' names and whether
 * tools-used.json came along. A link to a file inside the tree is copied as the file; a link to a folder, out of
 * the tree, or to nothing stops the copy. Throws when there is no skill; the caller removes `out` on failure.
 * @param {string} source
 * @param {string} out
 * @returns {{ skills: string[], tools_used: boolean }}
 */
export function copySkillTree(source, out) {
  const skills = [];
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (!fs.existsSync(path.join(source, entry.name, "SKILL.md"))) continue;
    // A skill is a folder of its own: a link to one, in the tree or out of it, would be followed, not copied.
    if (!entry.isDirectory()) throw new Error(`${path.join(source, entry.name)} links to a folder; a skill must be a folder of its own.`);
    skills.push(entry.name);
  }
  skills.sort();
  if (!skills.length) throw new Error("no SKILL.md folders found");
  const tree = fs.realpathSync(source);
  fs.mkdirSync(out, { recursive: true });
  for (const skill of skills) copyThrough(tree, path.join(source, skill), path.join(out, skill));
  let toolsUsed = false;
  for (const file of ["tools-used.json", "skill-groups.json"]) {
    const from = path.join(source, file);
    if (!fs.existsSync(from) && !isLink(from)) continue;
    copyFile(tree, from, path.join(out, file));
    if (file !== "tools-used.json") continue;
    // Read from the copy: copyFile has refused a link out of the tree before anything is opened through it.
    let raw;
    try { raw = JSON.parse(fs.readFileSync(path.join(out, file), "utf8")); } catch (error) { throw new Error(`tools-used.json isn't JSON (${error.message}).`); }
    const wrong = toolsUsedError(raw);
    if (wrong) throw new Error(`tools-used.json ${wrong}.`);
    toolsUsed = true;
  }
  return { skills, tools_used: toolsUsed };
}

/** The sections of tools-used.json, each { service: [tool, ...] }. */
const SECTIONS = ["core", "extended", "mentioned"];

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isMap = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * tools-used.json's three sections: `core`, the tools the skills call through their own portal (authoring);
 * `extended`, those they call through another portal added beside it (authoring-ext); and `mentioned`, those their
 * text names but no skill calls (to tell the owner a tool exists). A file from before the sections (tags up to
 * v0.5.1) has the core services at its top level and `named_only` for `mentioned`; it reads the same. Undefined
 * for anything that isn't an object. Shape errors are toolsUsedError's.
 * @param {unknown} raw
 * @returns {{ core: unknown, extended?: unknown, mentioned?: unknown } | undefined}
 */
export function toolSections(raw) {
  if (!isMap(raw)) return undefined;
  if (raw.core !== undefined) return { core: raw.core, extended: raw.extended, mentioned: raw.mentioned };
  const { named_only, extended, ...core } = raw;
  return { core, extended, mentioned: named_only };
}

/**
 * What's wrong with tools-used.json's shape, or undefined: `core` must map at least one service to tool names;
 * `extended` and `mentioned`, when there, map services the same way; and a tool is in one section only. The file is
 * in sections or in the shape from before them (toolSections), not a mix. Anything else would read as an empty
 * list, and a check against an empty list passes whatever the skills call.
 * @param {unknown} raw
 * @returns {string | undefined}
 */
export function toolsUsedError(raw) {
  /** @param {unknown} v @returns {v is string[]} */
  const isNames = (v) => Array.isArray(v) && v.length > 0 && v.every((t) => typeof t === "string" && /^[a-z][a-z0-9_]*$/.test(t));
  if (!isMap(raw)) return "must be { core: { service: [tool, ...] }, extended: {...}, mentioned: {...} }";
  if (raw.core !== undefined) {
    const stray = Object.keys(raw).find((k) => !SECTIONS.includes(k));
    if (stray) return `has ${JSON.stringify(stray)} beside core: its sections are core, extended, and mentioned`;
  } else if (raw.mentioned !== undefined) {
    return "has mentioned but no core: its sections are core, extended, and mentioned";
  }
  const sections = /** @type {{ core: unknown, extended?: unknown, mentioned?: unknown }} */ (toolSections(raw));
  /** @type {Map<string, string>} the section each service's tool was first seen in */
  const seen = new Map();
  for (const section of SECTIONS) {
    const by = sections[/** @type {"core" | "extended" | "mentioned"} */ (section)];
    if (by === undefined) continue;
    if (!isMap(by)) return `${section} must be { service: [tool, ...] }`;
    if (section === "core" && !Object.keys(by).length) return "names no service in core";
    for (const [service, tools] of Object.entries(by)) {
      if (!isNames(tools)) return `${section}.${service} must list tool names`;
      for (const tool of tools) {
        const before = seen.get(`${service} ${tool}`);
        if (before) return `has ${service}'s ${tool} twice (${before} and ${section})`;
        seen.set(`${service} ${tool}`, section);
      }
    }
  }
  return undefined;
}

/**
 * The suite config's skills: { repo, ref } to pin a ref, or { repo, auto_sync: true } to follow the release tags.
 * Shared by the server's config and the deploy's vendor script, so neither takes what the other refuses.
 * @param {unknown} raw
 * @returns {{ repo: string, ref?: string, auto_sync?: boolean }}
 */
export function parseSkillsConfig(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("skills must be { repo, ref } or { repo, auto_sync: true }.");
  const { repo, ref, auto_sync } = /** @type {Record<string, unknown>} */ (raw);
  // It goes into GitHub's URLs, and names the checkout beside this one.
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split("/").some((part) => /^\.+$/.test(part))) {
    throw new Error(`skills.repo must be owner/name, not ${JSON.stringify(repo)}.`);
  }
  if (auto_sync !== undefined && typeof auto_sync !== "boolean") throw new Error("skills.auto_sync must be true or false.");
  if (ref !== undefined && (typeof ref !== "string" || !ref.trim())) throw new Error("skills.ref must be a tag, branch, or commit.");
  if (auto_sync && ref) throw new Error("skills has both ref and auto_sync: pin a ref, or follow the tags, not both.");
  if (!auto_sync && !ref) throw new Error("skills needs a ref to pin, or \"auto_sync\": true to follow the repository's tags.");
  return auto_sync ? { repo, auto_sync: true } : { repo, ref: /** @type {string} */ (ref) };
}

/** @param {string} p */
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

/**
 * Copies a skill's folder. A link to a file is copied as the file, so a skill that links to a shared file stands
 * alone; the link must resolve to a file inside the skills tree, because everything copied can be read through
 * get_skill. A link to a folder, or to anything outside the tree, stops the copy.
 * @param {string} tree
 * @param {string} from
 * @param {string} to
 */
function copyThrough(tree, from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    if (entry.isDirectory()) copyThrough(tree, source, path.join(to, entry.name));
    else if (entry.isFile() || entry.isSymbolicLink()) copyFile(tree, source, path.join(to, entry.name));
  }
}

/**
 * @param {string} tree
 * @param {string} source
 * @param {string} to
 */
function copyFile(tree, source, to) {
  /** @type {string} */
  let real;
  try { real = fs.realpathSync(source); } catch { throw new Error(`${source} is a link to nothing.`); }
  const relative = path.relative(tree, real);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`${source} links outside the skills (to ${real}).`);
  if (!fs.statSync(real).isFile()) throw new Error(`${source} links to a folder; only links to files are copied.`);
  fs.copyFileSync(real, to);
}
