### Spec: A list of the workarounds the skills carry, shown as debt owed by the tools (`workarounds.json`)

**Goal:** Make tool deficiencies visible to the repositories that can fix them, instead of leaving them buried in skill prose.
- **`authoring-skills` (`workarounds.json`)** lists each place where a skill routes around a tool: which tool, what's wrong with it, what the skill does instead, and what that costs.
- **`authoring-ops-mcp`** reads the list with the skills and shows it as **tool debt**, owned by each service's repository. Its pages, `status` and findings say which tools cost the most to work around. When a tool is fixed, ops says so, so the skills can drop the workaround.

---

#### Why

When a tool is awkward, the cheapest fix up front is a sentence in a skill: "if this returns none, retry with that key." The sentence is written once, but its cost is paid on every run, by every agent that follows it, and finally by the finished piece:

- **Every run pays.** There's an extra call, the tokens to read the instruction, and the tokens to read the second result. Repeated across skills and runs, that cost far exceeds the one-time cost of fixing the tool.
- **Every agent has to get it right.** A workaround is a step an agent can skip, misread, or apply in the wrong place. A smaller model (see `LITE-MODELS.md`) is the most likely to miss it. A tool that behaves correctly needs no instruction to obey.
- **The product pays when the workaround is missed.** Often nothing fails: the search returns nothing, the agent concludes the owner has no quotes from that book, and the article is weaker or wrong. No finding fires, and the owner never learns why.
- **The fix never comes.** Ops checks the skills against the tools and treats the tools as fixed. A workaround that has been written into a skill raises no finding. So the tool's repository never hears about it, and the same workaround spreads to the next skill that needs the tool.

A tool fix pays once and helps every skill, every agent, and every client that isn't using the skills at all. This list exists to make that trade visible.

---

#### 1. `workarounds.json` (in `authoring-skills`)

The file sits beside `tools-used.json` and is optional. Example:

```json
{
  "workarounds": [
    {
      "id": "search-quotes-by-quote-key",
      "service": "quote-mcp",
      "tools": ["search_quotes"],
      "problem": "search_quotes with the work key holdings gives returns none for a work the quote store knows only by its quote:<id> key.",
      "workaround": "When holdings says a work has quotes and search_quotes returns none, retry with the quote:<id> from holdings' keys.quote.",
      "wanted": "search_quotes accepts any key holdings gives for a work and finds its quotes.",
      "cost": ["extra-call", "silent-miss"],
      "in": ["shared/library.md", "book-brief/SKILL.md", "paper-brief/SKILL.md", "quote-harvest/SKILL.md"],
      "issue": "https://github.com/jmajerus/quote-mcp/issues/NN"
    }
  ]
}
```

Fields:
- `id`: a kebab-case slug, unique in the file. Finding ids use it.
- `service`: the service whose tool is at fault, as named in `tools-used.json`.
- `tools`: one or more of that service's tools. Each must be in `tools-used.json`'s `used` or `mentioned`.
- `problem`: what the tool does wrong or fails to do, in one sentence a tool developer can act on.
- `workaround`: what the skills tell the agent to do instead.
- `wanted`: the tool behaviour that would let the skills drop the workaround.
- `cost`: one or more of these kinds:

  | kind | meaning |
  |---|---|
  | `extra-call` | Every run makes calls that a correct tool would make unnecessary. |
  | `context` | The agent must read instructions or results it otherwise wouldn't, such as a note to filter out, or a field to ignore. |
  | `judgment` | The agent must decide something the tool could decide for it, such as which result is the real match, or which id is which. |
  | `silent-miss` | An agent that skips the workaround gets a wrong or empty answer and nothing says so. The finished piece is what suffers. |
  | `degraded` | Even with the workaround, the result is worse than a fixed tool would give: fewer items, a hand check, a less strict parser. |
  | `manual` | The owner has to do something by hand. |

- `in`: the skill files that carry the workaround, as paths in the repository. This shows how far it has spread, and where to remove it once the tool is fixed.
- `issue` (optional): the issue in the service's repository that asks for `wanted`.

**`authoring-skills` tests** (`tests/workarounds.test.mjs`):
- The file has the shape above. Ids are unique, and each `cost` value is one of the kinds in the table.
- Each `in` file exists and names, in backticks, at least one of the entry's `tools`.
- Each `tools` entry is in `tools-used.json` under that `service`.

**Authoring rule** (add it to the `authoring-skills` README): a change that writes a workaround into a skill adds or extends its entry in `workarounds.json` in the same commit. A change that removes one deletes the entry.

---

#### 2. Reading it (`src/skill-tree.mjs`, `src/skills.ts`)

- **`copySkillTree`:** copy `workarounds.json` alongside `tools-used.json` and `skill-groups.json`, and validate it with a new `workaroundsError(raw)`. As with `tools-used.json`, read it from the copy after `copyFile`'s link checks.
  - A malformed file stops the copy. So a deploy fails at vendoring, and auto-sync holds the tag back with the reason.
  - A missing file is fine.
