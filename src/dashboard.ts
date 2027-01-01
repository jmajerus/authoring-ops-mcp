import type { Finding, ServiceState } from "./findings.js";
import { type ForkState, forkLine } from "./github.js";
import type { StatsState } from "./probes.js";
import { VERSION } from "./version.js";
import type { PortalConfig } from "./config.js";
import type { PortalRow, Snapshot, WorkaroundRow } from "./poller.js";
import { COST_KINDS, type CostKind, type ToolUsage, hurtsProduct, versionLabel } from "./skills.js";
import { compareTags } from "./skill-tree.mjs";

/**
 * Two views of the last poll. The public one (/) is safe for anyone to see: no addresses, no error text, no
 * links to anything writable. The admin one (/admin, LAN only) adds what a person fixing things needs: what
 * each failing source said, the services' admin pages, the worklist, and a button to poll now. Neither page
 * changes anything itself; the admin page links to pages that do.
 */
export interface PageOptions {
  admin?: boolean;
  /** The public page, seen from the LAN: link to /admin. */
  lan?: boolean;
  now?: number;
}

export const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** "3 d", "5 h", "12 min": how long ago, to the nearest unit worth reading. */
export function ago(iso: string | null | undefined, now: number): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return "";
  const minutes = Math.max(0, Math.round((now - t) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 90) return `${minutes} min`;
  if (minutes < 36 * 60) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / 1440)} d`;
}

const pill = (state: "up" | "stale" | "down", label: string) => `<span class="pill ${state}"><span class="dot"></span>${esc(label)}</span>`;
const link = (url: string | undefined, label: string) => (url && /^https?:\/\//.test(url) ? `<a href="${esc(url)}">${esc(label)}</a>` : esc(label));
/** The portal's web page: the config names its MCP address, which a browser can't use. */
const site = (url: string) => { try { return new URL("/", url).href; } catch { return undefined; } };
const portalLink = (url: string) => `${link(site(url), new URL(url).host)} <span class="s">(MCP at <code>${esc(url)}</code>)</span>`;
/**
 * The portals the suite's tools are served through, the one with the skills first. The public page only names them,
 * each linked to its web page; the LAN and admin pages give each one's MCP address. With no portals in the config, its
 * one portal, the same way.
 */
const portalsAbout = (s: Snapshot, inside: boolean) => {
  const named = (s.portals ?? []).filter((p) => p.hostname).sort((a, b) => Number(b.skills) - Number(a.skills));
  if (!named.length) return s.portal ? `<p class="s">Portal: ${inside ? portalLink(s.portal) : link(site(s.portal), new URL(s.portal).host)}</p>` : "";
  const role = (p: PortalRow) => (named.length > 1 ? (p.skills ? ", the one every session has" : ", added beside it") : "");
  if (!inside) return `<p class="s">Portals: ${named.map((p) => link(`https://${p.hostname}/`, p.name)).join(" · ")}</p>`;
  return `<p class="s">Portals: ${named.map((p) => `<strong>${esc(p.name)}</strong> at <code>${esc(`https://${p.hostname}/mcp`)}</code>${role(p)}`).join("; ")}.</p>`;
};
/** "Polled 3 min ago.", or "Polled just now." */
const polled = (iso: string, now: number) => `Polled ${since(iso, now)}.`;
const time = (iso: string | null | undefined, now: number) => (iso ? `<span title="${esc(iso)}">${esc(ago(iso, now))}</span>` : "");
/** "5 min ago", or "just now" with no "ago" after it. */
const since = (iso: string | null | undefined, now: number) => (iso ? `${time(iso, now)}${ago(iso, now) === "just now" ? "" : " ago"}` : "");

const STYLE = `:root{color-scheme:light dark;--border:#8884;--surface:#8881;--mut:#777;--ok:#1a7f37;--warn:#9a6700;--danger:#b3261e}
@media (prefers-color-scheme:dark){:root{--mut:#999;--ok:#3fb950;--warn:#d29922;--danger:#f85149}}
body{font:15px/1.5 system-ui,sans-serif;max-width:68rem;margin:0 auto;padding:24px 16px}
h1{margin:0 0 4px;font-size:1.5rem}h2{margin:32px 0 8px;font-size:1.1rem}
.s{color:var(--mut);font-size:.87rem}.wrap{overflow-x:auto}
table{border-collapse:collapse;width:100%}th{text-align:left;font-weight:600;font-size:.82rem;color:var(--mut)}
th,td{vertical-align:top;padding:8px 14px 8px 0;border-bottom:1px solid var(--border);white-space:nowrap}td.w{white-space:normal}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
table.fixed{table-layout:fixed}table.fixed td{overflow:hidden;text-overflow:ellipsis}tbody.nest td{border-bottom:none;padding-top:3px;padding-bottom:3px}tbody.nest tr.end td,tbody.nest td[rowspan]{border-bottom:1px solid var(--border);padding-bottom:8px}tbody.nest tr.start td{padding-top:8px}
code{font:.86rem ui-monospace,monospace}
.pill{display:inline-block;border:1px solid var(--border);background:var(--surface);border-radius:999px;padding:2px 10px;font-size:.84rem}
.pill .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:var(--danger)}
.pill.up .dot{background:var(--ok)}.pill.stale .dot{background:var(--warn)}
ul{margin:4px 0 0;padding-left:1.2rem}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:10px;margin:8px 0 12px}
.card{border:1px solid var(--border);background:var(--surface);border-radius:10px;padding:12px 14px}
.card strong{display:block;font-size:1.5rem;line-height:1.3;font-variant-numeric:tabular-nums}
a.card{display:block;color:inherit;text-decoration:none}a.card:hover{border-color:var(--mut)}a.card .pill{margin-top:6px}
.tabs{display:flex;flex-wrap:wrap;gap:2px;margin:0 0 20px;padding-bottom:8px;border-bottom:1px solid var(--border)}
.tabs a{color:inherit;text-decoration:none;padding:4px 12px;border-radius:6px;font-size:.92rem}
.tabs a:hover{background:var(--surface)}.tabs a[aria-current="page"]{background:var(--surface);border:1px solid var(--border);font-weight:600}`;

/**
 * The service a finding's fix belongs to: the first service its owner names, by name or repository. A check that
 * names two ("corpus-mcp for a book, quote-mcp for quotes") counts under the first. Undefined when it names none
 * (the skills repository, the portal's toggles).
 */
export function ownerOf(f: Finding, services: ServiceState[]): string | undefined {
  let best: { name: string; at: number } | undefined;
  for (const v of services) {
    for (const key of [v.name, v.repo].filter((k): k is string => !!k)) {
      const m = new RegExp(`(^|[^\\w/-])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w-])`).exec(f.fix);
      if (m && (!best || m.index < best.at)) best = { name: v.name, at: m.index };
    }
  }
  return best?.name;
}

/** The skills' workarounds by the service at fault, worst first. */
const workaroundsBy = (s: Snapshot) => {
  const by: Record<string, WorkaroundRow[]> = {};
  for (const w of s.skills?.workarounds ?? []) (by[w.service] ??= []).push(w);
  return by;
};

/**
 * A service's workarounds on the list: the count, and how many have their issue closed (the fix shipped, the skills
 * not yet dropping it), so one ready to drop doesn't look like one still waiting.
 */
function owedLine(owed: WorkaroundRow[]): string {
  const n = owed.length, count = `${n} workaround${n === 1 ? "" : "s"}`;
  // Closed as not planned or a duplicate: a decision or a new link, not a removal.
  const closedAs = (reason: string) => owed.filter((w) => w.issue_state === "closed" && w.issue_state_reason === reason).length;
  const ready = owed.filter((w) => w.issue_state === "closed" && !OTHER_CLOSES.includes(w.issue_state_reason ?? "")).length;
  if (n === 1) {
    const w = owed[0];
    if (w.issue_state !== "closed") return count;
    return ready ? `${count}, issue closed, ready to drop` : `${count}, issue closed as ${closeWords(w.issue_state_reason!)}`;
  }
  const parts = [
    ready ? `${ready === n ? "all" : ready} ready to drop` : "",
    ...OTHER_CLOSES.map((r) => { const k = closedAs(r); return k ? `${k === n ? "all" : k} closed as ${closeWords(r)}` : ""; }),
  ].filter(Boolean);
  return [count, ...parts].join(", ");
}

/** The state_reasons that close an issue without the fix: the workaround stays until someone decides. */
const OTHER_CLOSES = ["not_planned", "duplicate"];
const closeWords = (reason: string) => reason.replace("_", " ");

const attention = (n: number) => pill("stale", `${n} need${n === 1 ? "s" : ""} attention`);

const GATUS_HEAD = `<th title="average response time over 24 hours, from Gatus">24h</th>`;
const uptimeBadge = ({ uptime }: ServiceState) =>
  uptime ? `<a href="${esc(uptime.page)}"><img src="${esc(`${uptime.api}/24h/badge.svg`)}" alt="response time, 24 hours" height="20"></a>` : "";

function servicesTable(s: Snapshot, now: number, admin: boolean, lan: boolean): string {
  // Gatus is on the LAN: its response-time badges only where the reader is too.
  const gatus = (admin || lan) && s.services.some((v) => v.uptime);
  const owned = new Map<string, Finding[]>();
  for (const f of s.findings) {
    const owner = ownerOf(f, s.services);
    if (owner) owned.set(owner, [...(owned.get(owner) ?? []), f]);
  }
  const owed = workaroundsBy(s);
  const rows = s.services.map((v) => {
    // A fork's server has no /health: its commit and install time are the ones read from the server.
    const installed = v.fork?.installed;
    const d = v.health?.deployed ?? (installed ? { commit: installed.commit, at: installed.installed_at } : undefined);
    const notes = [
      d?.branch && d.branch !== "main" ? pill("stale", d.branch) : "",
      d?.dirty ? pill("stale", "uncommitted changes") : "",
      v.up && v.tools && !v.tools.ok ? pill("down", "no tool listing") : "",
      v.third_party ? `<span class="s">third party</span>` : "",
      v.fork && forkLine(v.fork) ? `<span class="s">fork: ${esc(forkLine(v.fork))}</span>` : "",
      // Debt the skills carry for it: a note, not a pill, so it doesn't change how the service stands.
      owed[v.name]?.length ? `<a class="s" href="${esc(servicePath(v.name))}#workarounds">${owedLine(owed[v.name])}</a>` : "",
      admin && !v.up ? `<span class="s">${esc(v.health?.error ?? v.tools?.error)}</span>` : "",
    ].filter(Boolean).join(" ");
    // The public page links each service's own public page; the admin page links the code.
    const repo = admin && (v.repo ?? v.fork?.repo) ? `https://github.com/${v.repo ?? v.fork!.repo}` : undefined;
    const commit = d?.commit ? link(repo && `${repo}/commit/${d.commit}`, d.commit.slice(0, 7)) : "";
    const name = admin ? link(repo, v.name) : v.public ? link(v.public, v.name) : `<a href="${esc(servicePath(v.name))}">${esc(v.name)}</a>`;
    // The count for anyone. On the LAN it opens the page that lists them: the worklist that keeps a check's
    // findings, or the service's admin page; findings bound for different pages get a count each.
    const mine = owned.get(v.name) ?? [];
    let needs = "";
    if (mine.length && !(admin || lan)) needs = attention(mine.reduce((n, f) => n + (f.items ?? 1), 0));
    else if (mine.length) {
      const to = new Map<string, number>();
      for (const f of mine) { const href = f.link ?? v.admin ?? ""; to.set(href, (to.get(href) ?? 0) + (f.items ?? 1)); }
      needs = [...to].map(([href, n]) => (/^https?:\/\//.test(href) ? `<a href="${esc(href)}">${attention(n)}</a>` : attention(n))).join(" ");
    }
    return `<tr><td>${name}</td><td>${pill(v.up ? "up" : "down", v.up ? "up" : "down")} <span class="s">${time(v.since, now)}</span></td>
<td>${esc(v.health?.version ?? v.tools?.version)}</td><td><code>${commit}</code></td><td>${time(d?.at, now)}</td>
<td class="n">${v.tools ? v.tools.names.length : ""}</td><td>${needs}</td><td class="w">${notes}</td>${gatus ? `<td>${uptimeBadge(v)}</td>` : ""}${admin ? `<td>${v.admin ? link(v.admin, "admin") : ""}</td>` : ""}</tr>`;
  }).join("\n");
  return `<div class="wrap"><table><thead><tr><th>Service</th><th>State, for</th><th>Version</th><th>Commit</th><th>Deployed</th><th class="n"><a href="/tools">Tools</a></th><th>Needs attention</th><th></th>${gatus ? GATUS_HEAD : ""}${admin ? "<th></th>" : ""}</tr></thead>
<tbody>${rows}</tbody></table></div>${elsewhere(s)}`;
}

/** Findings whose fix is in no service: one line, the count and where. */
function elsewhere(s: Snapshot): string {
  const rest = s.findings.filter((f) => !f.instance && !ownerOf(f, s.services));
  if (!rest.length) return "";
  const where = [...new Set(rest.map((f) => f.fix))];
  return `<p>${attention(rest.length)} <span class="s">outside the services: ${esc(where.join("; "))}</span></p>`;
}

/** How the terminology's subscribers stand: for the subscribers page and its card on the overview. */
function subscribersState(s: Snapshot): string {
  const subs = s.subscribers;
  if (!subs) return "";
  if (!subs.ok) return pill("down", "unreadable");
  const blocked = subs.items.filter((u) => u.blocked).length, behind = subs.items.filter((u) => !u.blocked && u.pending).length;
  return blocked ? pill("down", `${blocked} blocked`) : behind ? pill("stale", `${behind} behind`) : pill("up", "all current");
}

function subscribersTable(s: Snapshot, now: number, admin: boolean, heading: "h1" | "h2" = "h2"): string {
  const subs = s.subscribers;
  if (!subs) return "";
  if (!subs.ok) return `<${heading}>Terminology subscribers</${heading}><p>${pill("down", "unreadable")}${admin ? ` <span class="s">${esc(subs.error)}</span>` : ""}</p>`;
  const rows = subs.items.map((u) => {
    const state = u.blocked ? pill("down", "blocked") : u.pending ? pill("stale", `${u.pending} behind`) : pill("up", "current");
    return `<tr><td>${esc(u.label)}</td><td>${state}</td><td>${esc(u.schemes.join(", "))}</td><td>${time(u.last_seen, now)}</td><td class="w s">${admin ? esc(u.blocked ?? "") : ""}</td></tr>`;
  }).join("\n");
  return `<${heading}>Terminology subscribers${subs.head !== undefined ? ` <span class="s">head ${esc(subs.head)}</span>` : ""}</${heading}>
<div class="wrap"><table><thead><tr><th>Subscriber</th><th>State</th><th>Schemes</th><th>Last seen</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** How the publishing instances stand: for their page's card on the overview. */
function publishingState({ instances }: NonNullable<Snapshot["publishing"]>, findings: Finding[]): string {
  const down = instances.filter((i) => !i.up).length, open = findings.filter((f) => f.instance).length;
  return down ? pill("down", `${down} down`) : open ? attention(open) : pill("up", "all up");
}

/** The instances in a table. Where each is run, and what a failing one said, are for the LAN and the admin page. */
function publishingTable(s: Snapshot, now: number, admin: boolean, lan: boolean, heading: "h1" | "h2" = "h2"): string {
  if (!s.publishing) return "";
  const { app, repo, instances } = s.publishing;
  const inside = admin || lan;
  const gatus = inside && instances.some((i) => i.uptime);
  const rows = instances.map((i) => {
    const d = i.health?.deployed;
    const open = s.findings.filter((f) => f.instance === i.name).length;
    const notes = [
      d?.branch && d.branch !== "main" ? pill("stale", d.branch) : "", d?.dirty ? pill("stale", "uncommitted changes") : "",
      admin && !i.up ? `<span class="s">${esc(i.health?.error)}</span>` : "",
    ].filter(Boolean).join(" ");
    const commit = d?.commit ? link(admin && repo ? `https://github.com/${repo}/commit/${d.commit}` : undefined, d.commit.slice(0, 7)) : "";
    return `<tr><td>${link(inside ? i.admin : undefined, i.name)}</td><td>${pill(i.up ? "up" : "down", i.up ? "up" : "down")} <span class="s">${time(i.since, now)}</span></td>
<td class="n">${esc(i.health?.published)}</td><td>${i.public ? link(i.public, new URL(i.public).host) : ""}</td><td><code>${commit}</code></td><td>${time(d?.at, now)}</td>
<td>${open ? attention(open) : ""}</td><td class="w">${notes}</td>${gatus ? `<td>${uptimeBadge(i)}</td>` : ""}</tr>`;
  }).join("\n");
  return `<${heading}>Publishing</${heading}>
<p class="s">Each instance of ${esc(app)} keeps one site's pieces, and takes them through review to where they are published. The count is of pieces that readers can see now.</p>
<div class="wrap"><table><thead><tr><th>Instance</th><th>State, for</th><th class="n">Published</th><th>Site</th><th>Commit</th><th>Deployed</th><th>Needs attention</th><th></th>${gatus ? GATUS_HEAD : ""}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** Whether every tool the skills call is still listed: for the skills page and its card on the overview. */
function skillsState(s: Snapshot): string {
  const grouping = (id: string) => /^skills:(ungrouped|grouped-twice|group-unknown):/.test(id);
  // A newer tag, held back or not yet served, is about the next skills, not these.
  const next = (id: string) => /^skills:(newer-tag|sync-blocked|sync-paused|sync-failed)$/.test(id);
  const drift = s.findings.filter((f) => f.id.startsWith("skills:") && !grouping(f.id) && !next(f.id));
  const groups = s.findings.filter((f) => grouping(f.id));
  const has = (id: string) => s.findings.some((f) => f.id === id);
  const sync = s.skills?.sync;
  const tag = has("skills:newer-tag") ? s.skills?.upstream?.latest_tag?.name : undefined;
  return drift.some((f) => f.severity === "fail") ? pill("down", "a tool is gone") : drift.length ? pill("stale", "tool list out of step")
    : groups.length ? pill("stale", "groups out of step")
    : has("skills:sync-blocked") && sync?.blocked ? pill("stale", `${sync.blocked.tag} held back`)
    : has("skills:sync-paused") && sync?.skip_tag ? pill("stale", `${sync.skip_tag} skipped`)
    : tag ? pill("stale", `${tag} available`) : pill("up", "every tool they call is listed");
}

/**
 * What the skills repository has that this release doesn't serve, in a few words: a newer tag, else commits on its
 * default branch, else that it's up to date. With links, for the skills page; without, for the overview's card,
 * which is a link itself. Empty when GitHub hasn't been asked (no repo or commit) or never answered.
 */
function upstreamLine(s: Snapshot, links: boolean, now: number): string {
  const u = s.skills?.upstream;
  const { repo, commit, ref } = s.skills?.version ?? { ref: "" };
  if (!u || !repo || !commit) return "";
  const to = (target: string, label: string) => (links ? link(`https://github.com/${repo}/compare/${commit}...${encodeURIComponent(target)}`, label) : esc(label));
  const commits = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;
  const tag = u.latest_tag && u.latest_tag.ahead > 0 && u.latest_tag.name !== ref ? u.latest_tag : undefined;
  const line = tag ? to(tag.name, `Newer tag ${tag.name} (${commits(tag.ahead)} ahead of ${ref})`)
    : u.head && u.head.ahead > 0 ? to(u.head.branch, `${commits(u.head.ahead)} on ${u.head.branch} not yet served`)
    : u.head ? esc(`Up to date with ${u.head.branch}`) : "";
  if (u.ok) return line;
  const why = links ? ` <span class="s">(GitHub didn't answer ${since(u.checked_at, now)}${line ? "; this is from the last check that did" : ""})</span>` : "";
  return line ? `${line}${why}` : links ? `<span class="s">GitHub can't be asked about newer skills just now.</span>` : "";
}

function skillsSection(s: Snapshot, heading: "h1" | "h2" = "h2", now = Date.now()): string {
  if (!s.skills) return `<${heading}>Skills</${heading}><p class="s">This release carries none.</p>`;
  const state = skillsState(s);
  const { version, list } = s.skills;
  // The skills repository is public: each name links to the skill as this release carries it.
  const at = version.repo ? `https://github.com/${version.repo}/tree/${encodeURIComponent(version.commit ?? version.ref)}` : undefined;
  const service = (name: string) => {
    const v = s.services.find((x) => x.name === name);
    const href = v?.public ?? (v ? servicePath(name) : undefined);
    return href ? `<a href="${esc(href)}">${esc(name.replace(/-mcp$/, ""))}</a>` : esc(name.replace(/-mcp$/, ""));
  };
  const rows = (skills: typeof list) => skills.map((k) => `<tr><td>${at ? link(`${at}/${encodeURIComponent(k.name)}`, k.name) : esc(k.name)}</td><td class="w">${esc(k.summary)}</td>
<td class="w">${k.services.map(service).join(", ")}${k.extra_portals ? ` <span class="s" title="Some of its tools are in another portal, added beside this one">+ ${esc(k.extra_portals.join(", "))}</span>` : ""}</td><td>${k.missing.length ? pill("down", `${k.missing.length} gone`) : pill("up", "ok")}</td></tr>`).join("\n");
  const table = (skills: typeof list) => `<div class="wrap"><table><thead><tr><th>Skill</th><th>What it does</th><th>Calls</th><th></th></tr></thead><tbody>${rows(skills)}</tbody></table></div>`;
  const services = new Set(list.flatMap((k) => k.services)).size;
  // In groups, in skill-groups.json's order, when the release has one: a group with none of its skills here is left
  // out, and a skill in no group comes last, under its own heading.
  const sub = heading === "h1" ? "h2" : "h3";
  const upstream = upstreamLine(s, true, now);
  const groups = s.skills.groups?.map((g) => ({ ...g, skills: list.filter((k) => k.group === g.name) })).filter((g) => g.skills.length);
  const loose = list.filter((k) => !k.group);
  const body = groups
    ? [...groups.map((g) => `<${sub} id="${esc(anchor(g.name))}">${esc(g.name)} <span class="s">${g.skills.length}</span></${sub}>
${g.about ? `<p class="s">${esc(g.about)}</p>\n` : ""}${table(g.skills)}`), ...(loose.length ? [`<${sub}>In no group <span class="s">${loose.length}</span></${sub}>\n${table(loose)}`] : [])].join("\n")
    : table(list);
  const synced = syncLines(s, now);
  return `<${heading}>Skills <span class="s">${esc(versionLabel(version))}</span></${heading}>
<p>${state} <span class="s">${list.length} skill${list.length === 1 ? "" : "s"}${groups ? ` in ${groups.length} group${groups.length === 1 ? "" : "s"}` : ""}, calling ${s.skills.tools_checked} tools across ${services} service${services === 1 ? "" : "s"}. Installed in a client, or read from this server's <code>list_skills</code> and <code>get_skill</code>.</span></p>
${upstream ? `<p class="upstream">${upstream}</p>\n` : ""}${synced}${body}`;
}

/**
 * With skills.auto_sync: that the skills follow the repository's tags, the last switch, and any newer tag held
 * back (with why) or skipped after a rollback. A fetch that failed is left to its finding: its error is no
 * public page's business.
 */
function syncLines(s: Snapshot, now: number): string {
  const sync = s.skills?.sync;
  if (!sync) return "";
  const ref = s.skills!.version.ref;
  const above = (tag: string) => compareTags(tag, ref) > 0;
  const last = sync.last_sync;
  const lines = [`Auto-synced from GitHub tags${last ? `: ${last.rollback ? "rolled back" : "moved"} from ${esc(last.from)} to ${esc(last.to)} ${since(last.at, now)}` : ""}.`];
  if (sync.blocked && above(sync.blocked.tag)) lines.push(`${pill("stale", "held back")} ${esc(sync.blocked.tag)}, because ${esc(sync.blocked.reasons.join("; "))}. It's checked again when a service's tools or the portal list change, or on Poll now.`);
  if (sync.skip_tag && above(sync.skip_tag)) lines.push(`Tags up to ${esc(sync.skip_tag)} are skipped after a rollback, until a later one ships or auto-sync is resumed on /admin.`);
  return lines.map((l) => `<p class="s sync">${l}</p>\n`).join("");
}

/** "Research aids" → "research-aids", for a heading's id. */
const anchor = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** The last poll by hand, as the poller keeps it. */
export interface ByHand { at: string; took_ms: number; opened: Finding[]; closed: Finding[] }

/** What the last Poll now found, under the button: so a click that changed nothing on the page still says so. */
function byHandLine(b: ByHand | undefined, now: number): string {
  if (!b) return "";
  const list = (fs: Finding[]) => `<ul class="s">${fs.map((f) => `<li>${esc(f.summary)}</li>`).join("")}</ul>`;
  const took = b.took_ms < 1000 ? "under a second" : `${Math.round(b.took_ms / 1000)} s`;
  const head = `Last polled by hand ${since(b.at, now)} (took ${esc(took)}): `;
  if (!b.opened.length && !b.closed.length) return `<p class="s">${head}no finding opened or closed.</p>`;
  const n = (k: number, what: string) => `${k} finding${k === 1 ? "" : "s"} ${what}`;
  return `<p class="s">${head}${[b.opened.length ? n(b.opened.length, "opened") : "", b.closed.length ? n(b.closed.length, "closed") : ""].filter(Boolean).join(", ")}.</p>
${b.opened.length ? `<p class="s">Opened:</p>${list(b.opened)}` : ""}${b.closed.length ? `<p class="s">Closed:</p>${list(b.closed)}` : ""}`;
}

/** With skills.auto_sync: rolling back to the synced tag below the one served, and resuming after a rollback. */
function skillsControls(s: Snapshot): string {
  const sync = s.skills?.sync;
  if (!sync) return "";
  const ref = s.skills!.version.ref;
  const forms = [
    sync.rollback_to ? `<form method="post" action="/admin/skills/rollback"><button type="submit">Roll back skills to ${esc(sync.rollback_to)}</button> <span class="s">Serves ${esc(sync.rollback_to)} in place of ${esc(ref)}, and skips tags up to ${esc(ref)} until a later one ships or auto-sync is resumed.</span></form>` : "",
    sync.skip_tag ? `<form method="post" action="/admin/skills/resume"><button type="submit">Resume auto-sync (${esc(s.skills?.upstream?.latest_tag?.name ?? sync.skip_tag)})</button> <span class="s">Takes the latest tag again, if it passes the checks.</span></form>` : "",
  ].filter(Boolean);
  return forms.map((f) => `${f}\n`).join("");
}

/** The admin page's own section: where the fixes are made, and polling now. */
function adminSection(s: Snapshot, worklist: string | undefined, byHand?: ByHand, now = Date.now()): string {
  const links = [
    worklist ? `<li>${link(worklist, "Cross-service worklist")} <span class="s">holdings-mcp: dismiss or restore a finding</span></li>` : "",
    ...s.services.filter((v) => v.admin).map((v) => `<li>${link(v.admin, `${v.name} admin`)}</li>`),
    s.portal ? `<li>${link(site(s.portal), "The portal")}</li>` : "",
  ].filter(Boolean).join("\n");
  return `<h2>Admin</h2>
<form method="post" action="/admin/poll"><button type="submit">Poll now</button> <span class="s">Checks everything at once (each service, its tool list, GitHub, and Cloudflare) instead of at each one's next scheduled time. It only reads: no service is changed.${s.skills?.sync ? " A newer skills tag that passes the checks is served, as on any poll." : ""}</span></form>
${skillsControls(s)}${byHandLine(byHand, now)}
${links ? `<ul>${links}</ul>` : ""}`;
}

const num = (n: number) => n.toLocaleString("en-US");
/** "journalArticle" → "journal article". */
const typeName = (t: string) => t.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
/** A library's name for a public page: which kind it is, not whose. */
const libraryName = (l: string) => (l.startsWith("users/") ? "Personal library" : l.startsWith("groups/") ? "Group library" : "Library");

/** What the service serves, in numbers another service keeps (holdings-mcp's mirror, for zotero-mcp). Counts only. */
function statsSection(st: StatsState, owner: string | undefined, now: number): string {
  if (!st.libraries.length) return `<h2>Library</h2><p class="s">${st.ok ? "No libraries reported." : "The numbers can't be read just now."}</p>`;
  const many = st.libraries.length > 1;
  const libs = st.libraries.map((l) => {
    const card = (n: number | null, label: string) => (n === null ? "" : `<div class="card"><strong>${num(n)}</strong><span class="s">${esc(label)}</span></div>`);
    const types = Object.entries(l.by_type).sort((a, b) => b[1] - a[1]);
    const shown = types.slice(0, 8).map(([t, n]) => `${esc(typeName(t))} ${num(n)}`);
    const rest = types.slice(8).reduce((n, [, c]) => n + c, 0);
    return `${many ? `<h3>${esc(libraryName(l.library))}</h3>` : ""}
<div class="cards">${card(l.items, "items")}${card(l.collections, "collections")}${card(l.notes, "notes")}${card(l.attachments, "attachments")}</div>
${shown.length ? `<p class="s">${shown.join(" · ")}${rest ? ` · other ${num(rest)}` : ""}</p>` : ""}
<p class="s">${[l.trashed ? `${num(l.trashed)} in the trash` : "", l.searches ? `${num(l.searches)} saved search${l.searches === 1 ? "" : "es"}` : "", l.synced_at ? `synced ${since(l.synced_at, now)}` : ""].filter(Boolean).join(" · ")}</p>`;
  }).join("\n");
  return `<h2>Library${many ? "" : ` <span class="s">${esc(libraryName(st.libraries[0].library))}</span>`}</h2>
${libs}
<p class="s">From ${esc(owner ?? "another service")}'s mirror of Zotero${st.ok ? "" : `; it isn't answering just now, so these are from ${since(st.ok_at, now)}`}.</p>`;
}

/** Which fork a service runs, and how far it is from upstream's latest release and default branch. */
function forkSection(f: ForkState, running: string | undefined, now: number): string {
  const gh = (repo: string, path = "") => `https://github.com/${repo}${path}`;
  const count = (c: { ahead: number; behind: number }) => `${c.ahead} commit${c.ahead === 1 ? "" : "s"} ahead, ${c.behind} behind`;
  const [owner, name] = f.repo.split("/");
  const commit = f.installed?.commit;
  const runningRef = commit ?? `${owner}:${name}:${encodeURIComponent(f.branch)}`;
  const lines = [
    f.release ? `<li>Against upstream's latest release, ${link(gh(f.upstream, `/releases/tag/${encodeURIComponent(f.release.tag)}`), f.release.tag)}${f.release.at ? ` <span class="s">(${since(f.release.at, now)})</span>` : ""}: ${count(f.release)}.</li>` : "",
    f.head ? `<li>Against upstream's ${esc(f.head.branch)}: ${link(gh(f.upstream, `/compare/${encodeURIComponent(f.head.branch)}...${runningRef}`), count(f.head))}.</li>` : "",
    commit && f.undeployed ? `<li>${f.undeployed.ahead ? link(gh(f.repo, `/compare/${commit}...${encodeURIComponent(f.branch)}`), `${f.undeployed.ahead} commit${f.undeployed.ahead === 1 ? "" : "s"} on ${f.branch} not deployed yet`) : `Nothing on ${esc(f.branch)} waiting to be deployed`}${f.undeployed.behind ? `; the installed commit isn't on ${esc(f.branch)}` : ""}.</li>` : "",
    running ? `<li>The server reports version ${esc(running)}.</li>` : "",
  ].filter(Boolean).join("\n");
  const runs = commit
    ? `Runs ${link(gh(f.repo, `/commit/${commit}`), commit.slice(0, 7))}${f.installed?.installed_at ? `, installed ${since(f.installed.installed_at, now)},` : ""} from ${link(gh(f.repo, `/tree/${encodeURIComponent(f.branch)}`), `${f.repo} ${f.branch}`)}`
    : `Runs ${link(gh(f.repo, `/tree/${encodeURIComponent(f.branch)}`), `${f.repo} ${f.branch}`)} <span class="s">(its commit can't be read from the server: the comparisons are of the branch's tip)</span>`;
  const read = commit ? ` The commit was read from the server ${since(f.installed!.read_at, now)}${f.installed_error ? "; the last try to read it failed" : ""}.` : "";
  return `<h2>Source</h2>
<p>${runs}, a fork of ${link(gh(f.upstream), f.upstream)}.</p>
${lines ? `<ul>${lines}</ul>` : ""}
<p class="s">Checked against GitHub ${since(f.checked_at, now)}, hourly.${f.ok ? "" : ` That check didn't answer${lines ? "; these are from the last one that did" : ""}.`}${read}</p>`;
}

/** Where this server serves a service's own page: for one with no public page of its own, a third party's say. */
export const servicePath = (name: string) => `/services/${encodeURIComponent(name)}`;

const pageHead = (title: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="60"><title>${esc(title)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><style>${STYLE}</style></head><body>`;

export type Tab = "overview" | "tools" | "skills" | "subscribers" | "publishing" | "admin";

/**
 * The row of tabs across the top of every page. Subscribers only for a suite that has a registry, and Publishing for
 * one that has a publishing app (or before the first poll says); Admin only on the LAN, where it opens.
 */
function tabs(current: Tab | undefined, s: Snapshot | undefined, lan: boolean): string {
  const all: [Tab, string, string][] = [["overview", "Overview", "/"], ["tools", "Tools", "/tools"], ["skills", "Skills", "/skills"]];
  if (!s || s.subscribers) all.push(["subscribers", "Subscribers", "/subscribers"]);
  if (!s || s.publishing) all.push(["publishing", "Publishing", "/publishing"]);
  if (lan || current === "admin") all.push(["admin", "Admin", "/admin"]);
  return `<nav class="tabs" aria-label="Pages">${all.map(([tab, label, href]) => `<a href="${href}"${tab === current ? ' aria-current="page"' : ""}>${label}</a>`).join("")}</nav>`;
}

/** The head of a page and its tabs; before the first poll, the whole page says so. */
const top = (title: string, current: Tab | undefined, s: Snapshot | undefined, lan: boolean) => `${pageHead(title)}${tabs(current, s, lan)}`;
const waiting = (suite: string, title: string, current: Tab, lan: boolean) =>
  `${top(`${title} · ${suite} suite`, current, undefined, lan)}<h1>${esc(title)}</h1><p class="s">The first poll is still running. This page reloads by itself.</p></body></html>`;

/**
 * One service, as this server sees it from the last poll: up or down, its version and tools, the portal the suite
 * config puts each in, which of them the skills call or mention, and its findings. Public, so as safe as the public
 * page: summaries only, no addresses or errors.
 */
export function servicePage(s: Snapshot, name: string, usage: Record<string, ToolUsage> = {}, now = Date.now(), lan = false, portals: PortalConfig[] = []): string | undefined {
  const v = s.services.find((x) => x.name === name);
  if (!v) return undefined;
  const listed = v.tools?.names ?? [];
  // The Portal column when the suite config sorts tools into portals: the portal whose list has the tool, linked to
  // its group on the tools page; blank for one in no list yet.
  const portalCell = portals.length ? (tool: string) => {
    for (const p of portals) {
      const group = Object.entries(p.groups).find(([, by]) => by[name]?.includes(tool))?.[0];
      if (group) return `<td><a href="/tools#${encodeURIComponent(groupId(p.name, group))}" title="${esc(group)}">${esc(p.name)}</a></td>`;
    }
    return "<td></td>";
  } : () => "";
  const owed = workaroundsBy(s)[name] ?? [];
  const marked = (t: string) => `<code>${esc(t)}</code>${workaroundMark(owed, t, "")}`;
  const rows = listed.map((t) => `<tr><td>${marked(t)}</td>${portalCell(t)}<td>${usageCell(usage[t])}</td></tr>`);
  // A tool the skills call that's gone breaks a skill; one they only mention leaves their text out of date.
  const gone = Object.entries(usage).filter(([t]) => v.tools?.ok && !listed.includes(t));
  rows.push(...gone.map(([t, use]) => `<tr><td>${marked(t)}</td>${portalCell(t)}<td>${pill(use === "mentioned" ? "stale" : "down", `${use}, not listed`)}</td></tr>`));
  const findings = s.findings.filter((f) => ownerOf(f, s.services) === name);
  const version = v.health?.version ?? v.tools?.version;
  const about = [
    v.third_party ? "A third-party server" : "",
    version ? `version ${esc(version)}` : "",
    v.upstream ? link(v.upstream, "its project") : "",
    v.public ? link(v.public, "its own page") : "",
  ].filter(Boolean).join(" · ");
  return `${top(`${name} · ${s.suite} suite`, undefined, s, lan)}
<h1>${esc(name)} ${pill(v.up ? "up" : "down", v.up ? "up" : "down")} <span class="s">for ${time(v.since, now)}</span></h1>
<p class="s">${about ? `${about}. ` : ""}${polled(s.polled_at, now)} Reloads every minute.</p>
${lan && v.uptime ? `<h2>Response time <span class="s">24 hours, from ${link(v.uptime.page, "Gatus")}</span></h2>
<p><a href="${esc(v.uptime.page)}"><img src="${esc(`${v.uptime.api}/24h/chart.svg`)}" alt="${esc(name)}'s response time over 24 hours" style="max-width:100%"></a></p>` : ""}
${v.stats ? statsSection(v.stats, v.stats.owner?.split("/").pop(), now) : ""}
${v.fork ? forkSection(v.fork, version, now) : ""}
<h2>Tools <span class="s">${listed.length}${v.tools && !v.tools.ok ? ", from the last listing that answered" : ""}</span></h2>
${rows.length ? `<div class="wrap"><table><thead><tr><th>Tool</th>${portals.length ? `<th title="the portal the suite config puts it in">Portal</th>` : ""}<th title="${SKILLS_TITLE}">Skills</th></tr></thead><tbody>${rows.join("\n")}</tbody></table></div>` : `<p class="s">None listed.</p>`}
${owed.length ? workaroundsSection(owed) : ""}
<h2 id="attention">Needs attention${findings.length ? ` <span class="s">${findings.length}</span>` : ""}</h2>
${findings.length ? `${lan && v.admin ? `<p>Fixed at ${link(v.admin, `${name} admin`)}.</p>` : ""}
<ul>${findings.map((f) => `<li>${esc(f.summary)} <span class="s">for ${time(f.first_seen, now)}</span>${lan && f.detail ? ` <span class="s">${esc(f.detail)}</span>` : ""}${lan && f.link ? ` ${link(f.link, "details")}` : ""}</li>`).join("\n")}</ul>` : `<p>${pill("up", "nothing")}</p>`}
</body></html>`;
}

const sum = (groups: Record<string, number>) => Object.values(groups).reduce((n, c) => n + c, 0);

/** "; 54 in the authoring portal and 59 in the admin portal, by group": each portal's total, and the page with the rest. */
const portalsLine = (s: Snapshot) => {
  if (!s.portals) return "";
  const parts = s.portals.map((p) => `${sum(p.groups)} in the ${esc(p.name)} portal`);
  return `; ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]}, <a href="/tools">by group</a>`;
};

/** A portal's findings from Cloudflare (its id is portal:<what>:<portal>[:…]), and from its own list. */
const portalFindingsOf = (s: Snapshot, name: string) => s.findings.filter((f) => f.id.startsWith("portal:") && f.id.split(":")[2] === name);

/** How a portal stands: matching its list, out of step, not created, or not read (no token, or Cloudflare not answering). */
function portalState(s: Snapshot, p: PortalRow): string {
  if (!p.hostname) return pill("stale", "not created yet");
  if (!s.portals_read) return `<span class="s">not read: no Cloudflare token</span>`;
  if (!s.portals_read.ok) return pill("stale", "can't be read");
  if (p.found === false) return pill("down", "not found");
  const n = portalFindingsOf(s, p.name).reduce((k, f) => k + (f.items ?? 1), 0);
  return n ? pill("stale", `${n} out of step`) : pill("up", "matches its list");
}

/**
 * Every tool the suite lists, as the suite config sorts them into portals: each portal's groups, with whether the
 * skills call or mention each tool (tools-used.json) and any a list names that its service no longer lists;
 * tools no portal has yet; and, with a Cloudflare token, whether each portal exposes what its list says. Public, as
 * the service pages are: tool names and portal hostnames only.
 */
export function toolsPage(s: Snapshot | undefined, suite: string, portals: PortalConfig[] = [], toolUsage: Record<string, Record<string, ToolUsage>> = {}, options: PageOptions = {}): string {
  const { lan = false, now = Date.now() } = options;
  if (!s) return waiting(suite, "Tools", "tools", lan);
  const head = top(`tools · ${s.suite} suite`, "tools", s, lan);
  const short = (name: string) => name.replace(/-mcp$/, "");
  const serviceLink = (name: string) => {
    const v = s.services.find((x) => x.name === name);
    const href = v?.public ?? (v ? servicePath(name) : undefined);
    return href ? `<a href="${esc(href)}">${esc(short(name))}</a>` : esc(short(name));
  };
  const listing = (name: string) => { const t = s.services.find((v) => v.name === name)?.tools; return t?.ok ? t.names : undefined; };
  const owed = workaroundsBy(s);
  const usageOf = (name: string, tool: string) => toolUsage[name]?.[tool];
  const groups = portals.flatMap((p) => Object.entries(p.groups).map(([group, by]) => ({ group, list: `${p.name} portal`, by })));
  const sorted = new Set(groups.flatMap(({ by }) => Object.entries(by).flatMap(([name, tools]) => tools.map((t) => `${name} ${t}`))));
  const rest = s.services.flatMap((v) => (v.tools?.names ?? []).filter((t) => !sorted.has(`${v.name} ${t}`)).map((t) => ({ name: v.name, tool: t })));
  const gone = groups.flatMap(({ by }) => Object.entries(by).flatMap(([name, tools]) => tools.filter((t) => { const l = listing(name); return l && !l.includes(t); })));
  const count = (by: Record<string, string[]>) => Object.values(by).flat().length;
  const total = (list: string) => groups.filter((g) => g.list === list).reduce((n, g) => n + count(g.by), 0);

  // The workarounds the skills carry, counted on the page whether or not the config sorts the tools.
  const card = (n: number, label: string) => `<div class="card"><strong>${n}</strong><span class="s">${esc(label)}</span></div>`;
  const debt = s.skills?.workarounds ?? [];
  const harm = debt.filter(hurtsProduct).length;
  const debtCard = debt.length ? card(debt.length, `workarounds in the skills${harm ? `, ${harm} that can harm the piece` : ""}`) : "";

  if (!groups.length) {
    const rows = s.services.flatMap((v) => (v.tools?.names ?? []).map((t) => `<tr><td>${serviceLink(v.name)}</td><td><code>${esc(t)}</code>${workaroundMark(owed[v.name] ?? [], t, servicePath(v.name))}</td><td>${usageCell(usageOf(v.name, t))}</td></tr>`));
    return `${head}<h1>Tools <span class="s">${s.tools_total}</span></h1>
<p class="s">The suite config sorts none of them: set <code>portals</code> to say which portal each belongs in.</p>
${debtCard ? `<div class="cards">${debtCard}</div>\n` : ""}<div class="wrap"><table><thead><tr><th>Service</th><th>Tool</th><th title="${SKILLS_TITLE}">Skills</th></tr></thead><tbody>${rows.join("\n")}</tbody></table></div></body></html>`;
  }

  const state = gone.length ? pill("down", `${gone.length} not listed by their service`) : rest.length ? pill("stale", `${rest.length} not sorted`) : pill("up", "every tool sorted");
  const cards = `<div class="cards">${card(s.tools_total, "tools in the suite")}${portals.map((p) => card(total(`${p.name} portal`), `in the ${p.name} portal`)).join("")}${rest.length ? card(rest.length, "not sorted") : ""}${debtCard}</div>`;

  // Each portal as Cloudflare has it.
  const portalRows = (s.portals ?? []).map((p) => {
    const home = p.hostname ? link(`https://${p.hostname}/`, p.hostname) : `<span class="s">no hostname yet</span>`;
    const why = portalFindingsOf(s, p.name).map((f) => `<li>${esc(f.summary)}</li>`).join("");
    return `<tr><td>${esc(p.name)}${p.skills ? ` <span class="s">where the skills run</span>` : ""}</td><td>${home}</td><td class="n">${sum(p.groups)}</td><td>${portalState(s, p)}${why ? `<ul class="s">${why}</ul>` : ""}</td></tr>`;
  }).join("\n");
  const portalTable = `<h2>Portals</h2>
<div class="wrap"><table><thead><tr><th>Portal</th><th>Hostname</th><th class="n">Tools</th><th>In Cloudflare</th></tr></thead><tbody>${portalRows}</tbody></table></div>
<p class="s">The portals share no tools: a client adds one to another, and gets each tool once.${s.portals_read ? ` Read from Cloudflare ${since(s.portals_read.checked_at, now)}, hourly.` : " Set CLOUDFLARE_ACCOUNT_ID and a read-only CLOUDFLARE_PORTALS_TOKEN to compare them with what Cloudflare exposes."}</p>`;

  // Groups down, services across, each portal's name once beside its groups: where each group's tools come from.
  const names = s.services.map((v) => v.name).filter((n) => groups.some(({ by }) => by[n]) || rest.some((r) => r.name === n));
  const cellsOf = (cells: (n: string) => number) => `${names.map((n) => `<td class="n">${cells(n) || ""}</td>`).join("")}<td class="n"><strong>${names.reduce((k, n) => k + cells(n), 0)}</strong></td>`;
  const matrix = portals.map((p) => {
    const entries = Object.entries(p.groups);
    return `<tbody class="nest">${entries.map(([group, by], i) => `<tr class="${[i === 0 ? "start" : "", i === entries.length - 1 ? "end" : ""].join(" ").trim()}">${i === 0
      ? `<td rowspan="${entries.length}">${esc(p.name)} <span class="s">${total(`${p.name} portal`)}</span></td>` : ""}<td><a href="#${encodeURIComponent(groupId(p.name, group))}">${esc(group)}</a></td>${cellsOf((n) => by[n]?.length ?? 0)}</tr>`).join("\n")}</tbody>`;
  });
  if (rest.length) matrix.push(`<tbody><tr><td class="s">no portal yet</td><td><a href="#rest">not sorted</a></td>${cellsOf((n) => rest.filter((r) => r.name === n).length)}</tr></tbody>`);
  const listedBy = (n: string) => s.services.find((v) => v.name === n)?.tools?.names.length ?? 0;
  matrix.push(`<tbody><tr><td><strong>all</strong></td><td></td>${names.map((n) => `<td class="n"><strong>${listedBy(n)}</strong></td>`).join("")}<td class="n"><strong>${s.tools_total}</strong></td></tr></tbody>`);

  // A group's tools, each service's name once beside its tools.
  const groupTable = (rows: { name: string; tool: string }[]) => {
    const services = [...new Set(rows.map((r) => r.name))];
    // The Skills column only where tools-used.json has one of the group's tools.
    const skills = rows.some((r) => usageOf(r.name, r.tool));
    return `<div class="wrap"><table class="fixed"><colgroup><col style="width:22%"><col style="width:44%">${skills ? `<col style="width:10%">` : ""}<col></colgroup><thead><tr><th>Service</th><th>Tool</th>${skills ? `<th title="${SKILLS_TITLE}">Skills</th>` : ""}<th></th></tr></thead>${services.map((name) => {
      const tools = rows.filter((r) => r.name === name).map((r) => r.tool);
      const l = listing(name);
      return `<tbody class="nest">${tools.map((tool, i) => {
        const gone = l && !l.includes(tool) ? pill("down", "not listed by its service") : "";
        const cls = [i === 0 ? "start" : "", i === tools.length - 1 ? "end" : ""].join(" ").trim();
        return `<tr${cls ? ` class="${cls}"` : ""}>${i === 0 ? `<td rowspan="${tools.length}">${serviceLink(name)} <span class="s">${tools.length}</span></td>` : ""}<td><code>${esc(tool)}</code>${workaroundMark(owed[name] ?? [], tool, servicePath(name))}</td>${skills ? `<td>${usageCell(usageOf(name, tool))}</td>` : ""}<td>${gone}</td></tr>`;
      }).join("\n")}</tbody>`;
    }).join("\n")}</table></div>`;
  };
  const sections = portals.map((p) => {
    const host = p.hostname ? ` · ${esc(p.hostname)}` : "";
    return `<h2 id="portal-${esc(p.name)}">${esc(p.name)} portal <span class="s">${total(`${p.name} portal`)}${host}</span></h2>
${Object.entries(p.groups).map(([group, by]) => {
      const rows = Object.entries(by).flatMap(([name, tools]) => tools.map((tool) => ({ name, tool })));
      return `<h3 id="${esc(groupId(p.name, group))}">${esc(group)} <span class="s">${rows.length}</span></h3>\n${groupTable(rows)}`;
    }).join("\n")}`;
  });
  if (rest.length) sections.push(`<h2 id="rest">Not sorted <span class="s">in no portal's list yet: decide which portal each belongs in · ${rest.length}</span></h2>\n${groupTable(rest)}`);

  return `${head}<h1>Tools ${state}</h1>
<p class="s">${polled(s.polled_at, now)} From the suite config's <code>portals</code>: which portal each tool belongs in, grouped by what it's for.</p>
${cards}
${portalTable}
<h2>By group</h2>
<div class="wrap"><table><thead><tr><th>Portal</th><th>Group</th>${names.map((n) => `<th class="n">${serviceLink(n)}</th>`).join("")}<th class="n">All</th></tr></thead>${matrix.join("\n")}</table></div>
${sections.join("\n")}
</body></html>`;
}

