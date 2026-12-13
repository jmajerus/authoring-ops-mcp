#!/usr/bin/env node
// Copies the suite's skills into ./skills, from a checkout of the skills repository: at the ref the suite config
// pins (skills.ref), or, with skills.auto_sync, at the repository's highest vX.Y.Z tag. A release carries that copy
// as its seed: with auto_sync the server then follows newer tags itself (src/skills-sync.ts), and serves whichever
// of the two is later. `npm run deploy` runs this before it packs.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { copySkillTree, highestTagName, parseSkillsConfig } from "../src/skill-tree.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const USAGE = `Usage: npm run skills -- [--ref <tag, branch, or commit>] [--worktree] [--from <checkout>]

  (no flag)     the ref in the suite config (OPS_SUITE, suites/authoring.json), or with auto_sync its highest
                vX.Y.Z tag, from ../<repository's name>
  --ref         another ref, for a look at what a tag would serve
  --worktree    the checkout's files as they are now, committed or not (for development; never deployed)
  --from        the checkout, if it isn't beside this one (or set OPS_SKILLS_CHECKOUT)`;

export function vendorSkills({ ref, worktree = false, from, out = path.join(root, "skills"), suite = process.env.OPS_SUITE ?? path.join(root, "suites/authoring.json") } = {}) {
  const raw = JSON.parse(fs.readFileSync(suite, "utf8")).skills;
  if (raw === undefined) return null;
  // As the server reads it: a pinned ref or auto_sync, and a repository named owner/name.
  let config;
  try { config = parseSkillsConfig(raw); } catch (error) { throw new Error(`${suite}: ${error.message}`); }
  const checkout = from ?? process.env.OPS_SKILLS_CHECKOUT ?? path.join(root, "..", String(config.repo).split("/").pop());
  if (!fs.existsSync(path.join(checkout, ".git"))) throw new Error(`No checkout of ${config.repo} at ${checkout}. Clone it there, or name it with --from.`);
  const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  let source = checkout;
  let version;
  let temp;
  if (worktree) {
    version = { repo: config.repo, ref: "worktree", commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain") !== "" };
  } else {
    const fetchTags = () => { try { git("fetch", "--quiet", "--tags", "origin"); } catch { /* offline, or no origin: said below */ } };
    let wanted = ref ?? config.ref;
    if (!wanted) {
      // auto_sync: the highest tag there is, so the seed is as new as it can be.
      fetchTags();
      wanted = highestTagName(git("tag", "--list", "v*").split("\n"));
      if (!wanted) throw new Error(`${config.repo} has no vX.Y.Z tag in ${checkout}. Tag a release, or pass --ref.`);
    }
    let commit;
    const resolve = () => { try { return git("rev-parse", "--verify", "--quiet", `${wanted}^{commit}`); } catch { return undefined; } };
    commit = resolve();
    // A tag made elsewhere and pushed: fetch the tags once, so bumping skills.ref needs no fetch by hand.
    if (!commit) {
      fetchTags();
      commit = resolve();
    }
    if (!commit) throw new Error(`${config.repo} has no ref ${wanted} in ${checkout}, even after fetching its tags. Tag it (git tag ${wanted}) and push, or pass --ref.`);
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "skills-"));
    const tar = path.join(temp, "skills.tar");
    git("archive", "--format=tar", "-o", tar, commit);
    source = path.join(temp, "tree");
    fs.mkdirSync(source);
    execFileSync("tar", ["xf", tar, "-C", source]);
    version = { repo: config.repo, ref: wanted, commit };
  }

  fs.rmSync(out, { recursive: true, force: true });
  try {
    let copied;
    try { copied = copySkillTree(source, out); } catch (error) {
      throw new Error(`${checkout} at ${version.ref}: ${error.message}`);
    }
    fs.writeFileSync(path.join(out, "version.json"), `${JSON.stringify({ ...version, at: new Date().toISOString() }, null, 2)}\n`);
    return { ...version, ...copied };
  } catch (error) {
    // A copy cut short would be served as if whole.
    fs.rmSync(out, { recursive: true, force: true });
    throw error;
  } finally {
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  try {
    if (argv.includes("--help") || argv.includes("-h")) console.log(USAGE);
    else {
      const r = vendorSkills({ ref: option("--ref"), worktree: argv.includes("--worktree"), from: option("--from") });
      console.log(r ? `skills: ${r.skills.length} from ${r.repo} at ${r.ref} (${r.commit.slice(0, 7)}${r.dirty ? ", uncommitted changes" : ""})${r.tools_used ? "" : "; no tools-used.json at that ref"}` : "The suite config pins no skills.");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
