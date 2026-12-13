### Spec: Portal-scoped (`extended`) tools in `tools-used.json`

**Goal:** Stop forcing every tool called by any skill into the base `authoring` (`"skills": true`) portal. Add an optional `"extended"` bucket to `tools-used.json` for tools called by skills that rely on a secondary portal such as `authoring-ext` (added beside `authoring`, never alone). Those tools are still watched for service renames and verified to belong to *some* portal in the suite, without being forced into `authoring`'s `core` group — and skills that call them are surfaced with their extra portal on `/skills` and in `list_skills`.

---

#### 1. `tools-used.json` schema (`authoring-skills` & `src/skills.ts`)
Alongside top-level services (core) and `named_only`, `tools-used.json` may carry an optional `extended` object mapping service names to tool-name arrays:

```json
{
  "holdings-mcp": ["find_work", "get_work"],
  "corpus-mcp": ["search_corpus", "read_book"],
  "extended": {
    "corpus-mcp": ["pin_page_labels", "vocabulary_report"],
    "quote-mcp": ["worklist"],
    "zotero-mcp": ["zotero_get_collections", "zotero_get_collection_items"]
  },
  "named_only": {
    "corpus-mcp": ["request_open_book"]
  }
}
```

In `src/skills.ts` and `src/skill-tree.mjs`:
- **`src/skill-tree.mjs` (`toolsUsedError`)**: exclude `"extended"` from top-level `services` (alongside `"named_only"`) and validate `raw.extended` with the same `{ service: [tool, ...] }` shape check as `raw.named_only` (plus rejecting any tool duplicated across core, `extended`, or `named_only`), so `copySkillTree` accepts tags with an `extended` section instead of rejecting `"extended"` as a service name.
- **`src/skills.ts`**: add `toolsExtended?: Record<string, string[]>` to `SkillSet` (parsed from `raw.extended` via the existing `byService` helper, mirroring `raw.named_only` → `toolsNamed`).
- `byService(raw)` already ignores non-array keys, so `toolsUsed` automatically continues to hold only top-level (core) services.
- Keep `toolsExtended` optional (`undefined` when absent or empty) for full backwards compatibility with earlier tags (`<= v0.5.1`).

---

#### 2. Findings (`src/findings.ts`)
1. **`skillFindings`** (live service tool existence):
   - Check `skills.toolsExtended` against `services` with the **same `fail` severity** as `toolsUsed`:
     - Unknown service → `skills:service:${name}` (`fail`).
     - Tool missing from a service whose listing is `ok` → `skills:missing:${name}:${tool}` (`fail`).
     *(If a service drops or renames a tool an extended skill calls, that's a broken skill, not mere text drift.)*
   - Include `toolsExtended` in `covered` alongside `toolsUsed` and `toolsNamed` so `skills:unwatched:${service}:${tool}` treats extended tools as watched.
2. **`portalListFindings`** (portal coverage):
   - Keep checking `skills.toolsUsed` against `skillsPortal(config)` (`home`) → `portal-list:skill:${name}:${tool}` (unchanged).
   - Check `skills.toolsExtended` against **all** configured portals (`config.portals`, i.e. the `sorted` set already built in `portalListFindings`):
     - If a tool in `toolsExtended` is in `authoring-ext` (or `authoring`), pass cleanly — **never** demand it in `authoring`.
     - If it is in **no** portal's list at all, emit:
       - `id`: `portal-list:skill-ext:${name}:${tool}`
       - `severity`: `"drift"`
       - `fix`: `${repo} (portals); or ${skillsRepo}, if the skills shouldn't need it`
       - `summary`: `The extended skills call ${name}'s ${tool}, which no portal's list has, so no session can reach it.`

---

#### 3. Auto-sync safety gate (`src/skills-sync.ts`)
Update `gateProblems(config, services, candidate)` and `gateBasis(config, services)`:
- **`gateProblems`**:
  - Keep checking `candidate.toolsUsed` against live/last-good service listings AND `skillsPortal(config)` (`home`).
  - Also check `candidate.toolsExtended` against live/last-good service listings (same missing-service / missing-tool checks), and against **all** portals in `config.portals` merged together:
    - Block only if a service doesn't exist, the service doesn't list the tool, or **no** portal in `config.portals` lists the tool (fix: `${repo} (portals)`).
    - Do **not** block when an extended tool lives in `authoring-ext` rather than `authoring`.
- **`gateBasis`**:
  - Hash all portals' merged tool lists (`config.portals?.map((p) => [p.name, mergeToolGroups(p.groups)])`) instead of only `home`, so adding a missing tool to `authoring-ext` automatically re-runs the gate for a held-back tag.

---

#### 4. Skill rows, `/skills`, `/tools`, and `list_skills` (`src/poller.ts`, `src/dashboard.ts`, `src/mcp.ts`)
1. **`src/poller.ts` (`skillRows` & `Snapshot.skills`)**:
   - Compute `called` services and `missing` tools across both `skills.toolsUsed` and `skills.toolsExtended`.
   - Count `tools_checked` across both `skills.toolsUsed` and `skills.toolsExtended`.
   - Derive which extra portal(s) a skill touches by matching `skill.own` (backticked names in `SKILL.md`) against `skills.toolsExtended` and looking up each tool's portal via `portalOf(config, service, tool)`:
     - Add optional `portals?: string[]` (or `extra_portals?: string[]`, listing non-home portal names like `["authoring-ext"]`, omitted when empty) to `SkillRow`.
     *(Skills that work in `authoring` alone have no extra portal; skills naming `extended` tools automatically carry `["authoring-ext"]` without duplicating portal names inside `authoring-skills`.)*
2. **`src/dashboard.ts`**:
   - On `/skills`: when a skill row has `extra_portals`, render a quiet tag/note beside its name or in the `Calls` cell (e.g., `+ authoring-ext`).
   - On `/tools`: pass both `toolsUsed` and `toolsExtended` (or merged called tools) so `authoring-ext` tools called by extended skills are marked as skill-used on the tools page too.
3. **`src/mcp.ts` (`list_skills`)**:
   - Include `extra_portals` (or `portal: "authoring-ext"`) on listed skills that call `toolsExtended`, so an agent connected only to `authoring` sees up front that the skill uses tools from `authoring-ext`.
   - *(Each extended skill's own `SKILL.md` description also states whether `authoring-ext` is required or optional, so standalone clients with local skills installed see the same guidance.)*

---

#### 5. Tests (`tests/ops.test.ts`)
- Update the suite-config smoke test (`const { named_only: _, extended: __, ...used } = ...`) to handle `extended` cleanly.
- Add unit tests covering:
  1. **Extended tool in `authoring-ext`**: no `portal-list:skill` finding, passes `gateProblems`, counted in `tools_checked`, and `skillRows` / `list_skills` / `/skills` tag the skill with `authoring-ext`.
  2. **Extended tool missing from every portal**: raises `portal-list:skill-ext:${service}:${tool}` and blocks `gateProblems`; adding it to `authoring-ext` changes `gateBasis` and clears the block.
  3. **Extended tool dropped by its service**: raises `skills:missing:${service}:${tool}` (`fail`) and blocks `gateProblems`.
  4. **Extended tool mentioned in a skill**: counts as `covered` (no false `skills:unwatched:*` finding).
  5. **Backwards compatibility**: tags without `extended` in `tools-used.json` behave identically to today.