/** A tool's mark where the skills work around it: a link to the entry on its service's page (`page`, or this page). */
const workaroundMark = (owed: WorkaroundRow[], tool: string, page: string) => owed.filter((w) => w.tools.includes(tool))
  .map((w) => ` <a class="s" href="${esc(page)}#workaround-${esc(w.id)}" title="${esc(`the skills work around it: ${w.problem}`)}">workaround</a>`).join("");

/** A cost, as a pill: in the warning colour for those that can harm the finished piece, plain otherwise. */
const costPill = (c: CostKind) => (c === "silent-miss" || c === "degraded"
  ? `<span class="pill stale" title="${esc(COST_KINDS[c])}"><span class="dot"></span>${esc(c)}</span>`
  : `<span class="pill" title="${esc(COST_KINDS[c])}">${esc(c)}</span>`);

/**
 * A service's page: the workarounds the skills carry for its tools, worst first. Debt it owes, shown, not raised:
 * each costs every run that follows it, and a fix here lets the skills drop it.
 */
function workaroundsSection(owed: WorkaroundRow[]): string {
  const issue = (w: WorkaroundRow) => (w.issue
    ? `${link(w.issue, `issue ${w.issue.split("/").pop()}`)}${w.issue_state ? ` <span class="s">${w.issue_state === "closed" && OTHER_CLOSES.includes(w.issue_state_reason ?? "") ? `closed (${closeWords(w.issue_state_reason!)})` : w.issue_state}</span>` : ""}`
    : `<span class="s">no issue filed</span>`);
  const items = owed.map((w) => `<li id="workaround-${esc(w.id)}"><p><code>${w.tools.map(esc).join("</code>, <code>")}</code>: ${esc(w.problem)}<br>
<span class="s">The skills, instead:</span> ${esc(w.workaround)}<br><span class="s">Wanted:</span> ${esc(w.wanted)}</p>
<p>${w.cost.map(costPill).join(" ")} <span class="s">in ${w.in.length} skill file${w.in.length === 1 ? "" : "s"}</span> · ${issue(w)}</p></li>`);
  return `<h2 id="workarounds">Workarounds <span class="s">${owed.length}, carried by the skills</span></h2>
<p class="s">Where the skills route around these tools. Each one costs every run that follows it, and the finished piece when a run misses it; a fix here lets the skills drop it.</p>
<ul>${items.join("\n")}</ul>`;
}

