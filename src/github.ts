import { compareTags, semverOf } from "./skill-tree.mjs";

/**
 * How far a service's fork has drifted from the project it was forked from, read from GitHub's API: the fork's
 * branch against upstream's latest release and against upstream's default branch. For deciding when to rebase
 * before the next customization; nothing here is wrong in itself, so it is reported, not raised as a finding.
 */

export interface ForkConfig {
  /** The fork, as owner/name. */
  repo: string;
  /** The branch the service runs. */
  branch: string;
}

export interface Comparison { ahead: number; behind: number }

/** The commit the service has installed, as read from the server (installed.ts): when it was installed, if the
 *  server said, and when it was last read. */
export interface Installed { commit: string; installed_at?: string; read_at: string }

export interface ForkState {
  ok: boolean;
  error?: string;
  checked_at: string;
  /** The upstream project, as owner/name. */
  upstream: string;
  repo: string;
  branch: string;
  /** The commit the server has installed. Without one, the comparisons are of the branch's tip. */
  installed?: Installed;
  /** Why the installed commit couldn't be read at the last try (the last one read, if any, stands). */
  installed_error?: string;
  /** Commits on the branch that aren't installed (ahead), and installed ones that aren't on it (behind). */
  undeployed?: Comparison;
  release?: { tag: string; at?: string } & Comparison;
  head?: { branch: string } & Comparison;
}

export type GitHubGet = (path: string) => Promise<unknown>;

/** GET from api.github.com. With GITHUB_TOKEN set it is sent; without, the hourly check is well inside the anonymous limit. */
export const githubGet: GitHubGet = async (path) => {
  const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "authoring-ops-mcp", "x-github-api-version": "2022-11-28" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(`https://api.github.com${path}`, { headers, signal: AbortSignal.timeout(8000) });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`GitHub: HTTP ${response.status}`);
  return response.json();
};

