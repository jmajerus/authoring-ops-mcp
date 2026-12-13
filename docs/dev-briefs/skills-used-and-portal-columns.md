### Spec: Separate portal ownership from skill usage (`tools-used.json` `{ used, mentioned }` + dashboard columns)

**Goal:** Give each repository a single, clear responsibility:
- **`authoring-ops-mcp` (`suites/authoring.json`)** owns which portal exposes each tool (`authoring` vs. `authoring-ext`).
- **`authoring-skills` (`tools-used.json`)** only declares how the skills relate to tools — **used** (called by a skill) vs. **mentioned** (named in skill prose, never called) — without knowing or duplicating which portal a tool lives in.
- **Dashboard tool tables** reflect that split directly: **Portal** comes from `suites/authoring.json`, and **Skills** shows `✓` (used), `mentioned`, or blank.

**Rollout order (as implemented):** a coordinated cutover, without backwards compatibility, since the suite has one user. `authoring-skills` moves `tools-used.json` to `{ used, mentioned }` and tags it first (`v0.7.1`); this change is then deployed. Tags up to `v0.7.0` are refused by `npm run skills` and by auto-sync, so a rollback can't go back past `v0.7.1`.

---

#### 1. `tools-used.json` schema (`src/skill-tree.mjs` & `src/skills.ts`)

Target format in `authoring-skills`:
```json
{
  "used": {
    "holdings-mcp": ["find_work", "get_work"],
    "corpus-mcp": ["search_corpus", "list_tags", "pin_page_labels"],
    "papers-mcp": ["intake_worklist", "identify_paper"]
  },
  "mentioned": {
    "holdings-mcp": ["status"],
    "corpus-mcp": ["status", "request_open_book"]
  }
}
```
(`mentioned` is optional when empty.)

- **`src/skill-tree.mjs` (`toolSections` and `toolsUsedError`)**:
  - Accept only the two-section shape: `{ used: { service: [tool, ...] }, mentioned?: { service: [tool, ...] } }`.
  - Reject any other key (so the earlier `{ core, extended, mentioned }` and top-level/`named_only` shapes are refused), a missing or empty `used`, invalid service/tool shapes, and any tool listed twice across sections.
  - Return `{ used: Record<string, string[]>, mentioned?: Record<string, string[]> }`, or undefined for a file with no `used` section, so an old file reads as no list (a `skills:no-tool-list` finding, and a tag the gate holds back), not as an empty list every check passes.

- **`src/skills.ts`**:
  - Collapse `toolsUsed` + `toolsExtended` on `SkillSet` into `toolsUsed?: Record<string, string[]>` (all tools called by skills) and `toolsMentioned?: Record<string, string[]>`. Remove `toolsExtended` and `calledTools()` (or keep `calledTools` as a thin alias if convenient).
  - Replace `ToolSection` (`"core" | "extended" | "mentioned"`) and `toolSectionMap` with a two-value usage type:
    ```ts
    export type ToolUsage = "used" | "mentioned";
    ```
    (e.g., `toolUsageMap(set): Record<string, Record<string, ToolUsage>>`).
  - **`extraPortals(config, set, skill)`**:
    - Derive extra portals directly from `set.toolsUsed` + `portalOf(config, service, tool)`:
      for each `[service, tools]` in `set.toolsUsed`, for each `tool` present in `skill.own`, look up `portal = portalOf(config, service, tool)?.name`; if `portal && portal !== home`, include `portal`.
    - Result is identical for all current skills (the 6 skills calling `authoring-ext` tools get `+ authoring-ext` on `/skills` and in `list_skills`), without `authoring-skills` having to classify tools by portal.
    - *Edge-case note:* If a single tool name (like `status`) ever appears on two different services in different portals, `status` is in `mentioned` rather than `used` today; no `used` tool name currently splits across portals (`cite_passage` and `render_page` are in `authoring` on both `corpus-mcp` and `papers-mcp`; `pin_page_labels` is in `authoring-ext` on both). If a `used` tool name ever splits portals in the future, scoping the lookup to the skill's services (when described) avoids false positives.

---

#### 2. Findings and auto-sync safety gate (`src/findings.ts` & `src/skills-sync.ts`)

Because `authoring-skills` no longer declares which portal a tool must live in, every `used` tool follows one uniform rule: **its service must list it, and at least one configured portal must expose it.**

- **`src/findings.ts`**:
  - **`skillFindings`**:
    - Check `skills.toolsUsed` against `services` (`skills:service:${name}` and `skills:missing:${name}:${tool}`, severity `fail`).
    - Check `skills.toolsMentioned` against `services` (`skills:service:${name}` and `skills:mentioned-missing:${name}:${tool}`, severity `drift`).
    - Compute `covered` from `toolsUsed` + `toolsMentioned` for `skills:unwatched:${service}:${tool}` (`drift`).
  - **`portalListFindings`**:
    - Replace the separate `core`-in-`home` (`portal-list:skill:*`) and `extended`-in-any (`portal-list:skill-ext:*`) loops with a single check over `skills.toolsUsed` against `sorted` (all configured portals in `config.portals`):
      - If a `used` tool is in **no** portal's list, emit `portal-list:skill:${name}:${tool}` (`severity: "drift"`, `fix: "${repo} (portals); or ${skillsRepo}, if the skills shouldn't need it"`, `summary: "The skills call ${name}'s ${tool}, which no portal's list has, so no session can reach it."`).
    - Moving a tool between `authoring` and `authoring-ext` no longer raises a finding or requires a lockstep `authoring-skills` tag; `/skills` automatically updates `+ authoring-ext` for any skill calling it, and `portalTextFindings` still catches `authoring`-portal tool descriptions that reference an `authoring-ext` tool without naming the portal.