/** A group's anchor on the tools page: two portals may each have a group of the same name. */
const groupId = (portal: string, group: string) => `${portal}/${group}`;

/** The Skills column's head, and its cell: ✓ for a tool the skills call, "mentioned" for one their text only names. */
const SKILLS_TITLE = "whether the skills call or mention this tool";
const usageCell = (usage: ToolUsage | undefined) =>
  usage === "used" ? `<span title="called by the skills">✓</span>` : usage === "mentioned" ? `<span title="named in the skills' text, not called">mentioned</span>` : "";

/** The skills tab: what each skill does, the services it works through, and whether its tools are still there. */
export function skillsPage(s: Snapshot | undefined, suite: string, options: PageOptions = {}): string {
  const { lan = false, now = Date.now() } = options;
  if (!s) return waiting(suite, "Skills", "skills", lan);
  return `${top(`skills · ${s.suite} suite`, "skills", s, lan)}
${skillsSection(s, "h1", now)}
<p class="s">${polled(s.polled_at, now)}</p>
</body></html>`;
}

/** The subscribers tab: each subscriber to the terminology, how far behind it is, and when it last asked. Undefined
 *  for a suite with no registry. */
export function subscribersPage(s: Snapshot | undefined, suite: string, options: PageOptions = {}): string | undefined {
  const { lan = false, now = Date.now() } = options;
  if (!s) return waiting(suite, "Terminology subscribers", "subscribers", lan);
  if (!s.subscribers) return undefined;
  return `${top(`subscribers · ${s.suite} suite`, "subscribers", s, lan)}
${subscribersTable(s, now, false, "h1")}
<p class="s">${polled(s.polled_at, now)} Each subscriber asks the terminology for changes since the version it last applied; one behind for a while, or blocked on a change it can't apply, is a finding.</p>
</body></html>`;
}

