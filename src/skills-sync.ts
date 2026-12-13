import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type SuiteConfig, mergeToolGroups, skillsPortal } from "./config.js";
import { type ServiceState, ownToolNames } from "./findings.js";
import { compareTags, copySkillTree, semverOf } from "./skill-tree.mjs";
import { type SkillSet, loadSkills } from "./skills.js";

/**
 * Skills that follow the repository's release tags while the server runs (skills.auto_sync). A poll that finds a
 * vX.Y.Z tag above the one served fetches it from GitHub, copies it as tools/vendor-skills.mjs would, checks it
 * against the services' tool listings and the skills' portal (checkCandidateSkills), and serves it only if nothing
 * it calls is out of reach. The copies live in their own folder (OPS_SKILLS_LIVE, beside the state file):
 *
 *   <live>/v0.5.1/    one tag's skills, as the deploy's ./skills would hold them
 *   <live>/current -> v0.5.1
 *
 * The deploy still carries its own copy (the seed); at start the later of the two is served (loadActiveSkills).
 */

/** Longest a tarball download may take, and the most it may weigh. */
const DOWNLOAD_MS = 30_000;
const MAX_TARBALL = 20 * 1024 * 1024;
/** Synced tags kept besides the one served, like the deploy's releases. */
const KEEP = 3;

/** Why a fetched tag couldn't be checked at all. `tree` is the tag's own fault (fetching it again won't help);
 *  `download` may pass on the next try. */
export class SyncError extends Error {
  constructor(message: string, readonly kind: "download" | "tree") { super(message); }
}

export interface FetchDeps {
  fetch?: typeof fetch;
  /** Puts the repository's files at the tag under `into`, and returns the folder holding them. The default
   *  downloads GitHub's tarball and unpacks it; tests hand over a tree they made. */
  extract?: (repo: string, tag: string, into: string) => Promise<string>;
  /** When the copy was made, for version.json. */
  at?: string;
}

