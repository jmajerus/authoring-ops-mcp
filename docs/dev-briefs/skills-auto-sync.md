### Spec: Live auto-sync for `authoring-skills` release tags

**Goal:** Eliminate the manual `skills.ref` bump + commit + deploy cycle in `authoring-ops-mcp` whenever `authoring-skills` cuts a new `vX.Y.Z` tag. The ops server watches GitHub for newer semver tags (already polled hourly and on **Poll now**), downloads and validates the new tag into `/var/lib/authoring-ops-mcp/skills/`, activates it atomically if all portal and service tool-list checks pass, and offers one-click rollback on `/admin`. You only touch `authoring-ops-mcp` when a skill genuinely needs a new tool added to a portal.

---

#### 1. Suite configuration (`src/config.ts`, `suites/authoring.json`)
Update `SuiteConfig["skills"]` so `ref` becomes optional and `auto_sync` opts into live tag syncing:

```ts
skills?: {
  repo: string;
  /** Optional explicit pin (disables auto_sync unless auto_sync is omitted/false). */
  ref?: string;
  /** When true, Poller automatically fetches and activates newer vX.Y.Z tags that pass the safety gate. */
  auto_sync?: boolean;
};
```

In `suites/authoring.json`:
```json
"skills": {
  "repo": "jmajerus/authoring-skills",
  "auto_sync": true
}
```