- **`SkillSet`:** add `workarounds?: Workaround[]`. `loadSkills` keeps only well-formed entries, the way `readGroups` does.
- **Export** a `Workaround` type and a `COST_KINDS` list with a one-line meaning for each kind, for page titles and the MCP output.

---

#### 3. Findings (`src/findings.ts`)

A workaround the skills acknowledge is known debt, not drift. Showing every entry as a finding would turn the overview amber for good. So entries are listed on the pages (section 4), and findings fire only when something changes or needs a decision:

- **`workarounds:tool-gone:<id>`** (drift; fix: the skills repo). A tool named in the entry is no longer listed by its service. Either the tool was renamed, so the entry is stale, or it was replaced, and the workaround may no longer be needed.
- **`workarounds:issue-closed:<id>`** (drift; fix: the skills repo). The entry's `issue` is closed on GitHub. The tool may be fixed, so check `wanted` against the tool, then remove the workaround from each `in` file and remove the entry.
  - This uses the poller's existing hourly GitHub reads, one issue read per entry with an `issue`, using the same token and timeout as the other GitHub reads.
  - It only applies to issues on `github.com/<owner>/<repo>/issues/<n>`.
- **`workarounds:no-issue:<id>`** (drift; fix: the service's repo from the suite config, or its fork when it runs from one). The entry has a `silent-miss` or `degraded` cost and no `issue`. Those are the kinds that hurt the finished product, so they should be filed. Other costs without an issue are listed, but raise no finding.

The safety gate (`gateProblems`) doesn't look at workarounds beyond the shape check in `copySkillTree`. A new workaround never holds a tag back.

---

#### 4. Pages and MCP tools

- **Service page (`/services/<name>`):** add a **Workarounds** section below Tools when the skills carry any for that service.
  - Each entry shows: `problem`, `wanted`, its cost kinds as pills (`silent-miss` and `degraded` in the `stale` colour, the rest plain), how many skill files carry it, and a link to `issue`, or "no issue filed".
  - In the Tools table, a tool with a workaround gets a marker in its row that links to the entry. The Skills column stays as it is.
- **Tools page (`/tools`):** in the per-group tables, add the same marker beside each tool that has a workaround. Add a **Tool debt** card that counts the entries, and how many of them have `silent-miss` or `degraded`.
- **Overview (`/`):** each service row gets a short "N workarounds" note, linked to its service page, when N > 0. It isn't a pill, so it doesn't change the service's up/down state.
- **`status` (MCP):** each service's row gains `workarounds: N` when N > 0. That way an agent that finds a tool odd can see that the oddity is known.
- **`findings` (MCP):** add an optional `workarounds: true` argument that returns the full list, grouped by service. It's for a session working on a tool's repository that asks "what do the skills wish this did?"

Order the entries by cost: `silent-miss` first, then `degraded`, then `judgment`, `manual`, `extra-call`, `context`. Within each cost, entries carried by more skill files come first. The first entry is the fix that pays off most.

---

#### 5. First entries (to confirm while writing the file)

Candidates seen in the skills as of v0.7.1. Each needs checking against the tool before it's listed:

- **quote-mcp `search_quotes`:** the retry with `quote:<id>` when the holdings work key returns none. It's in `shared/library.md`, `book-brief`, `paper-brief` and `quote-harvest`. Costs: `extra-call`, `silent-miss`.
- **quote-mcp result ids:** `shared/library.md` warns that `work.id` in a quote result is a different number from the quote's `id`, and must never be reported as the quote's. Cost: `judgment`. Wanted: a field name that can't be confused, such as `work.work_id`, or no numeric work id in the quote result.
- **zotero-mcp `zotero_search_items`:** skills tell the agent to read a "loose-match fallback note" at the top of the result, so that unrelated items aren't used (`portal-prepare`, `staging-triage`). Costs: `context`, `judgment`, `silent-miss`. Wanted: a structured flag on each item that matched loosely, or a strict mode.
- **Not listed: `staging-triage`'s base-portal fallback.** Without `authoring-ext`, it can't list untagged staging items. That is a cost of which portal a tool sits in, not a fault in the tool, so it stays out. `service` always names a service whose tool is at fault, never the suite config.

---

#### 6. Docs, tests, and rollout

- **README (ops):** describe `workarounds.json`, the findings, and where the list shows. Add a short line saying that tool debt is shown, not alarmed on.
- **`tests/ops.test.ts`:**
  - `workaroundsError` accepts the example and refuses: a duplicate id, an unknown cost kind, an empty `tools` list, and a non-list `in`.
  - Copying a tree with a malformed file fails. A tree without the file copies fine.
  - Each finding: `tool-gone` when the service drops the tool. `issue-closed` from a fake GitHub read that returns a closed issue, and nothing while it's open. `no-issue` only for `silent-miss` or `degraded` entries.
  - Pages: the service page section lists entries in cost order. The tool rows and `/tools` show the marker and the card. The overview shows the note but no pill.
  - MCP: `status` shows `workarounds`, and `findings` with `workarounds: true` returns the list.
- **Rollout:** ops ships first. The file is optional, so nothing changes until `authoring-skills` adds it, with its test and the first confirmed entries, and cuts a tag. Auto-sync then picks the tag up.
