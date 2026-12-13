// The skills tree as this server serves it, made the same way at deploy (tools/vendor-skills.mjs, from a checkout)
// and at run time (src/skills-sync.ts, from a GitHub tarball): each skill folder, tools-used.json,
// skill-groups.json, and workarounds.json. Plain JavaScript typed by JSDoc, so the deploy script can use it without a build; tsc (allowJs)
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
 * SKILL.md, then tools-used.json, skill-groups.json, and workarounds.json when there. Returns the skills' names and whether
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
  /** @type {Record<string, (raw: unknown) => string | undefined>} the files whose shape is checked, and how */
  const checked = { "tools-used.json": toolsUsedError, "workarounds.json": workaroundsError };
  for (const file of ["tools-used.json", "skill-groups.json", "workarounds.json"]) {
    const from = path.join(source, file);
    if (!fs.existsSync(from) && !isLink(from)) continue;
    copyFile(tree, from, path.join(out, file));
    if (!checked[file]) continue;
    // Read from the copy: copyFile has refused a link out of the tree before anything is opened through it.
    let raw;
    try { raw = JSON.parse(fs.readFileSync(path.join(out, file), "utf8")); } catch (error) { throw new Error(`${file} isn't JSON (${error.message}).`); }
    const wrong = checked[file](raw);
    if (wrong) throw new Error(`${file} ${wrong}.`);
    if (file === "tools-used.json") toolsUsed = true;
  }
  return { skills, tools_used: toolsUsed };
}

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isMap = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** @param {unknown} v @returns {v is string[]} */
const isNames = (v) => Array.isArray(v) && v.length > 0 && v.every((t) => typeof t === "string" && /^[a-z][a-z0-9_]*$/.test(t));

/**
 * tools-used.json read into its two lists, { service: [tool, ...] } each: `used`, the tools the skills call, and
 * `mentioned`, those their text names but no skill calls, to tell the owner a tool exists (undefined when there are
 * none). Which portal a tool is in is the suite config's to say, not this file's. Undefined for a file with no
 * `used` section, so it reads as no list, not an empty one; entries that aren't lists are passed over. Shape errors are toolsUsedError's.
 * @param {unknown} raw
 * @returns {{ used: Record<string, string[]>, mentioned?: Record<string, string[]> } | undefined}
 */
export function toolSections(raw) {
  if (!isMap(raw) || !isMap(raw.used)) return undefined;
  /** @param {unknown} value */
  const lists = (value) => Object.fromEntries(Object.entries(isMap(value) ? value : {})
    .filter(([, tools]) => Array.isArray(tools)).map(([service, tools]) => [service, /** @type {unknown[]} */ (tools).map(String)]));
  const mentioned = lists(raw.mentioned);
  return { used: lists(raw.used), ...(Object.keys(mentioned).length ? { mentioned } : {}) };
}

/**
 * What's wrong with tools-used.json's shape, or undefined: `used` must map at least one service to tool names;
 * `mentioned`, when there, maps services the same way; nothing else is in the file; and a tool is listed once.
 * Anything else would read as an empty list, and a check against an empty list passes whatever the skills call.
 * @param {unknown} raw
 * @returns {string | undefined}
 */
export function toolsUsedError(raw) {
  if (!isMap(raw)) return "must be { used: { service: [tool, ...] }, mentioned: { service: [tool, ...] } }";
  const stray = Object.keys(raw).find((k) => k !== "used" && k !== "mentioned");
  if (stray) return `has ${JSON.stringify(stray)}: its sections are used and mentioned`;
  if (raw.used === undefined) return "has no used section";
  /** @type {Map<string, string>} the section each service's tool was first seen in */
  const seen = new Map();
  for (const section of ["used", "mentioned"]) {
    const by = raw[section];
    if (by === undefined) continue;
    if (!isMap(by)) return `${section} must be { service: [tool, ...] }`;
    if (section === "used" && !Object.keys(by).length) return "names no service in used";
    for (const [service, tools] of Object.entries(by)) {
      if (!isNames(tools)) return `${section}.${service} must list tool names`;
      for (const tool of tools) {
        const before = seen.get(`${service} ${tool}`);
        if (before) return `has ${service}'s ${tool} twice (${before === section ? `in ${section}` : `${before} and ${section}`})`;
        seen.set(`${service} ${tool}`, section);
      }
    }
  }
  return undefined;
}

/**
 * What a workaround costs, each kind with what it means: whom it falls on, and how. In the order the pages sort
 * by, the worst for the finished piece first.
 */
export const COST_KINDS = {
  "silent-miss": "an agent that skips the workaround gets a wrong or empty answer, and nothing says so: the finished piece suffers",
  degraded: "even with the workaround, the result is worse than a fixed tool would give",
  judgment: "the agent decides something the tool could decide for it",
  manual: "the owner does something by hand",
  "extra-call": "every run makes calls a correct tool would make unnecessary",
  context: "the agent reads instructions or results it otherwise wouldn't",
};

/**
 * What's wrong with workarounds.json's shape, or undefined: { workarounds: [entry, ...] }, each entry with a unique
 * kebab-case id; a service; its tools, a list of names; problem, workaround, and wanted, each a sentence; cost, a
 * list of COST_KINDS; in, the files that carry it, a list; and, when there, issue, a GitHub issue's URL. Whether
 * the tools and files match the skills is the skills repository's test; this is what the server needs to show it.
 * @param {unknown} raw
 * @returns {string | undefined}
 */
export function workaroundsError(raw) {
  if (!isMap(raw) || !Array.isArray(raw.workarounds)) return "must be { workarounds: [ { id, service, tools, problem, workaround, wanted, cost, in }, ... ] }";
  const stray = Object.keys(raw).find((k) => k !== "workarounds");
  if (stray) return `has ${JSON.stringify(stray)} beside workarounds`;
  const ids = new Set();
  const text = (/** @type {unknown} */ v) => typeof v === "string" && v.trim() !== "";
  for (const [i, entry] of raw.workarounds.entries()) {
    if (!isMap(entry)) return `workarounds[${i}] must be an object`;
    const id = entry.id;
    if (typeof id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) return `workarounds[${i}] needs a kebab-case id`;
    if (ids.has(id)) return `has the id ${id} twice`;
    ids.add(id);
    if (!text(entry.service)) return `${id} needs a service`;
    if (!isNames(entry.tools)) return `${id}'s tools must list tool names`;
    for (const field of ["problem", "workaround", "wanted"]) if (!text(entry[field])) return `${id} needs ${field}`;
    const cost = entry.cost;
    if (!Array.isArray(cost) || !cost.length) return `${id}'s cost must list one or more of ${Object.keys(COST_KINDS).join(", ")}`;
    const unknown = cost.find((c) => typeof c !== "string" || !Object.hasOwn(COST_KINDS, c));
    if (unknown !== undefined) return `${id}'s cost has ${JSON.stringify(unknown)}: the kinds are ${Object.keys(COST_KINDS).join(", ")}`;
    if (!Array.isArray(entry.in) || !entry.in.length || !entry.in.every(text)) return `${id}'s in must list the files that carry it`;
    if (entry.issue !== undefined && (typeof entry.issue !== "string" || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/.test(entry.issue))) {
      return `${id}'s issue must be a GitHub issue's URL`;
    }
    const known = ["id", "service", "tools", "problem", "workaround", "wanted", "cost", "in", "issue"];
    const extra = Object.keys(entry).find((k) => !known.includes(k));
    if (extra) return `${id} has ${JSON.stringify(extra)}: its fields are ${known.join(", ")}`;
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