- **`src/skills-sync.ts`**:
  - **`gateProblems(config, services, candidate)`**:
    - One loop over `candidate.toolsUsed`:
      1. Service exists in suite (or is `self`).
      2. Tool is in the service's live / last-good listing.
      3. When `config.portals` is set, tool is in **some** portal's list (`inAny`).
    - Remove the separate `inHome` (`skillsPortal`) vs. `candidate.toolsExtended` split.
  - **`gateBasis(config, services)`**:
    - Already hashes all portals' merged tool lists; keep as-is.

---

#### 3. Dashboard tool tables (`src/dashboard.ts` & `src/server.ts`)

Separate **Portal** (where the tool lives) from **Skills** (whether skills use or mention it) and restore the `✓` checkmark for used tools.

1. **`Skills` cell rendering (both `/tools` and `/services/<name>`)**:
   - `used` → `<span title="called by the skills">✓</span>`
   - `mentioned` → `<span title="named in the skills' text, not called">mentioned</span>`
   - absent → `""` (blank)
   - Update column header title from `its section of the skills' tools-used.json` to something plain like `whether the skills call or mention this tool`.

2. **Service detail page (`servicePage` at `/services/<name>`)**:
   - Pass `poller.config.portals` (or a per-service portal map) from `src/server.ts` into `servicePage`.
   - When `portals` is configured, add a **`Portal`** column between `Tool` and `Skills`:
     - Columns: `Tool` | `Portal` | `Skills`
     - `Portal` cell: the configured portal name from `suites/authoring.json` that lists `(name, tool)` — e.g., `authoring` or `authoring-ext`, linked to `/tools#<portal>/<group>` (two portals may have a group of the same name, so the tools page's group anchors carry the portal too) with the group name in `title`, and blank when the tool isn't assigned to any portal yet.
       - *Naming note:* Using the actual portal names (`authoring` / `authoring-ext`) rather than `core` / `extended` avoids colliding with the `core` group inside the `authoring` portal (e.g. `render_page` is in `authoring` → `reading`) and stays generic across suite configs.
     - `Skills` cell: `✓`, `mentioned`, or blank.
   - For tools in `tools-used.json` that the service no longer lists (`gone`):
     - `used` → `pill("down", "used, not listed")` (or `"called by the skills, not listed"`)
     - `mentioned` → `pill("stale", "mentioned, not listed")`
     - Keep `Portal` cell populated if a portal still lists it (or empty).

3. **Tools page (`toolsPage` at `/tools`)**:
   - **Grouped tables (when `portals` is configured)**: each table already sits under `<h2>authoring portal</h2>` or `<h2>authoring-ext portal</h2>` (and `<h3>group</h3>`), so no extra `Portal` column is needed inside the per-group tables.
     - Keep showing the `Skills` column only on groups where at least one tool is `used` or `mentioned`, now rendering `✓` / `mentioned` / blank (and the column width can tighten slightly from `12%` back to ~`10%` since the widest value is `mentioned`).
   - **Ungrouped fallback (when `!groups.length`)**: `Service | Tool | Skills`, rendering `✓` / `mentioned` / blank.

---

#### 4. Docs & tests (`README.md`, `tests/ops.test.ts`)

- **`README.md`**: update the `tools-used.json` description (`used` and `mentioned`, with `authoring-ops-mcp` deriving portal membership and `+ authoring-ext` from `suites/authoring.json`) and remove references to `portal-list:skill-ext`.
- **`tests/ops.test.ts`**:
  - Test `{ used, mentioned }` parsing and validation (`toolsUsedError` rejects duplicates across `used` and `mentioned`, any other key, empty `used`, and `mentioned` without `used`).
  - Test that the earlier shapes are refused, and that loading one gives no tool list.
  - Verify `extraPortals` / `skillRows` / `list_skills` / `/skills` still derive `+ authoring-ext` from `used` + `config.portals`.
  - Verify `portalListFindings` and `gateProblems`: a `used` tool in `authoring` or `authoring-ext` passes; a `used` tool in no portal raises `portal-list:skill:<service>:<tool>` and blocks auto-sync.
  - Verify dashboard rendering:
    - `/tools` renders `✓` for `used`, `mentioned` for `mentioned`, and blank otherwise (no `core`/`extended` text in the `Skills` column).
    - `/services/<name>` renders `Tool | Portal | Skills` with portal names for *all* listed tools (including tools unused by skills), `✓` / `mentioned` / blank in `Skills`, and `down` / `stale` pills for unlisted `used` / `mentioned` tools.