/** owner/name from a github.com project URL, or undefined. */
export function githubRepo(url: string | undefined): string | undefined {
  const m = url?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  return m?.[1];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ref = (s: string) => s.split("/").map(encodeURIComponent).join("/");

/**
 * Compares what the service runs with upstream's latest release and default branch: the installed commit when it
 * could be read, else the branch's tip. With an installed commit, also counts the branch's commits not yet
 * deployed. On failure the last good numbers are kept, marked not ok.
 */
export async function probeFork(upstream: string, fork: ForkConfig, get: GitHubGet, at: string, last?: ForkState, installed?: Installed): Promise<ForkState> {
  const base = { checked_at: at, upstream, repo: fork.repo, branch: fork.branch, ...(installed ? { installed } : {}) };
  const [owner, name] = fork.repo.split("/");
  // A commit is found across the fork network by its sha alone; a branch needs the fork named.
  const running = installed ? installed.commit : `${owner}:${name}:${ref(fork.branch)}`;
  const comparison = async (p: string, what: string): Promise<Comparison> => {
    const c = await get(p);
    if (!isObject(c) || typeof c.ahead_by !== "number" || typeof c.behind_by !== "number") throw new Error(`GitHub can't compare ${what}`);
    return { ahead: c.ahead_by, behind: c.behind_by };
  };
  const compare = (from: string) => comparison(`/repos/${upstream}/compare/${ref(from)}...${running}`, `${fork.repo} with ${upstream} ${from}`);
  try {
    const [repo, release] = await Promise.all([get(`/repos/${upstream}`), get(`/repos/${upstream}/releases/latest`)]);
    if (!isObject(repo) || typeof repo.default_branch !== "string") throw new Error(`GitHub has no project ${upstream}`);
    const tag = isObject(release) && typeof release.tag_name === "string" ? release.tag_name : undefined;
    const published = isObject(release) && typeof release.published_at === "string" ? release.published_at : undefined;
    const [head, sinceRelease, undeployed] = await Promise.all([
      compare(repo.default_branch), tag ? compare(tag) : undefined,
      installed ? comparison(`/repos/${fork.repo}/compare/${installed.commit}...${ref(fork.branch)}`, `${fork.branch} with the installed commit`) : undefined,
    ]);
    return {
      ok: true, ...base, head: { branch: repo.default_branch, ...head },
      ...(tag && sinceRelease ? { release: { tag, ...(published ? { at: published } : {}), ...sinceRelease } } : {}),
      ...(undeployed ? { undeployed } : {}),
    };
  } catch (error) {
    // The last numbers stand only if they were of the same commit.
    const same = last && last.installed?.commit === installed?.commit;
    return {
      ok: false, error: (error as Error).message ?? String(error), ...base,
      ...(same && last.release ? { release: last.release } : {}), ...(same && last.head ? { head: last.head } : {}),
      ...(same && last.undeployed ? { undeployed: last.undeployed } : {}),
    };
  }
}

/** "3 ahead, 12 behind v0.17.2", for a line on a page. */
export function forkLine(f: ForkState): string {
  const c = f.release ?? f.head;
  if (!c) return "";
  const against = f.release ? f.release.tag : `${f.upstream}'s ${f.head!.branch}`;
  return `${c.ahead} ahead, ${c.behind} behind ${against}`;
}

/**
 * How the skills this release serves stand against their repository on GitHub: commits on its default branch not
 * yet served, and its highest vX.Y.Z tag. Tags, not releases: the skills repository tags without publishing
 * GitHub Releases. With a pinned ref this only says when there's something newer; with auto_sync the poller
 * fetches the newer tag (skills-sync.ts).
 */
export interface SkillsUpstream {
  ok: boolean;
  error?: string;
  checked_at: string;
  /** The default branch, with its commits not served (ahead) and served commits not on it (behind). */
  head?: { branch: string } & Comparison;
  /** The highest vX.Y.Z tag, with its commits not served (ahead) and served commits not in it (behind). */
  latest_tag?: { name: string; commit: string } & Comparison;
}

/** The highest vX.Y.Z tag in a GET /repos/{repo}/tags answer. */
export function highestTag(tags: unknown): { name: string; commit: string } | undefined {
  let best: { name: string; commit: string } | undefined;
  for (const t of Array.isArray(tags) ? tags : []) {
    if (!isObject(t) || typeof t.name !== "string" || !isObject(t.commit) || typeof t.commit.sha !== "string") continue;
    if (semverOf(t.name) && (!best || compareTags(t.name, best.name) > 0)) best = { name: t.name, commit: t.commit.sha };
  }
  return best;
}

/**
 * Compares the served skills' commit with the repository's default branch and highest tag. Skipped (undefined)
 * without a repo and commit to compare. On failure the last numbers are kept, marked not ok.
 */
export async function probeSkillsUpstream(
  version: { repo?: string; commit?: string }, get: GitHubGet, at: string, last?: SkillsUpstream,
): Promise<SkillsUpstream | undefined> {
  const { repo, commit } = version;
  if (!repo || !commit) return undefined;
  const compare = async (to: string): Promise<Comparison> => {
    const c = await get(`/repos/${repo}/compare/${commit}...${ref(to)}`);
    if (!isObject(c) || typeof c.ahead_by !== "number" || typeof c.behind_by !== "number") throw new Error(`GitHub can't compare the served skills (${commit.slice(0, 7)}) with ${to}`);
    return { ahead: c.ahead_by, behind: c.behind_by };
  };
  try {
    const [info, tags] = await Promise.all([get(`/repos/${repo}`), get(`/repos/${repo}/tags?per_page=100`)]);
    if (!isObject(info) || typeof info.default_branch !== "string") throw new Error(`GitHub has no project ${repo}`);
    const tag = highestTag(tags);
    const [head, sinceTag] = await Promise.all([
      compare(info.default_branch),
      // The served commit is the tag's: nothing to ask.
      tag ? (tag.commit === commit ? { ahead: 0, behind: 0 } : compare(tag.name)) : undefined,
    ]);
    return { ok: true, checked_at: at, head: { branch: info.default_branch, ...head }, ...(tag && sinceTag ? { latest_tag: { ...tag, ...sinceTag } } : {}) };
  } catch (error) {
    return { ok: false, error: (error as Error).message ?? String(error), checked_at: at, ...(last?.head ? { head: last.head } : {}), ...(last?.latest_tag ? { latest_tag: last.latest_tag } : {}) };
  }
}

/**
 * A GitHub issue's state as last read: open or closed, why it was closed (GitHub's state_reason: completed,
 * not_planned, duplicate, reopened, or null), and when. A read that fails keeps the last state, marked not ok.
 */
export interface IssueState { ok: boolean; state?: "open" | "closed"; state_reason?: string | null; checked_at: string; error?: string }

/** owner/name and number from https://github.com/owner/name/issues/N, or undefined. */
export function githubIssue(url: string): { repo: string; number: number } | undefined {
  const m = url.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/);
  return m ? { repo: m[1], number: Number(m[2]) } : undefined;
}

/** Whether an issue is open or closed. A pull request's URL under /issues/ reads the same way. */
export async function probeIssue(url: string, get: GitHubGet, at: string, last?: IssueState): Promise<IssueState> {
  const issue = githubIssue(url);
  try {
    if (!issue) throw new Error("not a GitHub issue's URL");
    const answer = await get(`/repos/${issue.repo}/issues/${issue.number}`);
    if (!isObject(answer) || (answer.state !== "open" && answer.state !== "closed")) throw new Error(`GitHub has no issue ${issue.repo}#${issue.number}`);
    return { ok: true, state: answer.state, state_reason: typeof answer.state_reason === "string" ? answer.state_reason : null, checked_at: at };
  } catch (error) {
    return { ok: false, ...(last?.state ? { state: last.state } : {}), ...(last?.state_reason !== undefined ? { state_reason: last.state_reason } : {}), checked_at: at, error: (error as Error).message ?? String(error) };
  }
}
