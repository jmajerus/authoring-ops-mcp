### Spec: Dashboard awareness for upstream `authoring-skills`

**Goal:** Keep `skills.ref` explicitly pinned in `suites/authoring.json` (preserving reproducible deploys and rollbacks), while having `authoring-ops-mcp` check `jmajerus/authoring-skills` on GitHub once an hour and surface newer tags or commits on the dashboard (and optionally as a drift finding when a new release tag exists).

#### 1. GitHub probe (`src/github.ts`)
Add a `SkillsUpstream` type and `probeSkillsUpstream(version, get, at, last?)` helper, reusing `githubGet` and the same last-good-value fallback pattern as `probeFork`:

```ts
export interface SkillsUpstream {
  ok: boolean;
  error?: string;
  checked_at: string;
  /** Default branch (e.g. "main") and how far ahead/behind it is vs. the deployed commit. */
  head?: { branch: string; ahead: number; behind: number };
  /** Highest semver `v*` tag in the repo, if any, and whether it differs from the deployed commit/ref. */
  latest_tag?: { name: string; commit: string; ahead: number; behind: number };
}
```

- Skip when `version.repo` or `version.commit` is missing.
- Fetch in parallel:
  - `GET /repos/${repo}` → `default_branch`
  - `GET /repos/${repo}/tags?per_page=100` → pick the highest semver `vX.Y.Z` tag (important: `authoring-skills` uses git tags like `v0.3.2` and may not create GitHub Releases, so don't rely solely on `/releases/latest`).
- Compare deployed commit against upstream:
  - `GET /repos/${repo}/compare/${version.commit}...${default_branch}` → `ahead_by` = commits on `main` not yet served; `behind_by` = commits in the deployed copy not on `main`.
  - If `latest_tag` exists and `latest_tag.commit !== version.commit`, compare `${version.commit}...${latest_tag.name}` (skip the extra API call when the SHAs match).
- On error, keep `last`’s `head`/`latest_tag` with `ok: false, error` (matching `probeFork`).

#### 2. Poller & Snapshot (`src/poller.ts`)
- Cache `skillsUpstream: SkillsUpstream | undefined` on `Poller`, refreshed every `FORK_SECONDS` (3600s) or immediately on manual poll (`relist = true`).
- Attach `upstream?: SkillsUpstream` to `Snapshot.skills`.

#### 3. Findings (`src/findings.ts`)
- **Unshipped commits on `main` (no newer tag)**: informational only — **do not** raise a finding (same philosophy as `zotero-mcp`'s `ForkState`, so work in progress on `main` doesn't turn the dashboard amber).
- **Newer `v*` tag exists** (`latest_tag.ahead > 0` and `latest_tag.name !== version.ref`): raise a single `drift` finding:
  - `id`: `"skills:newer-tag"`
  - `severity`: `"drift"`
  - `fix`: `${config.self?.repo ?? `${config.suite}-ops-mcp`} (bump skills.ref to ${latest_tag.name} and deploy)`
  - `summary`: `The skills repository has ${latest_tag.name} (${latest_tag.ahead} commit${latest_tag.ahead === 1 ? "" : "s"} ahead of ${version.ref}); bump skills.ref and deploy to serve it.`
- Update `skillsState()` in `src/dashboard.ts` so `skills:newer-tag` shows a clear stale pill (e.g. `pill("stale", `${tag} available`)`) without conflating it with tool-list or grouping drift.

#### 4. Dashboard & MCP `status` (`src/dashboard.ts`, `src/mcp.ts`)
- On the Skills page (and Skills card on the overview), show a compact line right below the summary when `s.skills.upstream` is present:
  - If a newer tag exists: link to `https://github.com/${repo}/compare/${version.commit}...${latest_tag.name}` — e.g. `Newer tag v0.4.0 (5 commits ahead of v0.3.2)`.
  - Else if `head.ahead > 0`: link to `https://github.com/${repo}/compare/${version.commit}...${head.branch}` — e.g. `3 commits on main not yet served`.
  - Else if `upstream.ok`: quiet `Up to date with main` (or omit to keep it minimal).
- Include `skills.upstream` summary in `status` (`src/mcp.ts`) alongside the existing skills version.

#### 5. Small deploy-side quality-of-life fixes (`tools/deploy.mjs`, `tools/vendor-skills.mjs`)
- **Fix ordering in `tools/deploy.mjs`**: run `vendorSkills()` **before** `npm test` so `tests/ops.test.ts` checks the newly vendored `skills/tools-used.json` against `suites/authoring.json`’s `portals.authoring.groups.core` *before* packing and shipping.
- **Auto-fetch in `tools/vendor-skills.mjs`**: when `wanted` isn't found locally (or behind a `--fetch` flag), run `git -C <checkout> fetch --tags origin` before resolving `wanted^{commit}` so bumping `skills.ref` after tagging works without a manual `git fetch` in `../authoring-skills`.

#### 6. Tests (`tests/ops.test.ts`)
- Mock `github` in `Poller` tests to verify:
  - Deployed commit == `main` & latest tag → `upstream.ok`, no `skills:newer-tag` finding.
  - `main` ahead by 2 commits, no newer tag → shown on `skillsPage` with compare link, **no** finding raised.
  - Newer semver tag `v0.4.0` ahead by 3 commits → `skills:newer-tag` drift finding raised, `skillsPage` shows tag + compare link, `skillsState` shows `v0.4.0 available`.
  - GitHub API error → last good `upstream` kept with `ok: false`, no crash or false finding.