Validation in `loadConfig()`:
- Require `skills.repo` to match `/^[\w.-]+\/[\w.-]+$/` (since it's used in GitHub tarball URLs).
- Reject `auto_sync: true` paired with an explicit `ref` (either pin a ref, or follow tags — never ambiguous).
- If neither `ref` nor `auto_sync: true` is set, throw a clear config error.

---

#### 2. On-disk layout & startup loading (`src/skills.ts`, `src/cli.ts`)
`deploy/authoring-ops-mcp.service` already sets `ReadWritePaths=/var/lib/authoring-ops-mcp` and `PrivateTmp=yes`, so no systemd or `deploy/provision.sh` permission changes are needed.

- **Bundled seed** (`OPS_SKILLS`, default `./skills` / `/opt/authoring-ops-mcp/current/skills`): still packed into every deploy by `tools/vendor-skills.mjs` as the offline fallback.
- **Live synced store** (`OPS_SKILLS_LIVE`, default `path.join(path.dirname(stateFile()), "skills")` → `/var/lib/authoring-ops-mcp/skills` on the LXC; disabled when `Store` has no file, e.g. `ops status` and unit tests unless injected):
  - `<liveDir>/<tag>/` — materialized skill tree (`<skill>/SKILL.md` + files, `tools-used.json`, `skill-groups.json`, `version.json`), byte-identical in layout to `vendor-skills.mjs`.
  - `<liveDir>/current` — relative symlink to `<tag>` (e.g. `v0.5.1`), flipped atomically via `symlinkSync(tag, current.new)` + `renameSync(current.new, current)`.
  - Keep the **3 newest** synced tag directories (plus whatever `current` points to) and prune older ones, mirroring `/opt/authoring-ops-mcp/releases/*`.
- **Startup selection** (`loadActiveSkills(seedDir, liveDir)`):
  - Load `seed = loadSkills(seedDir)` and `live = liveDir ? loadSkills(path.join(liveDir, "current")) : undefined`.
  - If both exist and both have semver `vX.Y.Z` refs, pick whichever has the higher semver (preferring `live` on ties, or if a rollback pin in `Store` explicitly holds an earlier tag active). Otherwise prefer `live ?? seed`.

---

#### 3. Shared tree materializer & tarball fetcher (`src/skills-sync.ts`, `tools/vendor-skills.mjs`)
Extract the safe tree-copy logic (`copyThrough` / `copyFile` with `realpathSync` escape guards rejecting symlinks outside the tree or to directories) into a shared helper so deploy-time seeding and runtime syncing behave identically.

Add `fetchAndMaterializeTag(repo, tag, commit, liveDir, deps)` in `src/skills-sync.ts`:
- Downloads `https://api.github.com/repos/${repo}/tarball/refs/tags/${encodeURIComponent(tag)}` using `fetch` with:
  - Standard headers (`user-agent: authoring-ops-mcp`, `accept: application/vnd.github+json`, plus `GITHUB_TOKEN` if set).
  - Timeout (`30_000` ms) and response body size cap (`20 * 1024 * 1024` bytes) before writing to a temp file under `os.tmpdir()`.
- Extracts with `execFileSync("tar", ["xzf", tarball, "-C", extractDir])` (GNU `tar` is Debian `Essential`, already on the LXC). Finds the single top-level extracted directory (`jmajerus-authoring-skills-<sha>`).
- Materializes into `<liveDir>/.staging-${tag}-${random}` via the shared copy helper, writes `version.json` (`{ repo, ref: tag, commit, at }`), and runs `loadSkills(stagingDir)` to validate structure.
- Always removes temp dirs in `finally`. On any failure, removes the staging dir so `<liveDir>` never holds a partial copy.

Also update `tools/vendor-skills.mjs`:
- When `skills.ref` is omitted in `suites/authoring.json`, auto-fetch tags (`git fetch --quiet --tags origin`) and resolve the highest semver `vX.Y.Z` tag in the local checkout (using the same semver comparison as `highestTag` in `src/github.ts`).
- `--ref <ref>` and `--worktree` continue to work as overrides.

---

#### 4. Safety gate before activation (`src/skills-sync.ts`, `src/findings.ts`)
Before flipping `<liveDir>/current` to a candidate `SkillSet`, check it against the current poll's `config` and `services` using a pure helper `checkCandidateSkills(config, services, candidate): string[]` returning blocking reasons:

1. `candidate.skills.length === 0` → block (`"no SKILL.md folders found"`).
2. `!candidate.toolsUsed` → block (`"no tools-used.json in tag"`).
3. **Unknown service** (`skills:service:*`): any service in `candidate.toolsUsed` isn't in `config.services`.
4. **Missing live tool** (`skills:missing:*`): for each service whose last tool listing is `ok`, any tool in `candidate.toolsUsed[service]` not in `service.tools.names`.
   *(Note: if a service is currently down / listing not `ok`, skip its live-tool check rather than blocking unrelated skill updates — `skillFindings` already uses this rule.)*
5. **Portal tool-list gap** (`portal-list:skill:*`): when `skillsPortal(config)` exists, any tool in `candidate.toolsUsed` that isn't in `mergeToolGroups(home.groups)[service]`.

**When `reasons.length === 0` (passes):**
- Atomically rename staging dir to `<liveDir>/<tag>` (replacing if re-fetching the same tag after a rollback), flip `<liveDir>/current` → `<tag>`, prune older tag dirs beyond 3.
- Swap `poller.skills = candidate` in memory.
- Update `skillsUpstream` in place so `latest_tag.ahead = 0` for the new commit (avoiding a redundant GitHub compare call), clear any prior `blocked` record, and record `{ synced_at, from, to }` in `Store`.

**When `reasons.length > 0` (blocked):**
- Keep serving the existing `poller.skills` and remove the staging dir.
- Persist `blocked: { tag, commit, checked_at, reasons }` in `Store` so hourly polls **do not** re-download the tarball while the same commit is blocked.
- Re-evaluate automatically when any of these occur:
  - A newer tag appears on GitHub.
  - Any service's tool listing changes (new deploy of a backend MCP server).
  - The user clicks **Poll now** (`relist = true`).

---

#### 5. Persistent state (`src/store.ts`)
Extend `Data` in `src/store.ts` with an optional `skills` block (backwards-compatible with existing `state.json`):

```ts
skills?: {
  /** Last successful live sync, shown briefly on /skills and /admin. */
  last_sync?: { from: string; to: string; at: string };
  /** Highest tag that failed the safety gate, to avoid re-downloading hourly. */
  blocked?: { tag: string; commit: string; checked_at: string; reasons: string[] };
  /** Tag explicitly rolled back from via /admin; auto-sync skips tags <= this semver until a newer tag ships or the user clicks Resume. */
  skip_tag?: string;
};
```

---

#### 6. Poller integration & findings (`src/poller.ts`, `src/findings.ts`)
- Make `Poller.skills` mutable (`skills: SkillSet | undefined`, initialized from `deps.skills`).
- Accept an optional `syncSkills` dependency on `PollerDeps` (defaulting to the live tarball syncer when `config.skills?.auto_sync` and `liveDir` are set; injectable in tests with zero network or `tar` calls).
- Inside `pollOnce(relist)`:
  1. Probe services, portals, and `skillsUpstream` (as today).
  2. If `config.skills?.auto_sync`, `upstream?.ok`, and `upstream.latest_tag` has strictly higher semver than `this.skills?.version.ref` (and strictly higher than `store.skills()?.skip_tag`):
     - Skip if `store.skills()?.blocked` matches `latest_tag.commit` and `!relist` and no service tool list changed since `blocked.checked_at`.
     - Otherwise run the sync & safety gate. On success, `this.skills` updates before `findFindings(...)` and `skillRows(...)` run, so the very same poll's snapshot reflects the new tag.
- Findings (`src/findings.ts`):
  - When `config.skills?.auto_sync` is `true`:
    - If a newer tag is **blocked**, emit `skills:sync-blocked` (`severity: "drift"`, listing the exact missing tool(s) and naming `portals.<home>` or the service as `fix`).
    - If a newer tag is **skipped due to manual rollback** (`skip_tag`), emit `skills:sync-paused` (`severity: "drift"`, `"Auto-sync skipped vX.Y.Z after rollback; resume on /admin or ship a newer tag"`).
    - Do **not** emit `"bump skills.ref and deploy"` when `auto_sync` is enabled.
  - When `auto_sync` is off (explicit `skills.ref` pin), keep the existing `skills:newer-tag` finding unchanged.

---

#### 7. Hot-reload in MCP & `/admin` rollback controls (`src/mcp.ts`, `src/server.ts`, `src/dashboard.ts`)
- **`src/mcp.ts`**: Read `poller.skills` dynamically inside the `list_skills` and `get_skill` tool handlers rather than capturing `const skills = poller.skills` once at `createServer()` time. (Streamable HTTP already creates a server per request; this keeps stdio consistent too. Register the tools whenever `poller.skills || poller.config.skills` is configured.)
- **`src/server.ts`** (LAN-only, same `fromThisSite(req, true)` CSRF guard as `/admin/poll`):
  - `POST /admin/skills/rollback` — finds the previous valid tag directory in `<liveDir>/`, flips `<liveDir>/current` back to it, sets `store.skills.skip_tag` to the rejected tag so the next poll won't immediately re-apply it, updates `poller.skills`, runs `poller.pollByHand()`, and redirects `303` to `/admin`.
  - `POST /admin/skills/resume` — clears `skip_tag` (and `blocked`), runs `poller.pollByHand()` (which immediately syncs the latest tag if it passes the gate), and redirects `303` to `/admin`.
- **`src/dashboard.ts`**:
  - On `/skills`: show the active ref and, when auto-synced, a quiet note (`Auto-synced from GitHub tags` + last sync timestamp if recorded). If `blocked`, show the exact blocking reason inline below the upstream line.
  - On `/admin`: next to **Poll now**, show:
    - **Roll back skills to `<prev>`** when a previous tag directory exists in `<liveDir>/`.
    - **Resume auto-sync (`<latest>`)** when `skip_tag` is active.

---

#### 8. Tests (`tests/ops.test.ts`)
Using injected `syncSkills` / temp `liveDir` (no network required):
1. **Clean auto-sync**: newer semver tag `v0.5.1` detected → downloaded, validated, `current` symlink flipped, `poller.skills`, `snapshot.skills`, `/health`, and `list_skills` all immediately serve `v0.5.1` with zero findings.
2. **Blocked by portal list**: `v0.6.0` adds a tool not in `portals.authoring` → held back on `v0.5.1`, staging dir cleaned up, `skills:sync-blocked` drift finding names the missing tool, second hourly poll does **not** re-fetch the same commit, manual poll (`relist = true`) or updated portal list retries.
3. **Blocked by missing service tool**: `v0.6.0` calls a tool a live service doesn't list → held back cleanly.
4. **Symlink escape guard**: tarball with a symlink pointing outside the repo root is rejected without modifying `current`.
5. **Rollback & skip**: `POST /admin/skills/rollback` flips `current` back to `v0.5.0`, records `skip_tag: "v0.5.1"`, subsequent poll stays on `v0.5.0` with `skills:sync-paused`; once `v0.5.2` appears (or `POST /admin/skills/resume`), auto-sync resumes and applies it.
6. **Startup precedence**: `loadActiveSkills(seed, live)` picks `live` when `live >= seed`, falls back to `seed` when `live` is absent or corrupt, and respects `seed` if a deploy bundles a newer tag than an old `live` dir.
7. **Pinned mode backwards compatibility**: config with explicit `skills.ref` and no `auto_sync` keeps the existing `skills:newer-tag` finding and never syncs at runtime.
