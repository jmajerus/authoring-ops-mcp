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
  const skills = fs.readdirSync(source).filter((d) => fs.existsSync(path.join(source, d, "SKILL.md"))).sort();
  if (!skills.length) throw new Error("no SKILL.md folders found");
  const tree = fs.realpathSync(source);
  fs.mkdirSync(out, { recursive: true });
  for (const skill of skills) copyThrough(tree, path.join(source, skill), path.join(out, skill));
  let toolsUsed = false;
  for (const file of ["tools-used.json", "skill-groups.json"]) {
    const from = path.join(source, file);
    if (!fs.existsSync(from) && !isLink(from)) continue;
    copyFile(tree, from, path.join(out, file));
    if (file === "tools-used.json") toolsUsed = true;
  }
  return { skills, tools_used: toolsUsed };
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