/** The repository's files at `tag`, from GitHub's tarball, unpacked under `into`: the one folder it holds. */
export async function downloadTag(repo: string, tag: string, into: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "authoring-ops-mcp", "x-github-api-version": "2022-11-28" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const url = `https://api.github.com/repos/${repo}/tarball/refs/tags/${encodeURIComponent(tag)}`;
  let body: Buffer;
  try {
    const response = await fetchImpl(url, { headers, redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_MS) });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const length = Number(response.headers.get("content-length"));
    if (length > MAX_TARBALL) throw new Error(`the tarball is ${length} bytes, over ${MAX_TARBALL}`);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_TARBALL) throw new Error(`the tarball is over ${MAX_TARBALL} bytes`);
      chunks.push(Buffer.from(chunk));
    }
    body = Buffer.concat(chunks);
  } catch (error) {
    throw new SyncError(`GitHub's tarball of ${repo} ${tag}: ${(error as Error).message}`, "download");
  }
  const tarball = path.join(into, "skills.tar.gz");
  const tree = path.join(into, "tree");
  fs.writeFileSync(tarball, body);
  fs.mkdirSync(tree);
  try {
    execFileSync("tar", ["xzf", tarball, "-C", tree, "--no-same-owner", "--no-same-permissions"], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (error) {
    throw new SyncError(`${repo} ${tag}: the tarball won't unpack (${String((error as { stderr?: Buffer }).stderr ?? (error as Error).message).trim()})`, "tree");
  }
  const top = fs.readdirSync(tree, { withFileTypes: true });
  if (top.length !== 1 || !top[0].isDirectory()) throw new SyncError(`${repo} ${tag}: the tarball doesn't hold one folder`, "tree");
  return path.join(tree, top[0].name);
}

/**
 * Fetches `tag` and copies its skills into a staging folder in `liveDir`, with its version.json, then reads them
 * back as the server would. Returns the folder and the skills; the caller renames the folder into place or
 * removes it. Nothing is left behind on failure, and the download's own files never are.
 */
export async function fetchAndMaterializeTag(
  repo: string, tag: string, commit: string, liveDir: string, deps: FetchDeps = {},
): Promise<{ dir: string; skills: SkillSet }> {
  if (!semverOf(tag)) throw new SyncError(`${tag} isn't a vX.Y.Z tag`, "tree");
  fs.mkdirSync(liveDir, { recursive: true });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ops-skills-"));
  const staging = path.join(liveDir, `.staging-${tag}-${randomBytes(4).toString("hex")}`);
  try {
    const source = deps.extract ? await deps.extract(repo, tag, temp) : await downloadTag(repo, tag, temp, deps.fetch);
    try { copySkillTree(source, staging); } catch (error) { throw new SyncError(`${repo} ${tag}: ${(error as Error).message}`, "tree"); }
    fs.writeFileSync(path.join(staging, "version.json"), `${JSON.stringify({ repo, ref: tag, commit, at: deps.at ?? new Date().toISOString() }, null, 2)}\n`);
    const skills = loadSkills(staging);
    if (!skills) throw new SyncError(`${repo} ${tag}: the copy can't be read back`, "tree");
    return { dir: staging, skills };
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** One reason a tag is held back, and who can clear it. */
export interface GateProblem { reason: string; fix: string }

/**
 * What would break if `candidate` were served now: no skills, no tools-used.json, a service the suite doesn't
 * have, a tool a service doesn't list, a tool the skills' portal leaves out, or an extended tool (called through
 * another portal) that no portal's list has. A service's last good listing
 * counts while it's down, so a tag that calls a missing tool can't slip through then; a service never listed
 * is passed over. Empty: safe to serve.
 */
export function gateProblems(config: SuiteConfig, services: ServiceState[], candidate: SkillSet): GateProblem[] {
  const repo = config.self?.repo ?? `${config.suite}-ops-mcp`;
  const skillsRepo = candidate.version.repo ?? "the skills repository";
  if (!candidate.skills.length) return [{ reason: "no SKILL.md folders found", fix: skillsRepo }];
  if (!candidate.toolsUsed) return [{ reason: "no tools-used.json in tag", fix: skillsRepo }];
  const self = `${config.suite}-ops-mcp`;
  const home = skillsPortal(config);
  const inHome = home ? mergeToolGroups(home.groups) : undefined;
  const problems: GateProblem[] = [];
  for (const [name, tools] of Object.entries(candidate.toolsUsed)) {
    const service = services.find((s) => s.name === name);
    if (!service && name !== self) {
      problems.push({ reason: `it calls tools on ${name}, which isn't a service in the ${config.suite} suite`, fix: skillsRepo });
      continue;
    }
    const listed = service ? (service.tools?.ok || service.tools?.ok_at ? service.tools.names : undefined) : ownToolNames(candidate);
    const missing = listed ? tools.filter((t) => !listed.includes(t)) : [];
    if (missing.length) problems.push({ reason: `${name} doesn't list ${missing.join(", ")}`, fix: `${config.services.find((s) => s.name === name)?.repo ?? name}; or ${skillsRepo}` });
    const left = inHome ? tools.filter((t) => !missing.includes(t) && !inHome[name]?.includes(t)) : [];
    if (left.length) problems.push({ reason: `the ${home!.name} portal's list leaves out ${name}'s ${left.join(", ")}`, fix: `${repo} (portals.${home!.name})` });
  }
  // Called through another portal (extended): listed by the service, and in some portal's list, whichever.
  const inAny = config.portals ? mergeToolGroups(Object.fromEntries(config.portals.map((p) => [p.name, mergeToolGroups(p.groups)]))) : undefined;
  for (const [name, tools] of Object.entries(candidate.toolsExtended ?? {})) {
    const service = services.find((s) => s.name === name);
    if (!service && name !== self) {
      problems.push({ reason: `its extended skills call tools on ${name}, which isn't a service in the ${config.suite} suite`, fix: skillsRepo });
      continue;
    }
    const listed = service ? (service.tools?.ok || service.tools?.ok_at ? service.tools.names : undefined) : ownToolNames(candidate);
    const missing = listed ? tools.filter((t) => !listed.includes(t)) : [];
    if (missing.length) problems.push({ reason: `${name} doesn't list ${missing.join(", ")}`, fix: `${config.services.find((s) => s.name === name)?.repo ?? name}; or ${skillsRepo}` });
    const nowhere = inAny ? tools.filter((t) => !missing.includes(t) && !inAny[name]?.includes(t)) : [];
    if (nowhere.length) problems.push({ reason: `no portal's list has ${name}'s ${nowhere.join(", ")}`, fix: `${repo} (portals)` });
  }
  return problems;
}

/** The safety gate, as reasons: empty when the candidate may be served. */
export function checkCandidateSkills(config: SuiteConfig, services: ServiceState[], candidate: SkillSet): string[] {
  return gateProblems(config, services, candidate).map((p) => p.reason);
}

/**
 * What the gate's answer rests on: each service's last good listing and the portals' lists. A tag held back
 * is checked again when this changes (a service deployed with the tool, the portal list given it).
 */
export function gateBasis(config: SuiteConfig, services: ServiceState[]): string {
  const listings = services.map((s) => [s.name, s.tools?.ok || s.tools?.ok_at ? [...s.tools.names].sort() : null]);
  // Every portal: an extended tool held back for want of a list passes once any portal's list has it.
  const portals = config.portals?.map((p) => [p.name, p.skills, mergeToolGroups(p.groups)]) ?? null;
  return createHash("sha256").update(JSON.stringify([listings, portals])).digest("hex").slice(0, 16);
}

export interface SyncRequest { repo: string; tag: string; commit: string; at: string }
export type SyncResult =
  | { status: "synced"; skills: SkillSet }
  | { status: "blocked"; problems: GateProblem[] }
  | { status: "failed"; error: string };
/** Fetches a tag, puts it through the gate, and serves it if it passes. Injectable, so tests need no network. */
export type SyncSkills = (request: SyncRequest, gate: (candidate: SkillSet) => GateProblem[], active: SkillSet | undefined) => Promise<SyncResult>;

/** The synced copies in OPS_SKILLS_LIVE: fetching into them, switching `current`, pruning, and rolling back. */
export class LiveSkills {
  constructor(readonly dir: string, private readonly deps: FetchDeps = {}) {}

  /** The tag folders here, highest first. */
  tags(): string[] {
    let names: string[];
    try { names = fs.readdirSync(this.dir); } catch { return []; }
    return names.filter((n) => semverOf(n) && fs.existsSync(path.join(this.dir, n, "version.json"))).sort((a, b) => compareTags(b, a));
  }

  /** The tag `current` points to, if any. */
  current(): string | undefined {
    try { return fs.readlinkSync(path.join(this.dir, "current")); } catch { return undefined; }
  }

  /** The skills `current` points to, read from the tag's own folder, so a later switch can't change them underfoot. */
  load(tag = this.current()): SkillSet | undefined {
    if (!tag || !semverOf(tag)) return undefined;
    return loadSkills(path.join(this.dir, tag));
  }

  /** The highest tag here below `ref`: where a rollback goes. Cheap, for every poll's page; the rollback itself
   *  reads the tag back and refuses one that won't. */
  previous(ref: string | undefined): string | undefined {
    return this.tags().find((t) => (ref ? compareTags(t, ref) < 0 : true));
  }

  sync: SyncSkills = async (request, gate, active) => {
    this.sweep();
    let fetched: { dir: string; skills: SkillSet };
    try {
      fetched = await fetchAndMaterializeTag(request.repo, request.tag, request.commit, this.dir, { ...this.deps, at: this.deps.at ?? request.at });
    } catch (error) {
      if (error instanceof SyncError && error.kind === "tree") return { status: "blocked", problems: [{ reason: error.message, fix: request.repo }] };
      return { status: "failed", error: (error as Error).message ?? String(error) };
    }
    const problems = gate(fetched.skills);
    if (problems.length) {
      fs.rmSync(fetched.dir, { recursive: true, force: true });
      return { status: "blocked", problems };
    }
    // What was served stays here, so there's always a tag to roll back to: the deploy's seed, the first time. Not
    // serving the new tag without it: a sync that couldn't be undone is tried again later, as a failed download is.
    try {
      if (active) this.adopt(active);
    } catch (error) {
      fs.rmSync(fetched.dir, { recursive: true, force: true });
      return { status: "failed", error: `${active!.version.ref} can't be kept to roll back to: ${(error as Error).message}` };
    }
    this.place(fetched.dir, request.tag);
    this.point(request.tag);
    this.prune();
    return { status: "synced", skills: this.load(request.tag)! };
  };

  /** Points `current` at the tag: a new link beside the old, renamed over it, so a reader sees one or the other. */
  point(tag: string): void {
    const next = path.join(this.dir, "current.new");
    fs.rmSync(next, { force: true });
    fs.symlinkSync(tag, next);
    fs.renameSync(next, path.join(this.dir, "current"));
  }

  /** A copy of skills served from elsewhere (the deploy's seed), under its tag, unless one is here already. Throws
   *  when it can't be made. */
  protected adopt(set: SkillSet): void {
    const tag = set.version.ref;
    if (!semverOf(tag) || path.resolve(set.dir) === path.resolve(this.dir, tag) || fs.existsSync(path.join(this.dir, tag))) return;
    const staging = path.join(this.dir, `.staging-${tag}-${randomBytes(4).toString("hex")}`);
    try {
      fs.cpSync(set.dir, staging, { recursive: true, dereference: true });
      fs.renameSync(staging, path.join(this.dir, tag));
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  /** Renames a staging folder to the tag's, replacing a copy of the same tag (one fetched again after a rollback). */
  private place(staging: string, tag: string): void {
    const final = path.join(this.dir, tag);
    if (fs.existsSync(final)) {
      const old = path.join(this.dir, `.old-${tag}-${randomBytes(4).toString("hex")}`);
      fs.renameSync(final, old);
      fs.renameSync(staging, final);
      fs.rmSync(old, { recursive: true, force: true });
    } else fs.renameSync(staging, final);
  }

  /** Keeps the KEEP highest tags and the one `current` points to. */
  private prune(): void {
    const current = this.current();
    for (const tag of this.tags().slice(KEEP)) if (tag !== current) fs.rmSync(path.join(this.dir, tag), { recursive: true, force: true });
  }

  /** Staging and replaced folders a crash left behind. */
  private sweep(): void {
    let names: string[];
    try { names = fs.readdirSync(this.dir); } catch { return; }
    for (const n of names) if (n.startsWith(".staging-") || n.startsWith(".old-")) fs.rmSync(path.join(this.dir, n), { recursive: true, force: true });
  }
}

/**
 * The skills to serve at start: the deploy's seed or the synced copy, whichever has the later tag, the synced
 * copy on a tie. After a rollback (skip_tag), a seed no later than the tag rolled back from doesn't win: the
 * rollback stands across a restart. Either one alone if only it reads back.
 */
export function loadActiveSkills(seedDir: string, liveDir: string | undefined, skipTag?: string): SkillSet | undefined {
  const seed = loadSkills(seedDir);
  const live = liveDir ? new LiveSkills(liveDir).load() : undefined;
  if (!seed || !live) return live ?? seed;
  const order = compareTags(seed.version.ref, live.version.ref);
  if (!(order > 0)) return live; // later, the same, or not both vX.Y.Z
  if (skipTag && !(compareTags(seed.version.ref, skipTag) > 0)) return live;
  return seed;
}
