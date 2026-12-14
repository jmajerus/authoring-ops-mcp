### Spec: Surface GitHub `state_reason` on closed workaround issues

**Goal:** Distinguish issues closed as `completed` from issues closed as `not_planned` or `duplicate` when `authoring-ops-mcp` reports `workarounds:issue-closed:<id>`, so the skills repo immediately knows whether to verify and retire the workaround or drop / re-point the issue.

GitHub's `GET /repos/:owner/:repo/issues/:number` response (already called by `probeIssue` in `src/github.ts`) includes `state_reason` (`"completed" | "not_planned" | "duplicate" | "reopened" | null`) with zero extra API calls.

---

#### 1. `src/github.ts` (`IssueState` & `probeIssue`)
- Add `state_reason?: string | null` to `IssueState`.
- In `probeIssue`, store `state_reason: typeof answer.state_reason === "string" ? answer.state_reason : null` when reading the GitHub response (preserving `last?.state_reason` on error, the same way `last?.state` is preserved).

#### 2. `src/poller.ts` (`WorkaroundRow`)
- Extend `WorkaroundRow` with `issue_state_reason?: string | null`.
- Populate it from `issues[w.issue]?.state_reason` when `issue_state === "closed"`.

#### 3. `src/findings.ts` (`workaroundFindings`)
- Keep the finding id `workarounds:issue-closed:${w.id}` (`severity: "drift"`, `fix: repo`, `link: w.issue`).
- Tailor the summary by `issues[w.issue]?.state_reason`:
  - **`not_planned`**: `"The issue behind the skills' workaround ${w.id} was closed as not planned: decide whether to drop the entry as an accepted limitation or file a new issue."`
  - **`duplicate`**: `"The issue behind the skills' workaround ${w.id} was closed as a duplicate: point its issue URL at the open superseding issue."`
  - **Otherwise (`completed` / `null`)**: keep the current wording (`"The issue behind the skills' workaround ${w.id} is closed: if ${w.service} now does what's wanted, drop the workaround from ..."`).

#### 4. `src/dashboard.ts` (`workaroundsSection`)
- When `w.issue_state === "closed"` and `w.issue_state_reason` is `"not_planned"` or `"duplicate"`, render `closed (${w.issue_state_reason.replace("_", " ")})` beside the issue link instead of bare `closed`.

#### 4b. `src/dashboard.ts` (`owedLine`, the services list)
- `owedLine` currently counts every `issue_state === "closed"` workaround as "ready to drop". Count only those closed as `completed` (or with a `null` reason) as ready to drop.
- Count `not_planned` and `duplicate` apart, with their own words, e.g. `"1 workaround, issue closed as not planned"`, `"2 workarounds, 1 ready to drop, 1 closed as duplicate"`. These need a decision or a new issue link, not a removal.

#### 5. `tests/ops.test.ts`
- Extend the overview cases in "shows on the service page, the tools page, and the overview" so the list line covers each `state_reason`.
- Add cases to the `workarounds:issue-closed` test verifying `state_reason: "completed"`, `"not_planned"`, and `"duplicate"` summaries and service-page labels.