/** The publishing tab: each site's instance, whether it is up, and how much it has published. Undefined for a suite
 *  with no publishing app. */
export function publishingPage(s: Snapshot | undefined, suite: string, options: PageOptions = {}): string | undefined {
  const { lan = false, now = Date.now() } = options;
  if (!s) return waiting(suite, "Publishing", "publishing", lan);
  if (!s.publishing) return undefined;
  return `${top(`publishing · ${s.suite} suite`, "publishing", s, lan)}
${publishingTable(s, now, false, lan, "h1")}
<p class="s">${polled(s.polled_at, now)}</p>
</body></html>`;
}

/** The card's word on the skills repository: only when it has something not served (a newer tag says so in the pill). */
function upstreamCard(s: Snapshot): string {
  const u = s.skills?.upstream;
  const tagged = u?.latest_tag && u.latest_tag.ahead > 0 && u.latest_tag.name !== s.skills?.version.ref;
  return u && !tagged && u.head && u.head.ahead > 0 ? `<span class="s">${upstreamLine(s, false, Date.now())}</span>` : "";
}

/** The overview's cards: one for each of the other tabs, its count and how it stands. */
function tabCards(s: Snapshot): string {
  const card = (href: string, n: number | string, label: string, state: string) =>
    `<a class="card" href="${href}"><strong>${esc(n)}</strong><span class="s">${esc(label)}</span>${state ? `<br>${state}` : ""}</a>`;
  const toolFindings = s.findings.filter((f) => /^(portal-list|portal|tools):|^tool-budget$/.test(f.id)).reduce((n, f) => n + (f.items ?? 1), 0);
  const toolState = toolFindings ? pill("stale", `${toolFindings} out of step`) : s.portals ? pill("up", "every tool sorted") : "";
  const home = s.portals?.find((p) => p.skills);
  return `<div class="cards">
${card("/tools", s.tools_total, home ? `tools · ${sum(home.groups)} in the ${home.name} portal` : "tools", toolState)}
${s.skills ? card("/skills", s.skills.names.length, `skills at ${s.skills.version.ref}`, [skillsState(s), upstreamCard(s)].filter(Boolean).join("<br>")) : card("/skills", 0, "skills in this release", "")}
${s.subscribers ? card("/subscribers", s.subscribers.items.length, "terminology subscribers", subscribersState(s)) : ""}
${s.publishing ? card("/publishing", s.publishing.instances.length, `publishing instance${s.publishing.instances.length === 1 ? "" : "s"}`, publishingState(s.publishing, s.findings)) : ""}
</div>`;
}

