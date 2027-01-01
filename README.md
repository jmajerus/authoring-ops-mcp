# authoring-ops-mcp

The front door to the authoring suite behind the Authoring Portal (`suite_` there). It has four jobs:

- **Routing.** Its MCP instructions tell an agent which server does what and where to start (holdings'
  `find_work` for anything the owner has). The portal shows them ahead of every other server's.
- **Health.** It polls every service each minute and answers whether the suite is working. Each finding says
  how bad it is and who owns the fix. A page at `/` shows anyone how many need attention in each service; on
  the LAN each count opens the page that lists those findings, and `/admin` adds the errors.
- **Publishing.** It shows each instance of the publishing app ([iasp-publisher](https://github.com/jmajerus/iasp-publisher)): up or down, what it runs, and how many pieces it has published.
- **Skills.** It serves the [authoring skills](https://github.com/jmajerus/authoring-skills) to sessions that
  have none installed, follows the skills repository's release tags (each new one that passes a safety gate is
  served without a deploy), and checks that every tool the skills call is still listed by its service.

It reads and reports, and changes no service: the one thing it writes is its own copy of the skills. See [PLAN.md](PLAN.md) for what is built and what isn't, and
[docs/health-contract.md](docs/health-contract.md) for what it reads from each server.

| | |
|---|---|
| Pages | `https://authoring-ops.majerus.us/` (public); http://authoring-ops-mcp.localdomain:8000/admin (LAN) |
| MCP | `https://authoring-ops-mcp.majerus.us/mcp`, behind Cloudflare Access, added to the portal with the prefix `suite` |

## Tools

| Tool | What it answers |
|---|---|
| `status` | Every service: up or down and since when, version, deployed branch and commit, tool count. Each publishing instance, and how many pieces it has published. Each terminology subscriber's lag, the suite's tool total, the skills' ref, and each open finding in a line with who owns the fix (the first ten), so a client without `findings` can act on them |
| `findings` | What needs attention, worst and oldest first, each with a severity (`fail`: wrong now; `drift`: healing or waiting for a person), who owns the fix, and when it was first seen. With `workarounds: true`, also the skills' workarounds for each service's tools |
| `list_skills` | The skills this release carries: name, when to use each, its files |
| `get_skill` | One skill's `SKILL.md` or another of its files, as text to follow |

`list_skills` and `get_skill` are there only when the release carries skills. An agent with a skill installed
uses that copy instead.

## What it finds

| Finding | Severity | Read from |
|---|---|---|
| A service down, or up with no MCP tool listing | fail | each service's `/health` and `tools/list` |
| A service that says it can't reach one of its dependencies | fail | its `/health` |
| A deploy from a branch other than main, or from a checkout with uncommitted changes | drift | its `/health` (`deployed`) |
| A terminology subscriber that is blocked, behind for too long, or gone quiet | fail / drift | terminology-mcp's subscriber registry |
| A cross-service check with items waiting on the worklist: one line for each service whose data the fix changes, counting its items and linked to the worklist of just those (`?owner=`). From a feed without per-owner counts, one line a check, credited to the first service its fix names | as the check says | holdings-mcp's `/api/checks` |
| A tool the skills call that its service no longer lists, or one they name that `tools-used.json` misses (in neither `used` nor `mentioned`) | fail / drift | the skills' `tools-used.json`, against each listing |
| More tools across the suite than `tool_budget`, when the suite config sets one | drift | the listings |
| A workaround in the skills' `workarounds.json` whose tool is gone, whose issue was closed, or that can harm the finished piece with no issue filed | drift | the skills' `workarounds.json`, the listings, and GitHub |
| A tool the skills call that no portal's list has; one a portal's list names that its service doesn't list; one a service lists that no portal has | drift | the skills' `tools-used.json` and the listings, against the suite config |
| A portal Cloudflare doesn't have, one exposing tools its list leaves out or leaving off tools it has, a server it links that the suite doesn't know, or Cloudflare's copy of a service's tools out of date | drift | Cloudflare's API, with a read-only token |
| A service's numbers that can't be read for five minutes | drift | its `stats` source |
| Commits on a fork's branch that the service doesn't run yet (after an hour), or a service running a commit that isn't on its branch | drift | GitHub, against the commit read from the service's server |

The rest of the suite owns the facts. holdings-mcp runs the cross-service checks, because it holds the joins
between works; terminology-mcp keeps its subscribers. This server reads both and puts them beside the health of
every service, so one answer covers the suite. A source it can't read is a finding too.

## The suite

[suites/authoring.json](suites/authoring.json) names every service, its `/health` and MCP URLs, its
repository, its admin and public pages, a third party's project (`upstream`), and the fork it runs, if any
(`fork`: `{ repo, branch, installed, deploy_command }`, where `installed` says where to read the commit the server runs and `deploy_command` is what a finding tells the fork's owner to run), and where
another service keeps its numbers (`stats`: `{ url, owner }`; zotero-mcp's are holdings-mcp's `/api/zotero/stats`); where the
subscribers and checks are read; the routing lines in the instructions (`guidance`); the tool budget; which portal each tool belongs in (`portals`, below); and the skills ref a release carries. The code names none of them. `OPS_SUITE` chooses the file.

`publishing` names the publishing app and its instances, one for each site: `{ app, repo, instances: [{ name, health, admin, public }] }`.
They aren't services, since no agent connects to them and they list no tools. Each is polled by its `/health`, with the
same findings as a service when it is down or was deployed from a branch or with uncommitted changes. `admin` is the app's
own address, which only the LAN pages link; `public` is where readers find what it publishes.

Keep the guidance short: the portal joins every server's instructions and cuts the whole off at a length.

Response times and alerts are Gatus's, not this server's: `uptime` gives its address and the group the suite's
checks are in (`{ "url": "http://gatus.localdomain:8080", "group": "authoring", "alerts": ["ntfy"] }`).
`npm run uptime` writes Gatus's checks from this file: one per service, its `/health` returning 200 and
`"ok": true` every minute (a service with no `/health`, zotero-mcp, only has to answer at its MCP address, with no
session opened), and this server's by `self.health`. With `uptime.public_page`, it also checks the public overview
at its public address, as a visitor gets it (200, and the page's own heading), which `/health` says nothing about:
it goes through Cloudflare and the tunnel to port 8001. `npm run uptime:install` puts it on the Gatus host
(`GATUS_DEPLOY_HOST`, default `authoring@gatus.localdomain`, the same `authoring` login and password as the
deploys) as `authoring-suite.yaml` in Gatus's config folder, beside the host's own files, which hold the alert
providers (`alerts` names their types; how each alerts is its `default-alert` there). It restarts Gatus when
the file changed, and waits until Gatus reports every check and prints each one's first result. Gatus has to read a folder
for that (`GATUS_CONFIG_PATH`); if it reads one file, `--use-folder` copies that file into `/etc/gatus` and points
the service there, once (the old file stays, no longer read). This server never reads Gatus; on the LAN its pages show each service's
24-hour response time (a badge in the services table, opening its history; a chart on the service's page). Off the
LAN, Gatus's address shows nowhere.

Every tool the suite lists belongs to exactly one portal (`portals`), each in named groups by service. The
portals share no tools: a client adds a portal to get its tools, and never gets one twice.

- `authoring` (`"skills": true`, the portal a working session uses): `core` is what the skills call, plus
  papers' reading tools and this server's `status`, `list_skills`, and `get_skill`; `reading` is lookups a
  writer may want that no skill calls yet: reading notes and PDF annotations, page images, the terminology's
  sets and hierarchy, and checks on a draft.
- `authoring-ext` (authoring-ext.majerus.us), added beside `authoring` when needed, never alone: its tools start from a lookup the authoring
  portal has. `browsing` only reads, but a writer seldom needs it; `curation` changes shared data for reasons
  other than the piece; `intake` brings papers and free books in; `library-admin` rearranges or deletes Zotero records;
  `publishing` reads and saves the pieces in the publishing app, and sends work out; `ops` runs the suite.

A tool you keep adding `authoring-ext` for while writing belongs in `reading`. These are findings:
- a tool the skills call that no portal's list has (in either portal, it's reachable);
- a tool a portal's list names that its service no longer lists;
- a tool a service lists that no portal's list has, such as one a deploy added, until someone decides where it goes.
- text in the skills' portal that names a tool only another portal has: a server's instructions, or the description
  of a tool the skills' portal shows. That portal is the one every client has, so its text must stand alone: name
  such a tool with where it is ("in another portal", or the portal's name, in the same sentence), or reword. A
  snake_case name counts wherever it appears, a one-word name only in backticks. One finding per service. This
  server's own text says where `findings` is from the config.

A portal's `hostname` is how its settings are found in Cloudflare. With `CLOUDFLARE_ACCOUNT_ID` and a read-only
`CLOUDFLARE_PORTALS_TOKEN` (Account: MCP Portals Read), the server reads each portal hourly, or at once on a
poll by hand, and compares what it exposes with its list. These are findings too:
- no portal with that hostname;
- tools a portal exposes that its list leaves out, or leaves off that its list has: one finding per portal and
  service, counting the tools;
- a server a portal links that matches no service. A Cloudflare server matches the service whose name it is
  without "-mcp" (`corpus` is corpus-mcp, the prefix the portal gives its tools); else the service or `self`
  that names it as `portal_server` (this server is `suite`); else the service whose `public` or `mcp` hostname
  it has;
- Cloudflare's copy of a service's tools out of date for longer than its two-hourly sync, when the API shows it.

`npm run portals` prints the same comparison once, portal by portal; `npm run portals -- --raw` prints
Cloudflare's answers as they came. The server never changes a portal.

To set the portals to their lists, run by hand on a machine with `.env`:

```sh
npm run portals -- plan    # what would change, server by server and tool by tool; changes nothing
npm run portals -- apply   # syncs the servers, sets each portal, checks it, and has the server poll
```

`apply` does the whole job in order. It has Cloudflare sync each suite server a list names (so a tool a service
has just added is in Cloudflare's copy now, not after its two-hourly sync, and Sync capabilities in the dashboard
isn't needed), plans, sets the portals that differ, reads them again to check, and posts to the server's
`/api/poll` (from `self.health`, on the LAN) so its pages show the result at once rather than at the next hourly
read. `npm run deploy` runs it after a deploy when the portal lists, or which Cloudflare server is which service,
changed since the commit the server ran (`--skip-portals` to not). Adding a tool to a portal is then: put it in
the list, commit, `npm run deploy`.

`apply` needs `CLOUDFLARE_PORTALS_WRITE_TOKEN` (Account: MCP Portals Edit), which stays out of the deploy; `plan` uses it
if set, else the read-only token. Each suite server a portal should have gets an allowlist (`default_disabled`,
with every tool named: on if the list has it, off if not), so a tool a server adds later stays hidden until a list
takes it, and the check names it unsorted. A suite server with none of its tools in a portal's list is unlinked.
Kept as they are: servers that are no part of the suite, the portal's other settings, tool aliases and
descriptions, each link's `on_behalf`, and the prompts a linked server shows (a newly linked one shows none).
Cloudflare replaces a portal's whole server list on each update, so `apply` sends every server; it sets the
portals that only add tools first, so no tool drops out of both along the way. A service with no Cloudflare server
yet is named in the plan: add it under MCP servers in the dashboard first. Clients see the change when they
reconnect.

## Skills

The suite config names the skills repository and either pins a ref (`"ref": "v0.5.0"`) or follows its release
tags (`"auto_sync": true`), never both. The authoring suite follows the tags.

Every release carries a copy of authoring-skills in `./skills` (`OPS_SKILLS`). `npm run skills` makes it at the
pinned ref, or with `auto_sync` at the checkout's highest `vX.Y.Z` tag (it fetches the tags first); `--ref` names
another, and `--worktree` takes the checkout beside this one as it is, for development. The deploy makes the copy
before running the tests, so they check what ships.

The server asks GitHub hourly (or at once on a poll by hand) how the served commit stands against the skills
repository: commits on its default branch not yet served, shown on the skills page and the overview's card but
never a finding (work in progress), and its highest `vX.Y.Z` tag (tags, not GitHub Releases). `status` carries the
same numbers under `skills.upstream`. What happens with a newer tag depends on the config:

- **Pinned** (`ref`): it's drift, `skills:newer-tag`. Bump `skills.ref` and deploy. The server never fetches skills.
- **Following the tags** (`auto_sync`): the same poll downloads the tag's tarball from GitHub, copies it as
  `npm run skills` would (the same code: `src/skill-tree.mjs`, which refuses a link out of the tree or to a
  folder), and puts it through a safety gate: it must have skills and a `tools-used.json`, and every tool it calls
  must be listed by its service (by the last good listing, if the service is down) and be in some portal's list.
  A tag that passes is served at once (the pages, `/health`, and `list_skills` in that same poll); you only
  touch this repository when a skill needs a tool added to a portal. A tag held back is `skills:sync-blocked`,
  naming the tools and who can add them; it isn't fetched again until a service's tools or the portal list change,
  or on **Poll now**. A download that fails is tried hourly, and is `skills:sync-failed` after two hours.

  The synced copies live in `OPS_SKILLS_LIVE` (default: `skills/` beside `OPS_STATE`, so
  `/var/lib/authoring-ops-mcp/skills` on the LXC): one folder per tag and a `current` link, switched atomically,
  with the three latest tags and the one served kept. At start the server serves the later of the release's copy
  and `current`. `/admin` has **Roll back skills to** the synced tag below the one served (the release's copy is
  kept there too, so the first sync can be undone); tags up to the one rolled back from are then skipped
  (`skills:sync-paused`), across restarts, until a later tag ships or **Resume auto-sync** is pressed.

The copy includes `tools-used.json`, the tools the skills name, by service, in two sections. Each poll compares
it with what every service lists, so a renamed or retired tool shows up as a finding before a skill trips over it.

```json
{
  "used":      { "corpus-mcp": ["search_corpus", "read_book"], "papers-mcp": ["intake_worklist"] },
  "mentioned": { "corpus-mcp": ["request_open_book"] }
}
```

- `used`: tools the skills call. A tool its service drops is a broken skill (`skills:missing`, fail), and each must
  be in some portal's list (`portal-list:skill` when it's in none).
- `mentioned` (optional): tools the skills' text names but no skill calls, such as one a skill tells the owner to
  use. They're watched for renames (`skills:mentioned-missing`, drift, since only the text goes wrong), but no
  portal needs them.

The file says nothing of portals: which portal a tool is in is the suite config's (`portals`) to say, so a tool can
move between `authoring` and `authoring-ext` with no new skills tag. A skill whose `SKILL.md` names a used tool in
a portal besides the skills' own carries that portal, as `+ authoring-ext` on the skills page and `extra_portals`
in `list_skills`, so a session with only `authoring` knows before it starts.

A tool is in one section only, and a tool a skill names that's in neither is `skills:unwatched`. The file holds
nothing but these two sections: tags before them (up to v0.7.0) are refused, by `npm run skills` and by auto-sync.

The copy also includes `skill-groups.json`, when the ref has one: the skills in named groups (`{ "groups": [{
"name": "Writing", "about": "...", "skills": ["portal-article", ...] }] }`), in the order they're shown. The skills
page and `list_skills` follow it, group by group; a group with none of its skills in the release isn't shown. A
skill in no group (shown last, apart), in two, or a group naming a skill the release lacks is a finding for the
skills repository.

### Tool debt: the workarounds the skills carry

When a tool is awkward, a sentence in a skill routes around it ("if this returns none, retry with that key"). The
sentence is cheap to write once, but every run that follows it pays: an extra call, more to read, a step an agent
can miss. When one misses it, the finished piece is worse, often with nothing to say so. A fix in the tool pays once,
for every skill and every client. So the skills list their workarounds in `workarounds.json`, beside
`tools-used.json`, and this server shows them as debt owed by the services:

```json
{ "workarounds": [{
  "id": "search-quotes-by-quote-key", "service": "quote-mcp", "tools": ["search_quotes"],
  "problem": "...", "workaround": "...", "wanted": "...",
  "cost": ["extra-call", "silent-miss"], "in": ["shared/library.md", "book-brief/SKILL.md"],
  "issue": "https://github.com/jmajerus/quote-mcp/issues/46"
}] }
```

`cost` is one or more of `silent-miss` (skipping the workaround gives a wrong or empty answer, unflagged),
`degraded` (the result is worse even with it), `judgment`, `manual`, `extra-call`, and `context`; entries are shown
worst first, then by how many skill files (`in`) carry them. A malformed file stops the copy, as a malformed
`tools-used.json` does; a missing one is fine.

Debt is shown, not alarmed on: each service's page has a Workarounds section (problem, what the skills do instead,
what's wanted, the costs, the issue and whether it's open), its tools are marked in the tool tables, `/tools` counts
them, the overview notes them beside the service (with how many are ready to drop, or closed as not planned or a
duplicate), and `status` gives each service's count (`findings` with
`workarounds: true` gives the list). Findings fire only when something changes or wants a decision:
`workarounds:tool-gone` (a tool an entry names is no longer listed), `workarounds:issue-closed` (its issue, read
hourly from GitHub, is closed: drop the workaround if the tool now does what's wanted; closed as not planned, decide
whether it's an accepted limit or file a new issue; closed as a duplicate, point the entry at the issue that supersedes it), and `workarounds:no-issue`
(a `silent-miss` or `degraded` one with no issue filed, owned by the service's repository, or its fork when it runs from one).

## What it serves

| Path | Who | What |
|---|---|---|
| `/` | anyone | the public overview: services and findings by owner, and a card for each other tab with its count and how it stands. No addresses, no error text, no links to anything writable. Every public page has the same row of tabs (Overview, Tools, Skills, Subscribers, Publishing, and Admin on the LAN) |
| `/skills` | anyone | the skills this release carries: what each does, the services it works through, and whether the tools it calls are still listed |
| `/subscribers` | anyone | each terminology subscriber: current, behind, or blocked, and when it last asked. Not what a blocked one said; that's on `/admin`. No page for a suite without a registry |
| `/publishing` | anyone | each instance of the publishing app: up or down, how many pieces it has published, its site, and what it runs. Nothing of what isn't published. On the LAN each name opens the app. No page for a suite without one |
| `/services/<name>` | anyone | one service's page: up or down, its version, its tools, with the portal the suite config puts each in and whether the skills call it (✓) or only mention it, the workarounds the skills carry for them, its findings (summaries only), and, where another service keeps them, its numbers (for zotero-mcp, the library's items, collections, notes, and attachments from holdings-mcp's mirror; counts only, no library ID). The public page links here for a service with no public page of its own, such as zotero-mcp |
| `/tools` | anyone | every tool the suite lists, as the suite config sorts it: counts by group and service, then a table for each group, with whether the skills call each tool (✓) or only mention it, and any a list names that its service no longer lists. Tool names only |
| `/favicon.svg` | anyone | the pages' icon: a heartbeat on deep teal, in the siblings' style |
| `/admin` | LAN | everything on one page (services, tool counts, publishing instances, subscribers, skills), with what each failing source said, the services' admin pages, the holdings worklist, and **Poll now** (checks everything at once, then says which findings it opened and closed) |
| `POST /admin/poll` | LAN | the admin page's button: poll now, then back to `/admin`. Only with a browser's word that it came from this server's page (`Origin` or `Sec-Fetch-Site`) |
| `POST /admin/skills/rollback`, `/admin/skills/resume` | LAN | with `skills.auto_sync`, the admin page's buttons: serve the synced tag below the one served and skip the one rolled back from, or take the latest tag again; then poll and go back to `/admin`. The same check as `/admin/poll` |
| `/health` | LAN | this server's own health, under the contract, with the skills ref it carries |
| `/api/status` | LAN | the last poll in full, as JSON |
| `POST /api/poll` | LAN | poll now (after a deploy, say), listing every service's tools afresh, answering with the poll. For curl and scripts; refused when a browser says another site sent it |
| `/mcp` | LAN, or Cloudflare Access | the four tools |

Neither page changes anything; the admin page links to pages that do. Through the tunnel, everything on port
8000 needs a verified Access token: with one, the pages marked "anyone" and `/mcp` answer, and everything else is a 404. Like the other servers, this one has two hostnames:
`authoring-ops.majerus.us`, which no Access application covers, for the public page; and
`authoring-ops-mcp.majerus.us`, which the suite's MCP application covers whole (with managed OAuth for the
portal). Keep that application on the whole host: scoped to `/mcp`, it stops answering the OAuth discovery
addresses at the host's root (`/.well-known/oauth-protected-resource` and the rest), and MCP clients can't sign in.

The public hostname belongs on a port of its own, 8001 (`OPS_PUBLIC_PORT`; `off` closes it), as in the sibling
services: route `authoring-ops.majerus.us` to `http://authoring-ops-mcp.localdomain:8001`, and
`authoring-ops-mcp.majerus.us` to port 8000. Port 8001 serves the pages marked "anyone" above and answers 404 to
everything else, whatever headers a request carries. Let the public tunnel's connector reach port 8001 and block it
from port 8000, which trusts direct LAN requests.

The public page links each service's name to its own public page (`public` in the suite config), or, for one
with none, to its page here under `/services/`; `/admin` links it to the repository, and each deployed commit to
that commit. A service without `/health` (a third party) gets its version from what it reports when a client
connects for the tool listing.

For a service run from a fork, the server checks GitHub hourly: how many commits the running commit (the one
read from its server; the branch's tip while it can't be read) is ahead of and behind upstream's latest release and
upstream's default branch, and how many commits on the branch aren't deployed yet. The public page, the service's
page, and `status` show it. Being behind upstream isn't a finding, since it isn't wrong; it's there for deciding
when to rebase before the next change. A deploy shows within ten minutes, or at once after `POST /api/poll`. It needs no token (a handful of
requests an hour); `GITHUB_TOKEN`, if set, is sent.

A finding keeps its `summary` safe for the public page and puts what the failing source said (an error, a
reason) in `detail`, which `/admin` and the `findings` tool show.

## Run it

```
npm install
npm run skills -- --worktree   # copy the skills from ../authoring-skills as they are now
npm run status     # poll the suite once and print the answer
npm run serve      # the dashboard at http://localhost:8000/, MCP at /mcp
npm test
```

Needs Node 22 and a place on the LAN. No settings are required; [.env.example](.env.example) lists them.

## Deploy

```
npm run deploy -- --provision   # once, after the container exists: Node, the ops user, directories
npm run deploy -- --env         # ACCESS_TEAM_DOMAIN and OPS_POLL_SECONDS from .env
npm run deploy                  # build, test, carry the skills, install, restart, health-check
npm run deploy -- --authorize zotero-mcp   # once: let this server read which commit zotero-mcp runs
```

On holdings-mcp's pattern, to `authoring-ops-mcp.localdomain`: a release directory per deploy, rollback on a
failed health check, and the branch and commit recorded for `/health`. The deploy installs and enables the
systemd unit itself. `AUTHORING_DEPLOY_PASSWORD` in `.env` is the `authoring` login's.

### A service run from a fork

zotero-mcp is someone else's project, run from a fork (`jmajerus/zotero-mcp`, branch `lan`). This server doesn't
deploy it: the fork's own script does, from a zotero-mcp checkout (`node lan/deploy.mjs`; see the fork's
`lan/README.md`). What this server needs is which commit is installed. Every ten minutes it reads it from the
server, over SSH, from pip's record of the install (`direct_url.json`), the same record the fork's deploy reads.
The service's `fork.installed` in the suite config says where: `ssh` (user@host), `host_key`, `venv`, `package`.
`host_key` pins the host's public key (`ssh-keyscan -t ed25519 <host>` from a machine that already trusts it, or
`/etc/ssh/ssh_host_ed25519_key.pub` on the host): a host answering with any other key isn't asked. The commit last
read is kept in the state file, so a restart while the server can't be read still knows it.

The SSH key is the `ops` user's, made by `npm run deploy -- --provision`. After a deploy,

```
npm run deploy -- --authorize zotero-mcp
```

puts it on the login `fork.installed` names (provisioning first if ops has no key yet), restricted to the one
command that prints the commit, replacing any line that already holds that key; then it reads the commit once
as ops, from the deployed release, to show it works. It logs in to the fork's LXC with this machine's key (or
the `authoring` password) and the pinned host key. Running it again changes nothing. The line it writes
(`src/installed.ts`'s `installedCommand`, with each `"` written `\"`):

```
restrict,command="/opt/zotero-mcp/venv/bin/python -c 'import json, os, importlib.metadata as m; d = m.distribution(\"zotero-mcp-server\"); t = d.read_text(\"direct_url.json\"); f = [p for p in (d.files or []) if p.name == \"direct_url.json\"]; print(json.loads(t).get(\"vcs_info\", {}).get(\"commit_id\", \"\") if t else \"\", int(os.path.getmtime(f[0].locate())) if f else \"\")'" ssh-ed25519 AAAA… ops@authoring-ops-mcp
```

Until the key is in place the comparisons are of the branch's tip, and after half an hour there's a finding.

For the portal, the host needs its own Cloudflare Access application (self-hosted, with the same policy and
OAuth setting as the other servers). Without one, the tunnel passes requests through with no token, the server
answers 401, and the portal has no sign-in to follow.

## Interop runs

[docs/interop/](docs/interop/) keeps the whole-suite test runs: a piece written through all six servers, and
the findings it turned up, each with an owner.