export function dashboardPage(s: Snapshot | undefined, suite: string, options: PageOptions & { worklist?: string; byHand?: ByHand } = {}): string {
  const { admin = false, lan = false, now = Date.now() } = options;
  const tab: Tab = admin ? "admin" : "overview";
  if (!s) return `${top(`${suite} ops${admin ? " admin" : ""}`, tab, undefined, lan || admin)}<h1>${esc(suite)} suite</h1><p class="s">The first poll is still running. This page reloads by itself.</p></body></html>`;
  const down = [...s.services, ...(s.publishing?.instances ?? [])].filter((v) => !v.up).length;
  const open = s.findings.length;
  const overall = down ? pill("down", `${down} down`) : open ? attention(open) : pill("up", "all up");
  const budget = s.tool_budget !== undefined ? ` of a budget of ${s.tool_budget}` : "";
  // The overview sends the rest to their tabs; the admin page keeps everything on one page, for whoever is fixing it.
  const rest = admin
    ? `<p class="s">${s.tools_total} tools across the suite${budget}${s.services.some((v) => v.name === `${s.suite}-ops-mcp`) ? "" : `, counting this server's ${s.skills ? "four" : "two"}`}${portalsLine(s)}.</p>
${publishingTable(s, now, admin, lan)}
${subscribersTable(s, now, admin)}
${skillsSection(s, "h2", now)}`
    : tabCards(s);
  return `${top(`${suite} ops${admin ? " admin" : ""}`, tab, s, lan || admin)}
<h1>${esc(s.suite)} suite${admin ? " admin" : ""} ${overall}</h1>
<p class="s">${polled(s.polled_at, now)} Reloads every minute.</p>
${portalsAbout(s, lan || admin)}
${admin ? adminSection(s, options.worklist, options.byHand, now) : ""}
<h2>Services</h2>
${servicesTable(s, now, admin, lan)}
${s.uptime && (lan || admin) ? `<p class="s">Response times and alerts: ${link(s.uptime, "Gatus")}, which checks each service's <code>/health</code> every minute; a service's 24h badge opens its history.</p>` : ""}
${rest}
<p class="s" style="margin-top:32px">${esc(s.suite)}-ops-mcp ${VERSION} reads and reports; it changes nothing${admin ? ` · <a href="/api/status">/api/status</a> · <a href="/health">/health</a>` : ""}</p>
</body></html>`;
}
