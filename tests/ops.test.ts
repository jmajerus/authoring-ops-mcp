import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { gatusKey, parseConfig } from "../src/config.js";
import { ago, dashboardPage, publishingPage, servicePage, skillsPage, subscribersPage, toolsPage } from "../src/dashboard.js";
import { highestTag } from "../src/github.js";
import { VERSION } from "../src/version.js";
import { createServer, instructions, ownDescriptions, statusOf } from "../src/mcp.js";
import { mentionedTools } from "../src/findings.js";
import { gatusConfig } from "../src/uptime.js";
import { Poller, type PollerDeps } from "../src/poller.js";
import { type ReadInstalled, parseInstalled } from "../src/installed.js";
import { readHealth } from "../src/probes.js";
import { applyPortals, planPortals, syncServers } from "../src/portal-apply.js";
import { type CloudflareGet, CloudflareError, matchServers } from "../src/portals.js";
import { publicPort } from "../src/public-port.js";
import { healthStatus, serveHttp, servePublic } from "../src/server.js";
import { copySkillTree, toolSections, toolsUsedError } from "../src/skill-tree.mjs";
import { LiveSkills, SyncError, fetchAndMaterializeTag, gateBasis, gateProblems, loadActiveSkills } from "../src/skills-sync.js";
import { type SkillSet, describedServers, toolUsageMap, loadSkills, readSkillFile, skillSummary } from "../src/skills.js";
import { Store } from "../src/store.js";

const config = parseConfig({
  suite: "test",
  portal: "https://portal.example/mcp",
  tool_budget: 10,
  services: [
    { name: "a-mcp", health: "http://a/health", mcp: "http://a/mcp", repo: "me/a-mcp", public: "https://a.example/" },
    { name: "b-mcp", mcp: "http://b/mcp", third_party: true, upstream: "https://github.com/up/b", fork: { repo: "me/b", branch: "lan" },
      stats: { url: "http://h/api/zotero/stats", owner: "me/h-mcp" } },
  ],
  subscribers: { url: "http://t/api/subscribers", owner: "me/t-mcp" },
  checks: { url: "http://h/api/checks", owner: "me/h-mcp", worklist: "http://h/worklist" },
  guidance: ["Start a lookup at a-mcp."],
});

/** A pill as the pages draw it. */
const pillHtml = (state: string, label: string) => `<span class="pill ${state}"><span class="dot"></span>${label}</span>`;

/** A vendored skills folder: one skill calling a-mcp's `one` and naming `two_more`, with a shared file. */
function skillsDir(toolsUsed: unknown = { used: { "a-mcp": ["one"] } }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-skills-"));
  fs.mkdirSync(path.join(dir, "survey"));
  fs.writeFileSync(path.join(dir, "survey/SKILL.md"), "---\nname: survey\ndescription: Survey a topic. Use when asked what the library has.\n---\n\n# Survey\n\nRead [library.md](library.md). Call `one`, then `two_more` and `check`; report `page_label`.\n");
  fs.writeFileSync(path.join(dir, "survey/library.md"), "# The library\n");
  fs.writeFileSync(path.join(dir, "version.json"), JSON.stringify({ repo: "me/skills", ref: "v1.0.0", commit: "0123456789abcdef" }));
  if (toolsUsed) fs.writeFileSync(path.join(dir, "tools-used.json"), JSON.stringify(toolsUsed));
  return dir;
}


/** A suite in which everything is as it should be; each test breaks one thing. */
function world(skills?: SkillSet, readInstalled?: ReadInstalled, suite = config, cloudflare?: CloudflareGet, more: PollerDeps & { store?: Store } = {}) {
  const w = {
    now: new Date("2026-11-16T12:00:00Z"),
    listed: 0,
    health: { ok: true, version: "1.0.0", deployed: { branch: "main", commit: "abcdef0123456789", at: "2026-11-15T12:00:00Z" } } as unknown,
    /** What /health answers at one address, where it isn't `health`. */
    healthAt: {} as Record<string, unknown>,
    tools: { "http://a/mcp": ["one", "two"], "http://b/mcp": ["three"] } as Record<string, string[] | { names: string[]; version?: string; descriptions?: Record<string, string>; instructions?: string } | Error>,
    subscribers: { version: 7, subscribers: [{ id: "a-mcp", label: "A", schemes: ["s"], pending: 0, pendingBreaking: 0, blocked: null, lastSeen: "2026-11-16T11:59:00Z" }] } as unknown,
    checks: { checks: [{ name: "fine", result: "ok", count: 0, fix: "a-mcp", examples: [] }] } as unknown,
    stats: { libraries: [{
      library: "users/827407", version: 3637, synced_at: "2026-11-16T11:58:00Z", items: 1210, notes: 512, attachments: 268, annotations: 0, trashed: 3,
      by_type: { book: 900, journalArticle: 250, webpage: 40, thesis: 20, "<script>": 1 }, collections: 42, searches: 1,
    }] } as unknown,
    /** GitHub, by API path; an Error is thrown. */
    github: {
      "/repos/up/b": { default_branch: "main" },
      "/repos/up/b/releases/latest": { tag_name: "v2.0.0", published_at: "2026-11-15T00:00:00Z" },
      "/repos/up/b/compare/main...me:b:lan": { ahead_by: 3, behind_by: 300 },
      "/repos/up/b/compare/v2.0.0...me:b:lan": { ahead_by: 3, behind_by: 40 },
    } as Record<string, unknown>,
    githubCalls: 0,
    tick(minutes: number) { w.now = new Date(w.now.getTime() + minutes * 60_000); },
  };
  const { store = new Store(), ...deps } = more;
  const poller = new Poller(suite, store, {
    ...deps, clock: () => w.now, skills, cloudflare, readInstalled: readInstalled ?? (async () => { throw new Error("no fork in this suite reads its commit"); }),
    github: async (p) => {
      w.githubCalls++;
      const body = w.github[p];
      if (body instanceof Error) throw body;
      return body;
    },
    fetchJson: async (url) => {
      const body = url in w.healthAt ? w.healthAt[url] : url.endsWith("/health") ? w.health : url.includes("subscribers") ? w.subscribers : url.includes("/zotero/stats") ? w.stats : w.checks;
      if (body instanceof Error) throw body;
      return body;
    },
    listTools: async (url) => {
      w.listed++;
      const t = w.tools[url];
      if (t instanceof Error) throw t;
      return t;
    },
  });
  return { w, poller };
}
const ids = (s: { findings: { id: string }[] }) => s.findings.map((f) => f.id);
/** No Access team, whatever the shell's ACCESS_TEAM_DOMAIN says (the deploy runs the tests with .env loaded). */
const NO_TEAM = { lanHosts: [] };

describe("config", () => {
  it("rejects a service with nothing to probe, and a duplicate", () => {
    expect(() => parseConfig({ suite: "x", services: [{ name: "a" }] })).toThrow(/nothing to probe/);
    expect(() => parseConfig({ suite: "x", services: [{ name: "a", mcp: "http://a" }, { name: "a", mcp: "http://a" }] })).toThrow(/twice/);
    const forked = (upstream: string, repo = "me/a") => () => parseConfig({ suite: "x", services: [{ name: "a", mcp: "http://a", upstream, fork: { repo, branch: "lan" } }] });
    expect(forked("https://gitlab.com/up/a")).toThrow(/github\.com project/);
    expect(forked("https://github.com/up/a", "me")).toThrow(/owner\/name/);
    expect(forked("https://github.com/up/a")().services[0].fork).toEqual({ repo: "me/a", branch: "lan" });
    expect(() => parseConfig({ suite: "x", services: [{ name: "a", mcp: "ftp://a" }] })).toThrow(/http/);
  });
  it("reads the suite this repository ships", () => {
    const shipped = parseConfig(JSON.parse(fs.readFileSync("suites/authoring.json", "utf8")));
    expect(shipped.services.map((s) => s.name)).toContain("zotero-mcp");
    expect(shipped.subscribers?.lag_minutes).toBe(30);
    // A working session reaches every tool the skills call (the poll checks the vendored copy; this, the one in the repo).
    // mentioned holds tools the skills' text names without calling: no session needs those. Each used one is in some
    // portal's list; which, the suite config says.
    // (A copy vendored before used and mentioned has no list to check; npm run skills refuses such a tag now.)
    const { used } = toolSections(JSON.parse(fs.readFileSync("skills/tools-used.json", "utf8"))) ?? { used: {} };
    for (const [service, tools] of Object.entries(used)) {
      for (const tool of tools) expect(shipped.portals?.some((p) => Object.values(p.groups).some((g) => g[service]?.includes(tool))), `${service} ${tool}`).toBe(true);
    }
    expect(shipped.services.find((s) => s.name === "zotero-mcp")!.fork).toMatchObject({ installed: { ssh: expect.stringMatching(/@/) }, deploy_command: expect.any(String) });
  });
  it("takes where to read a fork's installed commit, and refuses the old deploy block", () => {
    const fork = (f: Record<string, unknown>) => () => parseConfig({ suite: "x", services: [{ name: "a", mcp: "http://a", upstream: "https://github.com/up/a", fork: { repo: "me/a", branch: "lan", ...f } }] });
    const at = (i: Record<string, unknown>) => ({ installed: { ssh: "u@h", host_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE1AT7hx60V", venv: "/opt/a/venv", package: "a-server", ...i } });
    expect(fork({ ...at({}), deploy_command: "node lan/deploy.mjs" })().services[0].fork)
      .toEqual({ repo: "me/a", branch: "lan", installed: { ssh: "u@h", host_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE1AT7hx60V", venv: "/opt/a/venv", package: "a-server" }, deploy_command: "node lan/deploy.mjs" });
    expect(fork(at({ ssh: "h" }))).toThrow(/user@host/);
    expect(fork(at({ venv: "/v; rm -rf /" }))).toThrow(/plain path/);
    expect(fork(at({ host_key: undefined }))).toThrow(/host_key must be a name/);
    expect(fork(at({ host_key: "AAAA; touch /tmp/x" }))).toThrow(/host's public key/);
    expect(fork({ deploy: { ssh: "root@h" } })).toThrow(/no longer deploys forks/);
  });
});

describe("health contract", () => {
  it("keeps what a server sends and guesses nothing else", () => {
    expect(readHealth({ ok: true, version: 345 }, "t")).toEqual({ ok: true, version: "345", checked_at: "t" });
    expect(readHealth({ ok: false }, "t")).toMatchObject({ ok: false, error: "reports ok: false" });
    expect(readHealth("up", "t").ok).toBe(false);
    expect(readHealth({ checks: { ok: 3 }, dependencies: [{ name: "zotero", ok: false }], admin: "javascript:alert(1)" }, "t")).toEqual({ ok: true, dependencies: [{ name: "zotero", ok: false }], checked_at: "t" });
  });
});

describe("polling", () => {
  it("finds nothing in a healthy suite", async () => {
    const { poller } = world();
    const s = await poller.poll();
    expect(s.findings).toEqual([]);
    expect(s.services.map((v) => v.up)).toEqual([true, true]);
    expect(s.tools_total).toBe(5); // with no skills, only status and findings are this server's
  });

  it("reports a service down since it went down, and forgets it once it's back", async () => {
    const { w, poller } = world();
    await poller.poll();
    w.tick(1);
    const good = w.health;
    w.health = new Error("ECONNREFUSED");
    const wentDown = w.now.toISOString();
    await poller.poll();
    w.tick(5);
    const s = await poller.poll();
    expect(s.findings).toMatchObject([{ id: "down:a-mcp", severity: "fail", fix: "me/a-mcp", first_seen: wentDown }]);
    expect(s.services[0]).toMatchObject({ up: false, since: wentDown });
    w.health = good;
    expect((await poller.poll()).findings).toEqual([]);
  });

  it("takes a tool listing as the sign of life for a service with no /health, every poll", async () => {
    const { w, poller } = world();
    await poller.poll();
    expect(w.listed).toBe(2);
    w.tick(1);
    w.tools["http://b/mcp"] = new Error("ECONNREFUSED");
    const s = await poller.poll();
    expect(w.listed).toBe(3); // a-mcp's listing is still fresh
    expect(ids(s)).toEqual(["down:b-mcp"]);
    expect(s.services[1].tools?.names).toEqual(["three"]); // the last good listing is kept
  });

  it("lists a service with /health again at a new deploy, a poll by hand, or six hours on", async () => {
    // b-mcp has no /health, so it's listed every poll: each poll below counts 1 for b, 2 when a is listed too.
    const { w, poller } = world();
    const poll = (relist = false) => poller.poll(relist);
    await poll();
    const base = w.listed;
    w.tick(60); await poll();
    expect(w.listed - base).toBe(1); // an hour on, the same deploy: a isn't listed
    w.listed = base; // so the counts below read from here
    w.tick(1); w.health = { ok: true, version: "1.0.1" }; await poll();
    expect(w.listed - base).toBe(2); // a new version: a, and b as every poll
    w.tick(1); w.health = new Error("ECONNREFUSED"); await poll();
    expect(w.listed - base).toBe(3); // down: a's last listing stands
    w.tick(7 * 60); await poll(true);
    expect(w.listed - base).toBe(4); // however old, and even by hand
    expect(poller.snapshot!.services[0].tools).toMatchObject({ ok: true, names: ["one", "two"] });
    w.tick(1); w.health = { ok: true, version: "1.0.1" }; await poll();
    expect(w.listed - base).toBe(6); // back, after seven hours: a is listed again
    w.tick(1); await poll(true);
    expect(w.listed - base).toBe(8); // by hand
    w.tick(6 * 60); await poll();
    expect(w.listed - base).toBe(10); // six hours on
  });

  it("tells a service that's up but won't list its tools from one that's down", async () => {
    const { w, poller } = world();
    w.tools["http://a/mcp"] = new Error("HTTP 500");
    const s = await poller.poll();
    expect(s.services[0].up).toBe(true);
    expect(ids(s)).toEqual(["mcp:a-mcp"]);
  });

  it("reports a branch or an unclean checkout, from when it was deployed", async () => {
    const { w, poller } = world();
    w.health = { ok: true, deployed: { branch: "feat/x", commit: "abc", at: "2026-11-10T00:00:00Z", dirty: true } };
    const s = await poller.poll();
    expect(ids(s).sort()).toEqual(["branch:a-mcp", "dirty:a-mcp"]);
    expect(s.findings[0].first_seen).toBe("2026-11-10T00:00:00Z");
  });

  it("waits out a subscriber's lag before reporting it, and reports a block at once", async () => {
    const { w, poller } = world();
    const sub = (w.subscribers as { subscribers: Record<string, unknown>[] }).subscribers[0];
    sub.pending = 3;
    expect((await poller.poll()).findings).toEqual([]);
    w.tick(31);
    sub.lastSeen = w.now.toISOString();
    expect(await poller.poll()).toMatchObject({ findings: [{ id: "subscriber-pending:a-mcp", severity: "drift", fix: "me/a-mcp" }] });
    sub.blocked = "term 9 was retired";
    expect(ids(await poller.poll())).toEqual(["subscriber-blocked:a-mcp"]);
  });

  it("reports a subscriber that has gone quiet", async () => {
    const { w, poller } = world();
    w.tick(120);
    expect(ids(await poller.poll())).toEqual(["subscriber-quiet:a-mcp"]);
  });

  it("passes on the cross-service checks with their owner and age, fails first", async () => {
    const { w, poller } = world();
    w.checks = { checks: [
      { name: "waiting", result: "drift", count: 2, fix: "a person", first_seen: "2026-11-01T00:00:00Z", examples: [{ ref: "x", detail: "x is waiting" }] },
      { name: "broken", result: "fail", count: 1, fix: "b-mcp", first_seen: "2026-11-14T00:00:00Z", examples: [] },
      { name: "unknown", result: "skipped", count: 0, fix: "b-mcp", examples: [] },
    ] };
    const s = await poller.poll();
    expect(s.findings).toMatchObject([
      { id: "cross-service:broken", severity: "fail", fix: "b-mcp", first_seen: "2026-11-14T00:00:00Z" },
      { id: "cross-service:waiting", severity: "drift", fix: "a person", summary: "waiting: 2 found.", link: "http://h/worklist" },
    ]);
    expect(JSON.stringify(s.findings)).not.toContain("x is waiting"); // the examples stay on the worklist
  });

  it("splits a check by who each waiting item belongs to, counts items, and links each owner's own worklist", async () => {
    const { w, poller } = world();
    w.checks = { checks: [
      // The fix text names a-mcp first, but the one item waiting is b-mcp's.
      { name: "items-exist", result: "fail", count: 1, fix: "a-mcp for a book, b-mcp for quotes", first_seen: "2026-11-09T00:00:00Z",
        examples: [{ ref: "quote:545", owner: "b-mcp", waiting: true }], owners: { "b-mcp": 1 }, waiting: { "b-mcp": 1 } },
      { name: "missed", result: "drift", count: 3, fix: "a person, on a-mcp's page", owners: { "a-mcp": 3 }, waiting: { "a-mcp": 2, "bad owner": 1, "b-mcp": 0 } },
      // Everything dismissed or within its allowance: nothing for anyone to do.
      { name: "quiet", result: "drift", count: 1, fix: "a-mcp", owners: { "a-mcp": 1 }, waiting: {} },
    ] };
    const s = await poller.poll();
    expect(s.findings.filter((f) => f.id.startsWith("cross-service:"))).toMatchObject([
      { id: "cross-service:items-exist:b-mcp", severity: "fail", fix: "b-mcp", items: 1, summary: "items-exist: 1 waiting for b-mcp.", link: "http://h/worklist?owner=b-mcp" },
      { id: "cross-service:missed:a-mcp", severity: "drift", fix: "a-mcp", items: 2, summary: "missed: 2 waiting for a-mcp.", link: "http://h/worklist?owner=a-mcp" },
    ]);
    expect(ids(s)).not.toContain("cross-service:quiet");

    const lan = dashboardPage(s, "test", { lan: true, now: w.now.getTime() });
    expect(lan).toContain(`<a href="http://h/worklist?owner=a-mcp"><span class="pill stale"><span class="dot"></span>2 need attention</span></a>`);
    expect(lan).toContain(`<a href="http://h/worklist?owner=b-mcp"><span class="pill stale"><span class="dot"></span>1 needs attention</span></a>`);
    expect(dashboardPage(s, "test", { now: w.now.getTime() })).toContain("2 need attention</span>");
  });

  it("lists itself as a service when the config names it, with its own deploy, tools, and findings", async () => {
    const withSelf = parseConfig({ ...JSON.parse(JSON.stringify(config)), self: { repo: "me/ops", admin: "http://ops.local/admin" } });
    const deployed = { branch: "fix", commit: "0123abc", at: "2026-11-16T10:00:00Z", dirty: true };
    const poller = new Poller(withSelf, new Store(), {
      clock: () => new Date("2026-11-16T12:00:00Z"), deployed: () => deployed,
      fetchJson: async (url) => (url.endsWith("/health") ? { ok: true } : url.includes("subscribers") ? { subscribers: [] } : { checks: [] }),
      listTools: async () => ["x"],
    });
    const s = await poller.poll();
    expect(s.services.map((v) => v.name)).toEqual(["a-mcp", "b-mcp", "test-ops-mcp"]);
    expect(s.services[2]).toMatchObject({ name: "test-ops-mcp", up: true, repo: "me/ops", admin: "http://ops.local/admin",
      health: { version: VERSION, deployed }, tools: { names: ["status", "findings"] } });
    expect(s.tools_total).toBe(4); // a-mcp's x, b-mcp's x, and its own two, counted once
    expect(s.findings.filter((f) => f.fix === "me/ops").map((f) => f.id).sort()).toEqual(["branch:test-ops-mcp", "dirty:test-ops-mcp"]);
    const html = dashboardPage(s, "test", { lan: true, now: Date.parse("2026-11-16T12:00:00Z") });
    expect(html).toContain(`<a href="/services/test-ops-mcp">test-ops-mcp</a>`);
    expect(html).toContain(`<a href="http://ops.local/admin"><span class="pill stale"><span class="dot"></span>2 need attention</span></a>`);
    expect(html).not.toContain("counting this server's");
  });

  it("gives a source five minutes before calling it unreadable, and reports a blown tool budget", async () => {
    const { w, poller } = world();
    w.checks = new Error("HTTP 502");
    w.tools["http://b/mcp"] = Array.from({ length: 9 }, (_, i) => `t${i}`);
    expect(ids(await poller.poll())).toEqual(["tool-budget"]);
    w.tick(6);
    expect(ids(await poller.poll()).sort()).toEqual(["source:checks", "tool-budget"]);
  });

  it("keeps since-times across a restart", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ops-")), "state.json");
    const first = new Store(file);
    expect(first.since("a", false, "2026-11-01T00:00:00Z")).toBe("2026-11-01T00:00:00Z");
    first.save();
    expect(new Store(file).since("a", false, "2026-11-02T00:00:00Z")).toBe("2026-11-01T00:00:00Z");
    expect(new Store(file).since("a", true, "2026-11-02T00:00:00Z")).toBe("2026-11-02T00:00:00Z");
  });
});

describe("skills", () => {
  it("loads what a release carries, and nothing when it carries none", () => {
    expect(loadSkills(path.join(os.tmpdir(), "no-such-skills"))).toBeUndefined();
    const set = loadSkills(skillsDir())!;
    expect(set.skills).toEqual([{
      name: "survey", description: "Survey a topic. Use when asked what the library has.", files: ["SKILL.md", "library.md"],
      mentioned: ["check", "one", "page_label", "two_more"], own: ["check", "one", "page_label", "two_more"],
    }]);
    expect(set.mentioned).toEqual(["check", "one", "page_label", "two_more"]);
    expect(readSkillFile(set, "survey", "library.md")).toBe("# The library\n");
    expect(() => readSkillFile(set, "survey", "../version.json")).toThrow(/no file/);
    expect(() => readSkillFile(set, "nope")).toThrow(/The skills are: survey/);
  });

  it("says what each skill does and which services it works through", async () => {
    expect(skillSummary("Trace one idea through the owner's library and hand back a dossier, through the Authoring Portal MCP servers (quote, corpus). Starts from it."))
      .toBe("Trace one idea through the owner's library and hand back a dossier.");
    expect(skillSummary("Write an article that quotes books through the Corpus and Quote MCP tools, for any writer. Use when.")).toBe("Write an article that quotes books, for any writer.");
    expect(describedServers("Find gaps, through the Authoring Portal MCP servers (a, b-mcp, nowhere). Reports.")).toEqual(["a", "b-mcp", "nowhere"]);

    // a-mcp lists one and two, not check, which survey calls.
    const dir = skillsDir({ used: { "a-mcp": ["one", "check"], "b-mcp": ["three"] } });
    fs.mkdirSync(path.join(dir, "named"));
    fs.writeFileSync(path.join(dir, "named/SKILL.md"), "---\nname: named\ndescription: Name things, through the Authoring Portal MCP servers (b, nowhere). Use when.\n---\n\nCall `one`.\n");
    // The reference every skill carries names b-mcp's tool; it doesn't make survey a b-mcp skill.
    fs.writeFileSync(path.join(dir, "survey/library.md"), "Others: `three`.\n");
    const { poller } = world(loadSkills(dir));
    const s = await poller.poll();
    expect(s.skills!.list).toEqual([
      { name: "named", summary: "Name things.", services: ["b-mcp"], missing: [] },
      { name: "survey", summary: "Survey a topic.", services: ["a-mcp"], missing: ["a-mcp check"] },
    ]);
    const html = skillsPage(s, "test", { now: Date.parse("2026-11-16T12:00:00Z") });
    expect(html).toContain(`<a href="/skills" aria-current="page">Skills</a>`);
    expect(dashboardPage(s, "test", { now: Date.parse("2026-11-16T12:00:00Z") })).toContain(`<a class="card" href="/skills"><strong>2</strong><span class="s">skills at v1.0.0</span><br><span class="pill down"><span class="dot"></span>a tool is gone</span></a>`);
    for (const shown of ["2 skills, calling 3 tools across 2 services", `<a href="https://github.com/me/skills/tree/0123456789abcdef/survey">survey</a>`,
      `<td class="w"><a href="https://a.example/">a</a></td>`, `<td class="w"><a href="/services/b-mcp">b</a></td>`, "1 gone", "a tool is gone"]) expect(html).toContain(shown);
  });

  it("finds nothing while the services list what the skills call", async () => {
    const { poller } = world(loadSkills(skillsDir()));
    const s = await poller.poll();
    expect(s.findings).toEqual([]);
    expect(s.skills).toMatchObject({ version: { ref: "v1.0.0" }, names: ["survey"], tools_checked: 1 });
    expect(s.tools_total).toBe(7);
  });

  it("reports a tool the skills call that a service dropped, but not from a listing that failed", async () => {
    const { w, poller } = world(loadSkills(skillsDir()));
    w.tools["http://a/mcp"] = ["two"];
    expect((await poller.poll()).findings).toMatchObject([{ id: "skills:missing:a-mcp:one", severity: "fail", fix: "me/a-mcp; or me/skills, if the rename was meant" }]);
    w.tick(1);
    w.tools["http://a/mcp"] = new Error("HTTP 500");
    expect(ids(await poller.poll(true))).toEqual(["mcp:a-mcp"]);
  });

  it("reports a tool a skill names that the list doesn't watch, a service the suite lacks, and a missing list", async () => {
    const a = world(loadSkills(skillsDir({ used: { "a-mcp": ["one"], "z-mcp": ["gone"] } })));
    a.w.tools["http://b/mcp"] = ["check", "three", "two_more"];
    expect(ids(await a.poller.poll()).sort()).toEqual(["skills:service:z-mcp", "skills:unwatched:b-mcp:check", "skills:unwatched:b-mcp:two_more"]);
    const b = world(loadSkills(skillsDir(null)));
    expect(ids(await b.poller.poll())).toEqual(["skills:no-tool-list"]);
  });

  it("shows the skills in skill-groups.json's groups and order, and reports a skill in none or a group naming one that isn't there", async () => {
    const dir = skillsDir();
    for (const name of ["draft", "polish"]) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, `${name}/SKILL.md`), `---\nname: ${name}\ndescription: ${name[0].toUpperCase()}${name.slice(1)} a piece. Use when.\n---\n\nCall \`one\`.\n`);
    }
    // polish is in no group, and Curation names a skill this release lacks; Empty has none here and isn't shown.
    fs.writeFileSync(path.join(dir, "skill-groups.json"), JSON.stringify({ groups: [
      { name: "Writing", about: "Drafts a whole piece.", skills: ["draft"] },
      { name: "Research aids", skills: ["survey"] },
      { name: "Curation", skills: ["later"] },
      { name: 7, skills: ["draft"] },
    ] }));
    const skills = loadSkills(dir)!;
    expect(skills.groups).toEqual([
      { name: "Writing", about: "Drafts a whole piece.", skills: ["draft"] }, { name: "Research aids", skills: ["survey"] }, { name: "Curation", skills: ["later"] },
    ]);
    const { poller } = world(skills);
    const s = await poller.poll();
    expect(s.skills!.list.map((k) => [k.name, k.group])).toEqual([["draft", "Writing"], ["survey", "Research aids"], ["polish", undefined]]);
    expect(s.findings.map((f) => [f.id, f.summary])).toEqual([
      ["skills:ungrouped:polish", "The skill polish is in no group of skill-groups.json, so it's listed apart from the others."],
      ["skills:group-unknown:later", "skill-groups.json puts later in Curation, but the skills at v1.0.0 have no later."],
    ]);
    const html = skillsPage(s, "test");
    expect(html).toContain("3 skills in 2 groups");
    expect(html).toContain(`<h2 id="writing">Writing <span class="s">1</span></h2>\n<p class="s">Drafts a whole piece.</p>`);
    expect(html).toContain(`<h2 id="research-aids">Research aids <span class="s">1</span></h2>`);
    expect(html).toContain(`<h2>In no group <span class="s">1</span></h2>`);
    expect(html).not.toContain("Curation");
    expect(html.indexOf("draft")).toBeLessThan(html.indexOf("survey"));
    expect(html).toContain("groups out of step");

    // list_skills: in the same order, each with its group, and the groups this release has skills in.
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([createServer(poller).connect(a), client.connect(b)]);
    const listed = JSON.parse((await client.callTool({ name: "list_skills", arguments: {} }) as { content: { text: string }[] }).content[0].text);
    expect(listed.groups).toEqual([{ name: "Writing", about: "Drafts a whole piece." }, { name: "Research aids" }]);
    expect(listed.skills.map((k: { name: string; group?: string }) => [k.name, k.group])).toEqual([["draft", "Writing"], ["survey", "Research aids"], ["polish", undefined]]);
    await client.close();
  });

  it("picks the highest vX.Y.Z tag, by number, past pre-releases and other names", () => {
    const tag = (name: string, sha = name) => ({ name, commit: { sha } });
    expect(highestTag([tag("v0.9.0"), tag("v0.10.0"), tag("v0.4.2"), tag("v1.0.0-rc.1"), tag("latest"), { name: "v9.9.9" }])).toEqual({ name: "v0.10.0", commit: "v0.10.0" });
    expect(highestTag([])).toBeUndefined();
    expect(highestTag({ message: "Not Found" })).toBeUndefined();
  });

  it("checks the skills repository hourly: newer commits on main are shown, a newer tag is a finding", async () => {
    const served = "0123456789abcdef";
    const { w, poller } = world(loadSkills(skillsDir()));
    const tags = (...t: [string, string][]) => t.map(([name, sha]) => ({ name, commit: { sha } }));
    Object.assign(w.github, {
      "/repos/me/skills": { default_branch: "main" },
      "/repos/me/skills/tags?per_page=100": tags(["v1.0.0", served], ["v0.9.0", "aaa"]),
      [`/repos/me/skills/compare/${served}...main`]: { ahead_by: 0, behind_by: 0 },
    });
    const now = Date.parse("2026-11-16T12:00:00Z");
    // Moving the clock an hour makes the subscriber quiet: only the skills' findings count here.
    const skillFindings = (snap: typeof s) => snap.findings.filter((f) => f.id.startsWith("skills:"));

    // Served commit is main's and the latest tag's: up to date, no finding, and no compare for the tag.
    let s: Awaited<ReturnType<typeof poller.poll>> = await poller.poll();
    expect(s.skills!.upstream).toEqual({ ok: true, checked_at: "2026-11-16T12:00:00.000Z", head: { branch: "main", ahead: 0, behind: 0 }, latest_tag: { name: "v1.0.0", commit: served, ahead: 0, behind: 0 } });
    expect(skillFindings(s)).toEqual([]);
    expect(skillsPage(s, "test", { now })).toContain(`<p class="upstream">Up to date with main</p>`);
    expect(statusOf(s).skills).toMatchObject({ ref: "v1.0.0", upstream: { ok: true, latest_tag: "v1.0.0", tag_ahead: 0, branch: "main", branch_ahead: 0 } });

    // Two commits on main, no newer tag: shown with a link, not a finding; asked again only after an hour.
    w.github[`/repos/me/skills/compare/${served}...main`] = { ahead_by: 2, behind_by: 0 };
    const calls = w.githubCalls;
    w.tick(30);
    expect((await poller.poll()).skills!.upstream!.head!.ahead).toBe(0);
    expect(w.githubCalls).toBe(calls);
    w.tick(31);
    s = await poller.poll();
    expect(skillFindings(s)).toEqual([]);
    expect(skillsPage(s, "test", { now })).toContain(`<a href="https://github.com/me/skills/compare/${served}...main">2 commits on main not yet served</a>`);
    expect(dashboardPage(s, "test", { now })).toContain(`<span class="s">2 commits on main not yet served</span>`);
    expect(dashboardPage(s, "test", { now })).toContain("every tool they call is listed");

    // GitHub down: the last numbers stand, marked, and nothing is raised for it.
    w.github["/repos/me/skills"] = new Error("GitHub: HTTP 403");
    s = await poller.poll(true);
    expect(s.skills!.upstream).toMatchObject({ ok: false, error: "GitHub: HTTP 403", head: { ahead: 2 } });
    expect(skillFindings(s)).toEqual([]);
    expect(skillsPage(s, "test", { now })).toContain("2 commits on main not yet served</a> <span class=\"s\">(GitHub didn't answer");

    // A newer tag, three commits on: drift, with a link to what it adds, and the pill says so.
    w.github["/repos/me/skills"] = { default_branch: "main" };
    w.github["/repos/me/skills/tags?per_page=100"] = tags(["v1.0.0", served], ["v1.1.0", "fedcba9876543210"]);
    w.github[`/repos/me/skills/compare/${served}...v1.1.0`] = { ahead_by: 3, behind_by: 0 };
    w.github[`/repos/me/skills/compare/${served}...main`] = { ahead_by: 4, behind_by: 0 };
    s = await poller.poll(true);
    expect(skillFindings(s)).toMatchObject([{
      id: "skills:newer-tag", severity: "drift", fix: "test-ops-mcp (bump skills.ref to v1.1.0 and deploy)",
      summary: "The skills repository has v1.1.0 (3 commits ahead of v1.0.0); bump skills.ref and deploy to serve it.",
    }]);
    const page = skillsPage(s, "test", { now });
    expect(page).toContain(`<a href="https://github.com/me/skills/compare/${served}...v1.1.0">Newer tag v1.1.0 (3 commits ahead of v1.0.0)</a>`);
    expect(page).toContain(pillHtml("stale", "v1.1.0 available"));
    // The card's pill says it; the card adds no line of its own.
    expect(dashboardPage(s, "test", { now })).not.toContain("not yet served");
  });

  it("watches tools the skills' text names without calling (mentioned) for renames, without counting them as called", async () => {
    const skills = loadSkills(skillsDir({ used: { "a-mcp": ["one"] }, mentioned: { "b-mcp": ["check", "two_more"] } }))!;
    expect(skills.toolsUsed).toEqual({ "a-mcp": ["one"] });
    expect(skills.toolsMentioned).toEqual({ "b-mcp": ["check", "two_more"] });
    const { w, poller } = world(skills);
    w.tools["http://b/mcp"] = ["check", "three", "two_more"];
    expect((await poller.poll()).findings).toEqual([]);
    // Renamed: the text is out of date, which is drift, not a broken call.
    w.tick(1);
    w.tools["http://b/mcp"] = ["check", "three"];
    expect((await poller.poll(true)).findings).toMatchObject([{
      id: "skills:mentioned-missing:b-mcp:two_more", severity: "drift", fix: "me/skills",
      summary: "The skills name b-mcp's two_more without calling it, and b-mcp no longer lists it: their text is out of date.",
    }]);
  });

  it("sorts every tool into one portal, and reports a tool in none, one gone, and one the skills can't reach", async () => {
    const withPortals = (portals: unknown) => parseConfig({ ...JSON.parse(JSON.stringify(config)), portals });
    const one = (groups: unknown, extra: Record<string, unknown> = {}) => ({ authoring: { skills: true, groups, ...extra } });
    expect(() => withPortals(one({ core: { "z-mcp": ["one"] } }))).toThrow(/isn't a service/);
    expect(() => withPortals(one({ core: { "a-mcp": [] } }))).toThrow(/at least one/);
    expect(() => withPortals(one({ core: { "a-mcp": ["one"] } }, { hostname: "https://x.example/mcp" }))).toThrow(/a hostname/);
    expect(() => withPortals({ ...one({ core: { "a-mcp": ["one"] } }), admin: { groups: { ops: { "a-mcp": ["one"] } } } })).toThrow(/a-mcp's one is listed twice \(authoring.core and admin.ops\): the portals share no tools/);
    expect(() => withPortals({ admin: { groups: { ops: { "a-mcp": ["one"] } } } })).toThrow(/Exactly one portal/);
    expect(() => parseConfig({ ...JSON.parse(JSON.stringify(config)), session_tools: {} })).toThrow(/now portals/);

    // a-mcp lists one and two, b-mcp three; this server (no self row, skills carried) serves status, findings, list_skills and get_skill.
    const portals = {
      authoring: { hostname: "authoring.example.com", skills: true, groups: { core: { "a-mcp": ["one"], "test-ops-mcp": ["status", "list_skills", "get_skill"] } } },
      admin: { groups: { ops: { "a-mcp": ["two"], "test-ops-mcp": ["findings"] }, library: { "b-mcp": ["three"] } } },
    };
    const sorted = world(loadSkills(skillsDir()), undefined, withPortals(portals));
    const s = await sorted.poller.poll();
    expect(s.findings).toEqual([]);
    expect(statusOf(s)).toMatchObject({ portals: [{ name: "authoring", hostname: "authoring.example.com", tools: 4, groups: { core: 4 } }, { name: "admin", tools: 3, groups: { ops: 2, library: 1 } }] });
    expect(dashboardPage(s, "test", { admin: true, now: Date.parse("2026-11-16T12:00:00Z") })).toContain(`; 4 in the authoring portal and 3 in the admin portal, <a href="/tools">by group</a>`);
    expect(dashboardPage(s, "test", { now: Date.parse("2026-11-16T12:00:00Z") })).toContain(`<a class="card" href="/tools"><strong>7</strong><span class="s">tools · 4 in the authoring portal</span><br><span class="pill up"><span class="dot"></span>every tool sorted</span></a>`);
    const page = toolsPage(s, "test", sorted.poller.config.portals, { "a-mcp": { one: "used" } }, { now: Date.parse("2026-11-16T12:00:00Z") });
    for (const shown of ["every tool sorted", `<strong>4</strong><span class="s">in the authoring portal</span>`, `<strong>3</strong><span class="s">in the admin portal</span>`,
      `<a href="#authoring%2Fcore">core</a>`, `<h2 id="portal-admin">admin portal <span class="s">3</span></h2>`, `<h3 id="admin/ops">ops <span class="s">2</span></h3>`,
      // Each portal's name once beside its groups, and each service's once beside its tools.
      `<td rowspan="2">admin <span class="s">3</span></td>`,
      `<td rowspan="1"><a href="https://a.example/">a</a> <span class="s">1</span></td><td><code>one</code></td><td><span title="called by the skills">✓</span></td><td></td>`,
      // No Skills column where the skills call none of the group's tools.
      `<a href="/services/b-mcp">b</a> <span class="s">1</span></td><td><code>three</code></td><td></td></tr>`,
      `<a href="https://authoring.example.com/">authoring.example.com</a>`, "not read: no Cloudflare token", "not created yet"]) expect(page).toContain(shown);
    expect(page).not.toContain("Not sorted");
    // A suite with no subscriber registry has no such tab, and no page behind it.
    const noRegistry = { ...s, subscribers: undefined };
    expect(subscribersPage(noRegistry, "test")).toBeUndefined();
    expect(dashboardPage(noRegistry, "test")).not.toContain(`href="/subscribers"`);

    // b-mcp adds four and drops three; a failed listing says nothing.
    sorted.w.tools["http://b/mcp"] = ["four"];
    const changed = await sorted.poller.poll(true);
    const after = toolsPage(changed, "test", sorted.poller.config.portals, {}, { now: Date.parse("2026-11-16T12:00:00Z") });
    for (const shown of ["1 not listed by their service", "not listed by its service", `<h2 id="rest">Not sorted`, `<code>four</code>`]) expect(after).toContain(shown);
    expect(changed.findings.map((f) => [f.id, f.fix]).sort()).toEqual([
      ["portal-list:gone:admin:b-mcp:three", "test-ops-mcp (portals.admin)"],
      ["tools:unsorted:b-mcp:four", "test-ops-mcp (portals)"],
    ]);
    sorted.w.tools["http://b/mcp"] = new Error("HTTP 500");
    expect(ids(await sorted.poller.poll(true))).toEqual(["down:b-mcp"]);

    // The skills call a-mcp's one: in the admin portal is as good as in theirs; in no portal, no session reaches it.
    const elsewhere = world(loadSkills(skillsDir()), undefined, withPortals({
      authoring: { skills: true, groups: { core: { "test-ops-mcp": ["status", "list_skills", "get_skill", "findings"] } } },
      admin: { groups: { ops: { "a-mcp": ["one", "two"], "b-mcp": ["three"] } } },
    }));
    expect((await elsewhere.poller.poll()).findings).toEqual([]);
    const astray = world(loadSkills(skillsDir()), undefined, withPortals({
      authoring: { skills: true, groups: { core: { "test-ops-mcp": ["status", "list_skills", "get_skill", "findings"] } } },
      admin: { groups: { ops: { "a-mcp": ["two"], "b-mcp": ["three"] } } },
    }));
    expect((await astray.poller.poll()).findings.map((f) => [f.id, f.fix]).sort()).toEqual([
      ["portal-list:skill:a-mcp:one", "test-ops-mcp (portals); or me/skills, if the skills shouldn't need it"],
      ["tools:unsorted:a-mcp:one", "test-ops-mcp (portals)"],
    ]);
  });

  it("reads each portal from Cloudflare and reports what it exposes against its list", async () => {
    const portals = {
      authoring: { hostname: "authoring.example.com", skills: true, groups: { core: { "a-mcp": ["one"], "test-ops-mcp": ["status", "findings"] } } },
      admin: { hostname: "admin.example.com", groups: { ops: { "a-mcp": ["two"], "b-mcp": ["three"] } } },
    };
    const suite = parseConfig({ ...JSON.parse(JSON.stringify(config)), self: { portal_server: "suite" }, portals });
    // Cloudflare: a-mcp is "a", b-mcp is found by hostname, this server is "suite"; "c" is no service of the suite.
    const api: Record<string, unknown> = {
      "/access/ai-controls/mcp/servers": [
        { id: "a", tools: [{ name: "one" }, { name: "two" }] }, { id: "zot", hostname: "b.example" }, { id: "suite" }, { id: "c" },
      ],
      "/access/ai-controls/mcp/portals": [{ id: "p1", hostname: "authoring.example.com" }],
      // The authoring portal: all of a's tools on (two too many), suite allowlisted to status alone, and c.
      "/access/ai-controls/mcp/portals/p1": { servers: [
        { server_id: "a", default_disabled: false, updated_tools: [] },
        { server_id: "suite", default_disabled: true, updated_tools: [{ name: "status", enabled: true }] },
        { server_id: "c" },
      ] },
    };
    let calls = 0;
    const get: CloudflareGet = async (path) => { calls++; const body = api[path]; if (body instanceof Error) throw body; return body; };
    const fixed = parseConfig({ ...JSON.parse(JSON.stringify(config)), services: [config.services[0], { ...config.services[1], public: "https://b.example/" }].map((x) => JSON.parse(JSON.stringify(x))), self: { portal_server: "suite" }, portals });
    expect([...matchServers(api["/access/ai-controls/mcp/servers"] as Record<string, unknown>[], [...fixed.services, { name: "test-ops-mcp", portal_server: "suite" }])])
      .toEqual([["a", "a-mcp"], ["zot", "b-mcp"], ["suite", "test-ops-mcp"]]);

    const { w, poller } = world(undefined, undefined, fixed, get);
    const s = await poller.poll();
    expect(s.findings.map((f) => [f.id, f.summary]).sort()).toEqual([
      ["portal:extra:authoring:a-mcp", "The authoring portal exposes 1 of a-mcp's tools its list leaves out: two."],
      ["portal:lacking:authoring:test-ops-mcp", "The authoring portal leaves out 1 of test-ops-mcp's tools its list has: findings."],
      ["portal:missing:admin", "No Cloudflare portal has the hostname admin.example.com."],
      ["portal:unmatched:authoring:c", "The authoring portal links a server, c, that matches no service in the suite."],
    ]);
    expect(s.findings.find((f) => f.id === "portal:extra:authoring:a-mcp")).toMatchObject({ fix: "the authoring portal's tool toggles", items: 1 });
    expect(s.portals!.map((p) => [p.name, p.found])).toEqual([["authoring", true], ["admin", false]]);
    const page = toolsPage(s, "test", poller.config.portals, {}, { now: w.now.getTime() });
    for (const shown of ["3 out of step", "not found", "The authoring portal exposes 1 of a-mcp&#39;s tools its list leaves out: two."]) expect(page).toContain(shown);

    // Hourly, or now on a poll by hand. Cloudflare's copy of a's tools going stale is news only after a sync would have caught it.
    const before = calls;
    w.tick(30);
    await poller.poll();
    expect(calls).toBe(before);
    w.tools["http://a/mcp"] = ["one", "two", "new"];
    await poller.poll(true);
    expect(calls).toBeGreaterThan(before);
    expect(ids(poller.snapshot!)).not.toContain("portal:stale:a-mcp");
    w.tick(151);
    expect((await poller.poll(true)).findings.find((f) => f.id === "portal:stale:a-mcp")).toMatchObject({ summary: "Cloudflare's copy of a-mcp's tools is out of date: it lacks new.", fix: "Cloudflare: Sync capabilities on a-mcp" });

    // Cloudflare not answering is a finding after half an hour, with what it said kept for the LAN.
    api["/access/ai-controls/mcp/servers"] = new Error("Cloudflare: HTTP 403, Authentication error");
    await poller.poll(true);
    w.tick(31);
    expect((await poller.poll(true)).findings.find((f) => f.id === "source:portals")).toMatchObject({ detail: "Cloudflare: HTTP 403, Authentication error", fix: "CLOUDFLARE_PORTALS_TOKEN (read-only)" });
  });

  it("reports text in the skills' portal that sends an agent to a tool only another portal has", async () => {
    expect(mentionedTools("Call get_work, then `status`; a status line and pin_page_labels(x).")).toEqual(["get_work", "pin_page_labels", "status"]);
    const portals = {
      authoring: { skills: true, groups: { core: { "a-mcp": ["one_tool"], "b-mcp": ["three"], "test-ops-mcp": ["status", "list_skills", "get_skill"] } } },
      ext: { groups: { more: { "a-mcp": ["two_tool"], "b-mcp": ["fix_it"], "test-ops-mcp": ["findings"] } } },
    };
    const suite = parseConfig({ ...JSON.parse(JSON.stringify(config)), self: {}, portals });
    const { w, poller } = world(loadSkills(skillsDir({ used: { "a-mcp": ["one_tool"] } })), undefined, suite);
    w.tools["http://a/mcp"] = {
      names: ["one_tool", "two_tool"],
      // two_tool is named three times: plainly twice (instructions and one_tool), and once with where it is.
      instructions: "Search with one_tool. Then two_tool fixes it.\nOr two_tool, in another portal.",
      descriptions: { one_tool: "Finds things; two_tool changes them. See also fix_it.", two_tool: "Changes one_tool's finds." },
    };
    w.tools["http://b/mcp"] = { names: ["fix_it", "three"], descriptions: { three: "Uses one_tool, which a-mcp has, and fix_it (in the ext portal)." } };
    const s = await poller.poll();
    expect(s.findings.map((f) => [f.id, f.summary, f.items])).toEqual([[
      "portal-text:a-mcp",
      "a-mcp's text in the authoring portal, which every client has, names 2 tools only ext has, in its instructions: two_tool; one_tool: two_tool, fix_it. Say where they are (\"in another portal\"), or reword.",
      2,
    ]]);
    expect(s.findings[0].fix).toBe("a-mcp; or test-ops-mcp (portals), to move the tool");

    // This server says where findings is, and status gives each open finding in a line.
    expect(ownDescriptions(suite, true).status).toContain("who owns the fix; findings (in the ext portal) gives the detail.");
    expect(instructions(poller)).toContain("findings (in the ext portal) gives each one's detail");
    expect(statusOf(s).findings).toEqual({ fail: 0, drift: 1, open: [{ severity: "drift", summary: s.findings[0].summary, fix: s.findings[0].fix }] });
    // Its own text passes its own check: the self row carries it.
    expect(s.services.find((v) => v.name === "test-ops-mcp")!.tools!.instructions).toContain("in the ext portal");
  });

  it("plans each portal as an allowlist of its list, and applies the one that only adds first", async () => {
    const portals = {
      authoring: { hostname: "authoring.example.com", skills: true, groups: { core: { "a-mcp": ["one"], "test-ops-mcp": ["status", "findings"] } } },
      ext: { hostname: "ext.example.com", groups: { more: { "a-mcp": ["two"], "b-mcp": ["three", "four"] } } },
    };
    const suite = parseConfig({ ...JSON.parse(JSON.stringify(config)), self: { portal_server: "suite" }, portals });
    const services = [...suite.services, { name: "test-ops-mcp", portal_server: "suite" }];
    const api: Record<string, unknown> = {
      "/access/ai-controls/mcp/servers": [
        { id: "a", tools: [{ name: "one" }, { name: "two" }], prompts: [{ name: "p" }] },
        { id: "b", tools: [{ name: "three" }] }, { id: "suite", tools: [{ name: "status" }, { name: "findings" }] }, { id: "c" },
      ],
      "/access/ai-controls/mcp/portals": [{ id: "p1", hostname: "authoring.example.com" }, { id: "p2", hostname: "ext.example.com" }],
      // authoring: all of a on (two too many, one aliased), b linked though its list is in ext, suite allowlisted to status, and c.
      "/access/ai-controls/mcp/portals/p1": { id: "p1", name: "Authoring", hostname: "authoring.example.com", description: null, code_mode: "opt_in", allow_code_mode: true, created_at: "x", servers: [
        { server_id: "a", on_behalf: true, default_disabled: false, updated_tools: [{ name: "one", enabled: true, alias: "uno", server_enabled: true }], status: "ready" },
        { server_id: "b", default_disabled: false },
        { server_id: "suite", default_disabled: true, updated_tools: [{ name: "status", enabled: true }] },
        { server_id: "c", default_disabled: false, updated_tools: [{ name: "x", enabled: false }] },
      ] },
      "/access/ai-controls/mcp/portals/p2": { id: "p2", name: "Ext", hostname: "ext.example.com", servers: [] },
    };
    const get: CloudflareGet = async (path) => api[path];
    const plans = await planPortals(suite.portals!, services, get);

    expect(plans.map((p) => [p.name, p.changed, p.no_server])).toEqual([["authoring", true, []], ["ext", true, []]]);
    expect(plans[0].changes).toEqual([
      { service: "a-mcp", server_id: "a", show: [], hide: ["two"], unsynced: [] },
      { service: "b-mcp", server_id: "b", link: "remove", show: [], hide: ["three"], unsynced: [] },
      { service: "test-ops-mcp", server_id: "suite", show: ["findings"], hide: [], unsynced: [] },
    ]);
    expect(plans[0].body).toEqual({ name: "Authoring", hostname: "authoring.example.com", code_mode: "opt_in", servers: [
      // Its alias, on_behalf and prompts kept; every tool named, so one added later stays hidden.
      { server_id: "a", on_behalf: true, default_disabled: true, updated_tools: [{ name: "one", enabled: true, alias: "uno" }, { name: "two", enabled: false }], updated_prompts: [{ name: "p", enabled: true }] },
      { server_id: "suite", on_behalf: false, default_disabled: true, updated_tools: [{ name: "status", enabled: true }, { name: "findings", enabled: true }], updated_prompts: [] },
      // No part of the suite: left as it was.
      { server_id: "c", default_disabled: false, updated_tools: [{ name: "x", enabled: false }] },
    ] });
    // Newly linked: its prompts hidden, and a tool Cloudflare hasn't synced yet named, to show once it has.
    expect(plans[1].changes).toEqual([
      { service: "a-mcp", server_id: "a", link: "add", show: ["two"], hide: [], unsynced: [] },
      { service: "b-mcp", server_id: "b", link: "add", show: ["three", "four"], hide: [], unsynced: ["four"] },
    ]);
    expect((plans[1].body!.servers as { updated_prompts: unknown }[])[0].updated_prompts).toEqual([{ name: "p", enabled: false }]);

    const puts: string[] = [];
    await applyPortals(plans, async (path, body) => { puts.push(path); api[path] = body; });
    expect(puts).toEqual(["/access/ai-controls/mcp/portals/p2", "/access/ai-controls/mcp/portals/p1"]);
    // Applied, the plan is empty.
    expect((await planPortals(suite.portals!, services, get)).map((p) => [p.changed, p.changes.length])).toEqual([[false, 0], [false, 1]]);
  });

  it("syncs the servers the portal lists name, saying what each gained or lost, and goes on past one that fails", async () => {
    const portals = { authoring: { hostname: "authoring.example.com", skills: true, groups: { core: { "a-mcp": ["one"], "b-mcp": ["three"] } } } };
    const suite = parseConfig({ ...JSON.parse(JSON.stringify(config)), portals });
    let servers: Record<string, unknown>[] = [
      { id: "a", tools: [{ name: "one" }, { name: "old" }] }, { id: "b", tools: [{ name: "three" }] }, { id: "c", tools: [] },
    ];
    const get: CloudflareGet = async () => servers;
    const posted: string[] = [];
    const results = await syncServers(suite.portals!, suite.services, get, async (path) => {
      posted.push(path);
      if (path.includes("/b/")) throw new Error("Cloudflare: HTTP 502");
      // a's answer carries no tools: read again.
      servers = servers.map((s) => (s.id === "a" ? { ...s, tools: [{ name: "one" }, { name: "new" }] } : s));
      return { id: "a", status: "ready" };
    });
    // c is no part of the suite: Cloudflare's own sync is left to it. b, failing with no answer, is tried twice.
    expect(posted).toEqual(["/access/ai-controls/mcp/servers/a/sync", "/access/ai-controls/mcp/servers/b/sync", "/access/ai-controls/mcp/servers/b/sync"]);
    expect(results).toEqual([
      { service: "a-mcp", server_id: "a", ok: true, added: ["new"], removed: ["old"] },
      { service: "b-mcp", server_id: "b", ok: false, added: [], removed: [], error: "Cloudflare: HTTP 502" },
    ]);
    // As Cloudflare fails a sync: HTTP 200, success false, and the server as it stands with why. Retryable, so
    // tried twice; a 401 says to reauthenticate.
    const only = suite.services.filter((s) => s.name === "a-mcp");
    let tries = 0;
    const [stale] = await syncServers(suite.portals!, only, get, async () => {
      tries++;
      throw new CloudflareError("Cloudflare: HTTP 200, Preemptively needs reauth, upstream 401", {
        status: "stale", tools: [{ name: "one" }, { name: "new" }], error_details: { status_code: 401, retryable: true, is_upstream: true, cause: "Preemptively needs reauth" },
      });
    });
    expect(tries).toBe(2);
    expect(stale).toEqual({
      service: "a-mcp", server_id: "a", ok: false, added: [], removed: [],
      error: "Cloudflare: HTTP 200, Preemptively needs reauth, upstream 401 (status stale): reauthenticate the server in Cloudflare (MCP servers, the three dots)",
    });
    // One that fails once and then syncs is no failure; a status other than ready is.
    tries = 0;
    const [second] = await syncServers(suite.portals!, only, get, async () => {
      if (tries++ === 0) throw new CloudflareError("Cloudflare: HTTP 200", { status: "stale", error_details: { retryable: true } });
      return { status: "ready", tools: [{ name: "one" }, { name: "new" }] };
    });
    expect(second.ok).toBe(true);
    const [waiting] = await syncServers(suite.portals!, only, get, async () => ({ status: "waiting", tools: [{ name: "one" }] }));
    expect(waiting).toEqual({ service: "a-mcp", server_id: "a", ok: false, added: [], removed: ["new"], error: "status waiting" });
  });

  it("writes Gatus's checks from the suite config, and shows their response times on the LAN pages", async () => {
    const withUptime = (uptime: unknown, self?: unknown) => parseConfig({ ...JSON.parse(JSON.stringify(config)), uptime, ...(self ? { self } : {}) });
    expect(() => withUptime({ url: "http://kuma:3001", monitors: {} })).toThrow(/monitors is gone/);
    expect(() => withUptime({ group: "x" })).toThrow(/uptime.url/);
    expect(() => withUptime({ url: "http://g:8080", alerts: "ntfy" })).toThrow(/alert provider types/);
    expect(gatusKey("My Suite", "a.b_c")).toBe("my-suite_a-b-c");
    const suite = withUptime({ url: "http://g:8080/", alerts: ["ntfy"] }, { health: "http://ops/health" });
    expect(suite.uptime).toEqual({ url: "http://g:8080", group: "test", alerts: ["ntfy"] });

    // a-mcp has a /health; b-mcp, with none, is checked only for answering; this server by self.health.
    expect(gatusConfig(suite, "test.json")).toBe(`# Written by authoring-ops-mcp's \`npm run uptime\` from test.json. Don't edit it here: change that and run it again.
endpoints:
  - name: "a-mcp"
    group: "test"
    url: "http://a/health"
    interval: 60s
    conditions:
      - "[STATUS] == 200"
      - "[BODY].ok == true"
    alerts:
      - type: "ntfy"
  - name: "b-mcp"
    group: "test"
    url: "http://b/mcp"
    interval: 60s
    conditions:
      - "[CONNECTED] == true"
      - "[STATUS] < 500"
    alerts:
      - type: "ntfy"
  - name: "test-ops-mcp"
    group: "test"
    url: "http://ops/health"
    interval: 60s
    conditions:
      - "[STATUS] == 200"
      - "[BODY].ok == true"
    alerts:
      - type: "ntfy"
`);
    expect(() => gatusConfig(config)).toThrow(/no uptime section/);

    // The public page, only when the config says where: at its public address, and by its heading, not just a 200.
    expect(() => withUptime({ url: "http://g:8080", public_page: "ops" })).toThrow(/uptime.public_page/);
    const visited = withUptime({ url: "http://g:8080", public_page: "https://ops.example/" });
    expect(gatusConfig(visited)).toContain(`  - name: "test-ops-public"
    group: "test"
    url: "https://ops.example/"
    interval: 60s
    conditions:
      - "[STATUS] == 200"
      - "[BODY] == pat(*<h1>test suite*)"
`);
    expect(dashboardPage(await world(undefined, undefined, visited).poller.poll(), "test")).toContain("<h1>test suite");
    // The name as the page escapes it, and nothing Gatus's patterns would read as their own.
    const odd = parseConfig({ ...JSON.parse(JSON.stringify(config)), suite: "R&D [lab]", uptime: { url: "http://g:8080", public_page: "https://ops.example/" } });
    expect(gatusConfig(odd)).toContain(`"[BODY] == pat(*<h1>R&#38;D ?lab] suite*)"`);
    expect(dashboardPage(await world(undefined, undefined, odd).poller.poll(), odd.suite)).toContain("<h1>R&#38;D [lab] suite");

    const s = await world(undefined, undefined, suite).poller.poll();
    expect(s.services[0].uptime).toEqual({ page: "http://g:8080/endpoints/test_a-mcp", api: "http://g:8080/api/v1/endpoints/test_a-mcp/response-times" });
    const now = Date.parse("2026-11-16T12:00:00Z");
    const badge = `<a href="http://g:8080/endpoints/test_a-mcp"><img src="http://g:8080/api/v1/endpoints/test_a-mcp/response-times/24h/badge.svg" alt="response time, 24 hours" height="20"></a>`;
    for (const options of [{ admin: true, now }, { lan: true, now }]) expect(dashboardPage(s, "test", options)).toContain(badge);
    expect(dashboardPage(s, "test", { lan: true, now })).toContain(`Response times and alerts: <a href="http://g:8080">Gatus</a>`);
    expect(servicePage(s, "a-mcp", {}, now, true)).toContain(`<img src="http://g:8080/api/v1/endpoints/test_a-mcp/response-times/24h/chart.svg"`);
    // Off the LAN, Gatus's LAN address shows nowhere.
    for (const page of [dashboardPage(s, "test", { now }), servicePage(s, "a-mcp", {}, now)!]) expect(page).not.toContain("g:8080");
    expect(JSON.stringify(statusOf(s))).not.toContain("g:8080");
  });

  it("puts the suite's guidance in the instructions, and mentions skills only when there are some", () => {
    const withSkills = instructions(world(loadSkills(skillsDir())).poller);
    expect(withSkills).toContain("Start a lookup at a-mcp.");
    expect(withSkills).toContain("get_skill");
    expect(instructions(world().poller)).not.toContain("get_skill");
    expect(withSkills.length).toBeLessThan(1200);
  });
});

describe("vendoring the skills", () => {
  // The script is plain JavaScript beside the build; vitest imports it as it is.
  const repo = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-vendor-"));
    const checkout = path.join(root, "skills-repo");
    fs.mkdirSync(path.join(checkout, "survey"), { recursive: true });
    fs.mkdirSync(path.join(checkout, "shared"));
    fs.writeFileSync(path.join(checkout, "survey/SKILL.md"), "---\nname: survey\ndescription: d\n---\n");
    fs.writeFileSync(path.join(checkout, "shared/library.md"), "# shared\n");
    fs.symlinkSync("../shared/library.md", path.join(checkout, "survey/library.md"));
    fs.writeFileSync(path.join(checkout, "tools-used.json"), JSON.stringify({ used: { "a-mcp": ["one"] } }));
    fs.writeFileSync(path.join(checkout, "skill-groups.json"), JSON.stringify({ groups: [{ name: "Research", skills: ["survey"] }] }));
    fs.writeFileSync(path.join(root, "secret.txt"), "not a skill\n");
    const git = (...args: string[]) => execFileSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "skills"); git("tag", "v1");
    const suite = path.join(root, "suite.json");
    fs.writeFileSync(suite, JSON.stringify({ skills: { repo: "me/skills-repo", ref: "v1" } }));
    return { root, checkout, suite, git, out: path.join(root, "out") };
  };

  it("copies a link to a shared file as the file, and says whether tools-used.json came along", async () => {
    const { vendorSkills } = await import("../tools/vendor-skills.mjs");
    const r = repo();
    expect(vendorSkills({ from: r.checkout, out: r.out, suite: r.suite })).toMatchObject({ ref: "v1", skills: ["survey"], tools_used: true });
    expect(fs.lstatSync(path.join(r.out, "survey/library.md")).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(r.out, "survey/library.md"), "utf8")).toBe("# shared\n");
    expect(JSON.parse(fs.readFileSync(path.join(r.out, "skill-groups.json"), "utf8")).groups[0].name).toBe("Research");
  });

  it("with auto_sync, copies the highest vX.Y.Z tag, by number", async () => {
    const { vendorSkills } = await import("../tools/vendor-skills.mjs");
    const r = repo();
    r.git("tag", "v0.9.0");
    fs.writeFileSync(path.join(r.checkout, "survey/SKILL.md"), "---\nname: survey\ndescription: later\n---\n");
    r.git("commit", "-qam", "later"); r.git("tag", "v0.10.0");
    r.git("commit", "-q", "--allow-empty", "-m", "untagged");
    fs.writeFileSync(r.suite, JSON.stringify({ skills: { repo: "me/skills-repo", auto_sync: true } }));
    expect(vendorSkills({ from: r.checkout, out: r.out, suite: r.suite })).toMatchObject({ ref: "v0.10.0", skills: ["survey"] });
    expect(fs.readFileSync(path.join(r.out, "survey/SKILL.md"), "utf8")).toContain("later");
  });

  it("refuses a tools-used.json that links out of the skills before reading it", async () => {
    const { vendorSkills } = await import("../tools/vendor-skills.mjs");
    const r = repo();
    fs.writeFileSync(path.join(r.root, "secret.txt"), "not json\n");
    fs.rmSync(path.join(r.checkout, "tools-used.json"));
    fs.symlinkSync("../secret.txt", path.join(r.checkout, "tools-used.json"));
    let message = "";
    try { vendorSkills({ worktree: true, from: r.checkout, out: r.out, suite: r.suite }); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/tools-used\.json links outside the skills/);
    expect(message).not.toMatch(/JSON/);
    expect(fs.existsSync(r.out)).toBe(false);
  });

  it("checks the suite's skills as the server does, and refuses a skill folder that is a link", async () => {
    const { vendorSkills } = await import("../tools/vendor-skills.mjs");
    const r = repo();
    const run = () => vendorSkills({ from: r.checkout, out: r.out, suite: r.suite });
    fs.writeFileSync(r.suite, JSON.stringify({ skills: { repo: "me/skills-repo", ref: "v1", auto_sync: true } }));
    expect(run).toThrow(/both ref and auto_sync/);
    fs.writeFileSync(r.suite, JSON.stringify({ skills: { repo: "me/skills-repo" } }));
    expect(run).toThrow(/needs a ref/);
    fs.writeFileSync(r.suite, JSON.stringify({ skills: { repo: "../skills-repo", ref: "v1" } }));
    expect(run).toThrow(/owner\/name/);
    fs.writeFileSync(r.suite, JSON.stringify({ skills: { repo: "me/skills-repo", ref: "v1" } }));
    fs.symlinkSync("survey", path.join(r.checkout, "survey-again"));
    expect(() => vendorSkills({ worktree: true, from: r.checkout, out: r.out, suite: r.suite })).toThrow(/survey-again links to a folder/);
    expect(fs.existsSync(r.out)).toBe(false);
  });

  it("refuses a link out of the skills, or to a folder, and leaves no copy", async () => {
    const { vendorSkills } = await import("../tools/vendor-skills.mjs");
    const r = repo();
    fs.symlinkSync("../../secret.txt", path.join(r.checkout, "survey/secret.md"));
    expect(() => vendorSkills({ worktree: true, from: r.checkout, out: r.out, suite: r.suite })).toThrow(/links outside the skills/);
    expect(fs.existsSync(r.out)).toBe(false);
    fs.rmSync(path.join(r.checkout, "survey/secret.md"));
    fs.symlinkSync("../shared", path.join(r.checkout, "survey/shared"));
    expect(() => vendorSkills({ worktree: true, from: r.checkout, out: r.out, suite: r.suite })).toThrow(/links to a folder/);
  });
});

describe("the publishing app's instances", () => {
  const publishing = {
    app: "press", repo: "me/press",
    instances: [
      { name: "essays", health: "http://essays.localdomain/health", admin: "http://essays.localdomain/", public: "https://essays.example/" },
      { name: "posts", health: "http://posts.localdomain/health", admin: "http://posts.localdomain/" },
    ],
  };
  const withPublishing = (p: unknown = publishing, more = {}) => parseConfig({ ...JSON.parse(JSON.stringify(config)), ...more, publishing: p });
  const healthy = (published: number) => ({ ok: true, published, deployed: { branch: "main", commit: "fedcba9876543210", at: "2026-11-15T12:00:00Z", dirty: false } });
  const publishingWorld = (suite = withPublishing()) => {
    const made = world(undefined, undefined, suite);
    Object.assign(made.w.healthAt, { "http://essays.localdomain/health": healthy(34), "http://posts.localdomain/health": healthy(0) });
    return made;
  };

  it("are named in the suite config, each with a name of its own", () => {
    expect(withPublishing().publishing).toEqual(publishing);
    const [essays] = publishing.instances;
    for (const [instances, error] of [[[], /at least one/], [[essays, essays], /essays is listed twice/], [[{ ...essays, name: "a-mcp" }], /a-mcp is listed twice/], [[{ name: "x" }], /x.health/], [[{ ...essays, public: "essays.example" }], /essays.public/]] as const) {
      expect(() => withPublishing({ ...publishing, instances })).toThrow(error);
    }
  });

  it("have a tab, with their addresses on the LAN only", async () => {
    const { poller } = publishingWorld();
    const s = await poller.poll();
    expect(s.findings).toEqual([]);
    const visitors = publishingPage(s, "test")!;
    expect(visitors).toContain(`<td>essays</td><td>${pillHtml("up", "up")}`);
    expect(visitors).toContain(`<td class="n">34</td><td><a href="https://essays.example/">essays.example</a></td><td><code>fedcba9</code></td>`);
    expect(visitors).toContain(`<td class="n">0</td><td></td>`);
    expect(visitors).not.toContain("localdomain");
    expect(publishingPage(s, "test", { lan: true })).toContain(`<a href="http://essays.localdomain/">essays</a>`);
    expect(dashboardPage(s, "test")).toContain(`<a class="card" href="/publishing"><strong>2</strong><span class="s">publishing instances</span><br>${pillHtml("up", "all up")}</a>`);
    expect(dashboardPage(s, "test", { admin: true })).toContain("https://github.com/me/press/commit/fedcba9876543210");
    // They are no services: no tools are asked of them, and none are counted.
    expect(s.services.map((v) => v.name)).toEqual(["a-mcp", "b-mcp"]);
    expect(statusOf(s).publishing).toMatchObject({ app: "press", instances: [{ name: "essays", up: true, published: 34, public: "https://essays.example/", deployed: { commit: "fedcba9" } }, { name: "posts", published: 0 }] });
  });

  it("say what needs attention, each for itself", async () => {
    const { w, poller } = publishingWorld();
    await poller.poll();
    w.tick(1);
    w.healthAt["http://essays.localdomain/health"] = new Error("ECONNREFUSED 10.0.0.9");
    w.healthAt["http://posts.localdomain/health"] = { ...healthy(0), deployed: { branch: "try", commit: "abc", dirty: true } };
    const s = await poller.poll();
    expect(s.findings.map((f) => [f.id, f.fix, f.instance])).toEqual(expect.arrayContaining([["down:essays", "me/press", "essays"], ["branch:posts", "me/press", "posts"], ["dirty:posts", "me/press", "posts"]]));
    const page = publishingPage(s, "test", { now: w.now.getTime() })!;
    expect(page).toContain(`${pillHtml("down", "down")} <span class="s"><span title="${s.polled_at}">just now</span></span>`);
    expect(page).toContain(pillHtml("stale", "2 need attention"));
    expect(page).not.toContain("ECONNREFUSED");
    const overview = dashboardPage(s, "test");
    expect(overview).toContain(`<h1>test suite ${pillHtml("down", "1 down")}</h1>`);
    expect(overview).not.toContain("outside the services");
    expect(dashboardPage(s, "test", { admin: true })).toContain("ECONNREFUSED");
    // "Since" is kept from poll to poll, as for a service.
    w.tick(5);
    expect((await poller.poll()).publishing!.instances[0].since).toBe(s.polled_at);
  });

  it("are checked by Gatus, and have no page in a suite without them", async () => {
    const checks = gatusConfig(withPublishing(publishing, { uptime: { url: "http://g:8080" } }));
    expect(checks).toContain(`  - name: "essays"\n    group: "test"\n    url: "http://essays.localdomain/health"`);
    const s = await world().poller.poll();
    expect(publishingPage(s, "test")).toBeUndefined();
    expect(dashboardPage(s, "test")).not.toContain("/publishing");
  });

  it("are on the visitors' port", async () => {
    const { poller } = publishingWorld();
    await poller.poll();
    const server = (await servePublic(poller, { host: "127.0.0.1", port: 0 }))!;
    try {
      const page = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/publishing`);
      expect([page.status, (await page.text()).includes("localdomain")]).toEqual([200, false]);
    } finally {
      server.close();
    }
  });
});

describe("the public port", () => {
  it("defaults to 8001, can be turned off, and never shares the main port", () => {
    for (const value of [undefined, "", " "]) expect(publicPort(value, 8000)).toBe(8001);
    expect(publicPort(undefined, 8001)).toBeNull();
    for (const value of ["off", "OFF"]) expect(publicPort(value, 8000)).toBeNull();
    expect(publicPort("9001", 8000)).toBe(9001);
    for (const value of ["8000", "0", "65536", "80.5", "on"]) expect(() => publicPort(value, 8000)).toThrow(/OPS_PUBLIC_PORT/);
  });

  it("serves the public pages as a visitor sees them and nothing else, whoever asks", async () => {
    const { w, poller } = world(loadSkills(skillsDir()));
    w.health = { ok: true, version: "1", admin: "http://a.localdomain/admin", deployed: { branch: "main", commit: "abcdef0", at: "2026-11-15T12:00:00Z" } };
    await poller.poll();
    const polled = poller.snapshot!.polled_at;
    const server = (await servePublic(poller, { host: "127.0.0.1", port: 0 }))!;
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      // A direct request from a private address, which the main port would treat as the LAN; and one with a token.
      for (const headers of [{}, { "cf-ray": "x" }, { "cf-ray": "x", "cf-access-jwt-assertion": "anything" }] as Record<string, string>[]) {
        for (const route of ["/", "/tools", "/skills", "/services/a-mcp"]) {
          const page = await fetch(`${base}${route}`, { headers });
          expect(page.status, route).toBe(200);
          const html = await page.text();
          for (const hidden of ["localdomain", 'href="/admin"', "Poll now"]) expect(html).not.toContain(hidden);
          expect((await fetch(`${base}${route}`, { method: "POST", headers })).status, route).toBe(405);
        }
        expect((await fetch(`${base}/favicon.svg`, { headers })).status).toBe(200);
        for (const route of ["/admin", "/health", "/api/status", "/mcp", "/services/nope"]) expect((await fetch(`${base}${route}`, { headers })).status, route).toBe(404);
        for (const route of ["/mcp", "/api/poll", "/admin/poll", "/admin/skills/rollback", "/admin/skills/resume"]) expect((await fetch(`${base}${route}`, { method: "POST", headers })).status, route).toBe(404);
      }
      expect(poller.snapshot!.polled_at).toBe(polled);
      // A taken port is reported, and leaves the main server running.
      expect(await servePublic(poller, { host: "127.0.0.1", port })).toBeNull();
    } finally {
      server.close();
    }
  });
});

describe("the server", () => {
  it("serves the dashboard, /health, and both tools", async () => {
    const { w, poller } = world(loadSkills(skillsDir()));
    w.health = { ok: true, version: "<b>1</b>", deployed: { branch: "main", commit: "abcdef0123", at: "2026-11-15T12:00:00Z", dirty: true } };
    const server = await serveHttp(poller, { host: "127.0.0.1", port: 0, stateDir: "/nonexistent", access: NO_TEAM });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect(await (await fetch(`${base}/`)).text()).toContain("first poll");
      await poller.poll();
      const page = await (await fetch(`${base}/`)).text();
      expect(page).toContain("a-mcp");
      expect(page).toContain("uncommitted changes");
      expect(await (await fetch(`${base}/skills`)).text()).toContain("me/skills at v1.0.0 (0123456)");
      expect(page).toContain(`<a class="card" href="/skills">`);
      expect(page).not.toContain("<b>1</b>");
      expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ ok: true, service: "test-ops-mcp", deployed: null, skills: { ref: "v1.0.0", count: 1 }, findings: { fail: 0, drift: 1 } });
      expect((await fetch(`${base}/api/poll`)).status).toBe(405);
      for (const p of ["/admin", "/health", "/api/status"]) expect((await fetch(`${base}${p}`, { headers: { "cf-ray": "x" } })).status).toBe(401);
      expect((await fetch(`${base}/mcp`, { method: "POST", headers: { "cf-ray": "x" } })).status).toBe(401);

      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["findings", "get_skill", "list_skills", "status"]);
      const text = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text);
      expect(text(await client.callTool({ name: "status", arguments: {} }))).toMatchObject({
        suite: "test", services: [{ name: "a-mcp", up: true, tools: 2, deployed: { commit: "abcdef0", dirty: true } }, { name: "b-mcp", third_party: true }],
        findings: { fail: 0, drift: 1 },
      });
      expect(text(await client.callTool({ name: "findings", arguments: {} })).findings).toMatchObject([{ id: "dirty:a-mcp", fix: "me/a-mcp" }]);
      expect(text(await client.callTool({ name: "list_skills", arguments: {} }))).toMatchObject({ source: "me/skills at v1.0.0 (0123456)", skills: [{ name: "survey" }] });
      const skill = await client.callTool({ name: "get_skill", arguments: { name: "survey" } }) as { content: { text: string }[] };
      expect(skill.content[0].text).toMatch(/^\[survey\/SKILL\.md, from me\/skills at v1\.0\.0[^\n]*library\.md[^\n]*\]\n\n---\nname: survey/);
      expect(await client.callTool({ name: "get_skill", arguments: { name: "survey", file: "../../etc/passwd" } })).toMatchObject({ isError: true });
      await client.close();
    } finally {
      server.close();
    }
  });

  it("keeps addresses, errors, and writable links off the public page, and puts them on /admin", async () => {
    const { w, poller } = world();
    w.tools["http://b/mcp"] = new Error("connect ECONNREFUSED 192.168.7.7:8000");
    w.subscribers = { version: 7, subscribers: [{ id: "a-mcp", label: "A", schemes: ["s"], pending: 0, blocked: "scheme s gone at 10.0.0.9", lastSeen: "2026-11-16T11:59:00Z" }] };
    w.checks = { checks: [{ name: "joins", result: "fail", count: 2, fix: "a-mcp" }] };
    w.health = { ok: true, version: "1", admin: "http://a.localdomain/admin", deployed: { branch: "main", commit: "abcdef0", at: "2026-11-15T12:00:00Z" } };
    await poller.poll();
    const findings = poller.snapshot!.findings;
    expect(findings.find((f) => f.id === "down:b-mcp")).toMatchObject({ summary: "b-mcp isn't listing its tools.", detail: expect.stringContaining("ECONNREFUSED") });
    expect(findings.find((f) => f.id === "subscriber-blocked:a-mcp")).toMatchObject({ summary: "A is blocked on the terminology.", detail: "scheme s gone at 10.0.0.9" });

    const server = await serveHttp(poller, { host: "127.0.0.1", port: 0, stateDir: "/nonexistent", access: NO_TEAM });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const publicServer = (await servePublic(poller, { host: "127.0.0.1", port: 0 }))!;
    const visitors = `http://127.0.0.1:${(publicServer.address() as AddressInfo).port}`;
    try {
      for (const p of ["/", "/tools", "/services/a-mcp", "/favicon.svg"]) expect((await fetch(`${base}${p}`, { headers: { "cf-ray": "x" } })).status, p).toBe(401);
      const tunnel = await fetch(`${visitors}/`, { headers: { "cf-ray": "x" } });
      expect(tunnel.status).toBe(200);
      const open = await tunnel.text();
      // Counts by the service that owns the fix, and nothing to click through to.
      expect(open).toContain("2 need attention");
      expect(open).toContain("1 needs attention");
      for (const hidden of ["ECONNREFUSED", "10.0.0.9", "localdomain", "http://h/worklist", "/admin", "/api/status", "Poll now", "github.com", `href="http://h/worklist"`]) expect(open).not.toContain(hidden);
      // So are the other tabs: the subscribers page says who is blocked, not what it said.
      for (const tab of ["/tools", "/skills", "/subscribers"]) {
        const res = await fetch(`${visitors}${tab}`, { headers: { "cf-ray": "x" } });
        expect(res.status).toBe(200);
        const body = await res.text();
        for (const hidden of ["10.0.0.9", "/admin", "ECONNREFUSED"]) expect(body).not.toContain(hidden);
        expect(body).toContain(`<a href="${tab}" aria-current="page">`);
      }
      expect(await (await fetch(`${visitors}/subscribers`, { headers: { "cf-ray": "x" } })).text()).toContain(`<td>A</td><td><span class="pill down"><span class="dot"></span>blocked</span>`);
      expect(open).toContain(`<a class="card" href="/subscribers"><strong>1</strong><span class="s">terminology subscribers</span><br><span class="pill down"><span class="dot"></span>1 blocked</span></a>`);
      // The service's own page names them, but keeps the detail and links for the LAN.
      const page = await (await fetch(`${visitors}/services/a-mcp`, { headers: { "cf-ray": "x" } })).text();
      expect(page).toContain("A is blocked on the terminology.");
      expect(page).toContain("joins: 2 found.");
      for (const hidden of ["10.0.0.9", "http://h/worklist", "localdomain"]) expect(page).not.toContain(hidden);
      const lanPage = await (await fetch(`${base}/services/a-mcp`)).text();
      for (const shown of ["10.0.0.9", `<a href="http://h/worklist">details</a>`, `<a href="http://a.localdomain/admin">a-mcp admin</a>`]) expect(lanPage).toContain(shown);
      const lanHome = await (await fetch(`${base}/`)).text();
      // From the LAN each count opens the page that lists those findings: the check's worklist, or the admin page.
      for (const href of ["http://h/worklist", "http://a.localdomain/admin"]) expect(lanHome).toContain(`<a href="${href}"><span class="pill stale"><span class="dot"></span>1 needs attention</span></a>`);
      expect(open).toContain(`<a href="https://a.example/">a-mcp</a>`);
      // The public page gives no MCP address. The LAN page gives it.
      expect(open).toContain(`<a href="https://portal.example/">portal.example</a>`);
      expect(open).not.toContain("portal.example/mcp");
      expect(lanHome).toContain(`<code>https://portal.example/mcp</code>`);
      expect((await fetch(`${base}/`, { headers: { "cf-ray": "x", "cf-access-jwt-assertion": "forged" } })).status).toBe(503);
      expect((await fetch(`${base}/`, { method: "POST", headers: { "cf-ray": "x" } })).status).toBe(401);

      expect(await (await fetch(`${base}/`)).text()).toContain(`<a href="/admin">Admin</a>`);
      const admin = await (await fetch(`${base}/admin`)).text();
      for (const shown of ["ECONNREFUSED", "10.0.0.9", "http://a.localdomain/admin", "http://h/worklist", "Poll now", "https://github.com/me/a-mcp/commit/abcdef0", `<a href="https://portal.example/">The portal</a>`]) expect(admin).toContain(shown);

      const polled = poller.snapshot!.polled_at;
      w.tick(1);
      const post = (path: string, headers: Record<string, string>) => fetch(`${base}${path}`, { method: "POST", headers, redirect: "manual" });
      // The form needs a browser's word that it came from this page; another site's, or none at all, is refused.
      expect((await post("/admin/poll", { origin: "http://evil.example" })).status).toBe(403);
      expect((await post("/admin/poll", { origin: "null" })).status).toBe(403);
      expect((await post("/admin/poll", { "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect((await post("/admin/poll", {})).status).toBe(403);
      // /api/poll is for curl, but not a way round that.
      expect((await post("/api/poll", { origin: "http://evil.example" })).status).toBe(403);
      expect((await post("/api/poll", { "sec-fetch-site": "same-site" })).status).toBe(403);
      expect(poller.snapshot!.polled_at).toBe(polled);
      expect((await post("/admin/poll", { "sec-fetch-site": "same-origin" })).status).toBe(303);
      expect((await post("/api/poll", {})).status).toBe(200);
      const posted = await fetch(`${base}/admin/poll`, { method: "POST", headers: { origin: base }, redirect: "manual" });
      expect([posted.status, posted.headers.get("location")]).toEqual([303, "/admin"]);
      expect(poller.snapshot!.polled_at).not.toBe(polled);
      // The admin page says what the button does, and what the last click found.
      const after = await (await fetch(`${base}/admin`)).text();
      expect(after).toContain("It only reads: no service is changed.");
      expect(after).toMatch(/Last polled by hand <span title="[^"]+">[^<]+<\/span> ago \(took [^)]+\): no finding opened or closed\./);
      expect((await fetch(`${base}/admin/poll`, { method: "POST", headers: { "cf-ray": "x" } })).status).toBe(401);
    } finally {
      publicServer.close();
      server.close();
    }
  });

  it("serves a public page for a service with none of its own, and links the dashboard to it", async () => {
    const { w, poller } = world(loadSkills(skillsDir({ used: { "a-mcp": ["one"], "b-mcp": ["three", "gone"] } })));
    w.tools["http://b/mcp"] = { names: ["three", "four"], version: "0.15.1" };
    await poller.poll();
    const server = await serveHttp(poller, { host: "127.0.0.1", port: 0, stateDir: "/nonexistent", access: NO_TEAM });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const tunnel = { headers: { "cf-ray": "x" } };
    const open = (await servePublic(poller, { host: "127.0.0.1", port: 0 }))!;
    const visitors = `http://127.0.0.1:${(open.address() as AddressInfo).port}`;
    try {
      const home = await (await fetch(`${visitors}/`, tunnel)).text();
      expect(home).toContain(`<a href="/services/b-mcp">b-mcp</a>`);
      expect(home).toContain("<td>0.15.1</td>");
      expect(home).toContain("fork: 3 ahead, 40 behind v2.0.0");

      const res = await fetch(`${visitors}/services/b-mcp`, tunnel);
      expect(res.status).toBe(200);
      const page = await res.text();
      for (const shown of ["A third-party server", "version 0.15.1", `<a href="https://github.com/up/b">its project</a>`,
        `Runs <a href="https://github.com/me/b/tree/lan">me/b lan</a> <span class="s">(its commit can't be read from the server: the comparisons are of the branch's tip)</span>, a fork of <a href="https://github.com/up/b">up/b</a>.`,
        "v2.0.0</a> <span class=\"s\">(", ": 3 commits ahead, 40 behind.", `<a href="https://github.com/up/b/compare/main...me:b:lan">3 commits ahead, 300 behind</a>`,
        "<code>three</code></td><td><span title=\"called by the skills\">✓</span>", "<code>four</code></td><td></td>", "used, not listed",
        "b-mcp no longer lists gone, which the skills call."]) expect(page).toContain(shown);

      expect(page).toContain(`<link rel="icon" href="/favicon.svg" type="image/svg+xml">`);
      const icon = await fetch(`${visitors}/favicon.svg`, tunnel);
      expect([icon.status, icon.headers.get("content-type")]).toEqual([200, "image/svg+xml; charset=utf-8"]);
      expect(await icon.text()).toMatch(/^<svg [\s\S]*<\/svg>$/);
      expect((await fetch(`${visitors}/favicon.svg`, { method: "POST", ...tunnel })).status).toBe(405);

      // The tools page is public too; this suite sorts no tools, so it lists them all and says how to sort them.
      const tools = await fetch(`${visitors}/tools`, tunnel);
      expect(tools.status).toBe(200);
      expect(await tools.text()).toContain("The suite config sorts none of them");
      expect((await fetch(`${visitors}/tools`, { method: "POST", ...tunnel })).status).toBe(405);

      expect((await fetch(`${visitors}/services/nobody`, tunnel)).status).toBe(404);
      expect((await fetch(`${visitors}/services/b-mcp`, { method: "POST", ...tunnel })).status).toBe(405);
      expect((await fetch(`${visitors}/services/b-mcp/x`, tunnel)).status).toBe(404);
      expect((await fetch(`${base}/services/b-mcp`, tunnel)).status).toBe(401);
      expect((await fetch(`${base}/services/b-mcp`, { headers: { "cf-ray": "x", "cf-access-jwt-assertion": "forged" } })).status).toBe(503);
    } finally {
      open.close();
      server.close();
    }
  });

  it("keeps what a poll by hand opened and closed, for the admin page", async () => {
    const { w, poller } = world();
    await poller.poll();
    expect(poller.lastByHand).toBeUndefined();
    w.tools["http://a/mcp"] = new Error("HTTP 500");
    w.tick(1);
    await poller.pollByHand();
    expect(poller.lastByHand).toMatchObject({ at: "2026-11-16T12:01:00.000Z", opened: [{ id: "mcp:a-mcp" }], closed: [] });
    const now = Date.parse("2026-11-16T12:03:00Z");
    const page = dashboardPage(poller.snapshot, "test", { admin: true, byHand: poller.lastByHand, now });
    expect(page).toContain("1 finding opened.</p>\n<p class=\"s\">Opened:</p><ul class=\"s\"><li>");
    expect(page).toMatch(/Last polled by hand <span title="[^"]+">2 min<\/span> ago \(took/);
    // Under a minute: "just now", with no "ago" after it.
    expect(dashboardPage(poller.snapshot, "test", { admin: true, byHand: poller.lastByHand, now: Date.parse("2026-11-16T12:01:20Z") }))
      .toMatch(/Last polled by hand <span title="[^"]+">just now<\/span> \(took/);
    w.tools["http://a/mcp"] = ["one", "two"];
    w.tick(1);
    await poller.pollByHand();
    expect(poller.lastByHand).toMatchObject({ opened: [], closed: [{ id: "mcp:a-mcp" }] });
    expect(dashboardPage(poller.snapshot, "test", { admin: true, byHand: poller.lastByHand, now })).toContain("1 finding closed.");
  });

  it("checks a fork against upstream hourly, and keeps the last numbers when GitHub doesn't answer", async () => {
    const { w, poller } = world();
    const fork = () => poller.snapshot!.services.find((s) => s.name === "b-mcp")!.fork!;
    await poller.poll();
    expect(fork()).toMatchObject({ ok: true, upstream: "up/b", release: { tag: "v2.0.0", ahead: 3, behind: 40 }, head: { branch: "main", ahead: 3, behind: 300 } });
    const calls = w.githubCalls;
    w.tick(30);
    await poller.poll();
    expect(w.githubCalls).toBe(calls);

    w.github["/repos/up/b"] = new Error("GitHub: HTTP 403");
    w.tick(31);
    await poller.poll();
    expect(fork()).toMatchObject({ ok: false, error: "GitHub: HTTP 403", release: { behind: 40 } });
    expect(poller.snapshot!.findings.map((f) => f.id).filter((id) => id.includes("fork"))).toEqual([]);
    const page = servicePage(poller.snapshot!, "b-mcp")!;
    expect(page).toContain("That check didn't answer; these are from the last one that did.");
    expect(page).not.toContain("403");
  });

  it("compares the commit read from the server, reports commits waiting to be deployed, and keeps the last read when a read fails", async () => {
    const sha = "cb7d56d6eb31a5c3ddc73b6ca8068774d7cd1a1c";
    const withInstalled = parseConfig({ ...JSON.parse(JSON.stringify(config)), services: [config.services[0],
      { ...JSON.parse(JSON.stringify(config.services[1])), fork: { repo: "me/b", branch: "lan", deploy_command: "node lan/deploy.mjs", installed: { ssh: "u@b", host_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE1AT7hx60V", venv: "/opt/b/venv", package: "b-server" } } }] });
    let answer: { commit: string; installed_at?: string } | Error = new Error("ssh u@b: Permission denied (publickey).");
    let reads = 0;
    const { w, poller } = world(undefined, async (source) => {
      reads++;
      expect(source).toMatchObject({ ssh: "u@b", venv: "/opt/b/venv", package: "b-server" });
      if (answer instanceof Error) throw answer;
      return answer;
    }, withInstalled);
    Object.assign(w.github, {
      [`/repos/up/b/compare/main...${sha}`]: { ahead_by: 3, behind_by: 303 },
      [`/repos/up/b/compare/v2.0.0...${sha}`]: { ahead_by: 3, behind_by: 41 },
      [`/repos/me/b/compare/${sha}...lan`]: { ahead_by: 2, behind_by: 0 },
    });
    const fork = () => poller.snapshot!.services.find((s) => s.name === "b-mcp")!.fork!;
    await poller.poll();
    // Unreadable: the branch's tip is compared, and after half an hour it's a finding for this server.
    expect(fork()).toMatchObject({ release: { behind: 40 }, installed_error: "ssh u@b: Permission denied (publickey)." });
    expect(fork().installed).toBeUndefined();
    w.tick(31);
    answer = { commit: sha, installed_at: "2026-11-16T10:00:00.000Z" };
    await poller.poll(); // 31 minutes since the last read, so it is read again
    expect(reads).toBe(2);
    expect(fork()).toMatchObject({ ok: true, installed: { commit: sha }, release: { behind: 41 }, undeployed: { ahead: 2, behind: 0 } });
    expect(fork().installed_error).toBeUndefined();

    // Within ten minutes the last read stands; a poll by hand reads again, and shows what it read even while the
    // hour's comparison of the same commit is kept.
    w.tick(1);
    await poller.poll();
    expect(reads).toBe(2);
    answer = { commit: sha, installed_at: "2026-11-16T10:30:00.000Z" };
    await poller.poll(true);
    expect(reads).toBe(3);
    expect(fork().installed).toMatchObject({ installed_at: "2026-11-16T10:30:00.000Z" });

    // A failed read keeps the commit last read, with the error.
    answer = new Error("ssh u@b: Connection timed out");
    w.tick(11);
    await poller.poll();
    expect(fork()).toMatchObject({ installed: { commit: sha }, installed_error: "ssh u@b: Connection timed out", undeployed: { ahead: 2 } });
    w.tick(61);
    answer = { commit: sha, installed_at: "2026-11-16T10:00:00.000Z" };
    await poller.poll();
    expect(poller.snapshot!.findings.find((f) => f.id === "fork-undeployed:b-mcp")).toMatchObject({
      severity: "drift", fix: "me/b: node lan/deploy.mjs", summary: "me/b's lan has 2 commits that b-mcp doesn't run yet.",
    });

    const page = servicePage(poller.snapshot!, "b-mcp", {}, w.now.getTime())!;
    const home = dashboardPage(poller.snapshot!, "test", { now: w.now.getTime() });
    expect(home).toContain("<td><code>cb7d56d</code></td><td><span title=\"2026-11-16T10:00:00.000Z\">");
    for (const shown of [`Runs <a href="https://github.com/me/b/commit/${sha}">cb7d56d</a>, installed `, `<a href="https://github.com/me/b/compare/${sha}...lan">2 commits on lan not deployed yet</a>`,
      `<a href="https://github.com/up/b/compare/main...${sha}">`, "The commit was read from the server"]) expect(page).toContain(shown);
    expect(page).not.toContain("u@b");
  });

  it("makes an unreadable installed commit a finding after half an hour, with the error kept off the public page", async () => {
    const withInstalled = parseConfig({ ...JSON.parse(JSON.stringify(config)), services: [config.services[0],
      { ...JSON.parse(JSON.stringify(config.services[1])), fork: { repo: "me/b", branch: "lan", installed: { ssh: "u@b", host_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE1AT7hx60V", venv: "/opt/b/venv", package: "b-server" } } }] });
    const { w, poller } = world(undefined, async () => { throw new Error("ssh u@b: Permission denied (publickey)."); }, withInstalled);
    await poller.poll();
    expect(ids(poller.snapshot!)).not.toContain("source:installed:b-mcp");
    w.tick(31);
    await poller.poll();
    expect(poller.snapshot!.findings.find((f) => f.id === "source:installed:b-mcp")).toMatchObject({
      severity: "drift", summary: "Which commit b-mcp runs can't be read from its server.", detail: "ssh u@b: Permission denied (publickey).",
    });
    const page = servicePage(poller.snapshot!, "b-mcp", {}, w.now.getTime())!;
    expect(page).not.toContain("Permission denied");
  });

  it("reads the commit and its install time from what the server prints", () => {
    const sha = "cb7d56d6eb31a5c3ddc73b6ca8068774d7cd1a1c";
    expect(parseInstalled(`${sha} 1796601046\n`)).toEqual({ commit: sha, installed_at: "2026-12-06T23:50:46.000Z" });
    expect(parseInstalled(sha)).toEqual({ commit: sha });
    expect(parseInstalled(" 1796601046")).toBeUndefined();
    expect(parseInstalled("Traceback (most recent call last):")).toBeUndefined();
  });

  it("keeps the commit last read across a restart, while the server can't be read", async () => {
    const sha = "cb7d56d6eb31a5c3ddc73b6ca8068774d7cd1a1c";
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ops-state-")), "state.json");
    const suite = parseConfig({ ...JSON.parse(JSON.stringify(config)), services: [config.services[0],
      { ...JSON.parse(JSON.stringify(config.services[1])), fork: { repo: "me/b", branch: "lan", installed: { ssh: "u@b", host_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE1AT7hx60V", venv: "/opt/b/venv", package: "b-server" } } }] });
    const github = async () => ({ default_branch: "main", ahead_by: 0, behind_by: 0 });
    const before = new Poller(suite, new Store(file), { github, fetchJson: async () => ({}), listTools: async () => [], readInstalled: async () => ({ commit: sha }) });
    await before.poll();
    const after = new Poller(suite, new Store(file), { github, fetchJson: async () => ({}), listTools: async () => [], readInstalled: async () => { throw new Error("ssh u@b: Connection refused"); } });
    await after.poll();
    expect(after.snapshot!.services.find((s) => s.name === "b-mcp")!.fork).toMatchObject({ installed: { commit: sha }, installed_error: "ssh u@b: Connection refused" });
  });

  it("shows a library's numbers from the service that keeps them, and says when they can't be read", async () => {
    const { w, poller } = world();
    await poller.poll();
    let page = servicePage(poller.snapshot!, "b-mcp", {}, w.now.getTime())!;
    for (const shown of ["<h2>Library <span class=\"s\">Personal library</span></h2>", "<strong>1,210</strong><span class=\"s\">items</span>",
      "<strong>42</strong><span class=\"s\">collections</span>", "book 900 · journal article 250 · webpage 40 · thesis 20", "3 in the trash · 1 saved search · synced <span title=\"2026-11-16T11:58:00Z\">2 min</span> ago",
      "From h-mcp's mirror of Zotero."]) expect(page).toContain(shown);
    for (const hidden of ["827407", "<script>"]) expect(page).not.toContain(hidden);
    expect(statusOf(poller.snapshot!).services.find((s) => s.name === "b-mcp")).toMatchObject({ libraries: [{ library: "users/827407", items: 1210, collections: 42 }] });

    // Unreadable: the last numbers stay, marked, and after five minutes it's a finding for the owner.
    w.stats = new Error("connect ECONNREFUSED");
    w.tick(1);
    await poller.poll();
    page = servicePage(poller.snapshot!, "b-mcp", {}, w.now.getTime())!;
    expect(page).toContain("<strong>1,210</strong>");
    expect(page).toMatch(/it isn't answering just now, so these are from <span[^>]*>1 min<\/span> ago/);
    expect(page).not.toContain("ECONNREFUSED");
    w.tick(6);
    await poller.poll();
    expect(poller.snapshot!.findings.find((f) => f.id === "source:stats:b-mcp")).toMatchObject({ severity: "drift", fix: "me/h-mcp", detail: "connect ECONNREFUSED" });
  });

  it("says how long ago in the nearest unit worth reading", () => {
    const now = Date.parse("2026-11-16T12:00:00Z");
    expect([ago("2026-11-16T11:59:50Z", now), ago("2026-11-16T11:15:00Z", now), ago("2026-11-16T07:00:00Z", now), ago("2026-11-09T12:00:00Z", now), ago(null, now)])
      .toEqual(["just now", "45 min", "5 h", "7 d", ""]);
    expect(dashboardPage(undefined, "x")).toContain("first poll");
    for (const page of [toolsPage(undefined, "x"), skillsPage(undefined, "x"), subscribersPage(undefined, "x")!]) expect(page).toContain("first poll");
  });
});

describe("skills auto-sync", () => {
  const OWN = ["status", "findings", "list_skills", "get_skill"];
  /** A suite that follows the skills' tags: a-mcp's `one` in the skills' portal, `ext` (by default `two`) in the other. */
  const suiteWith = (skills: object = { repo: "me/skills", auto_sync: true }, ext: string[] = ["two"]) => parseConfig({
    suite: "test",
    services: [{ name: "a-mcp", health: "http://a/health", mcp: "http://a/mcp", repo: "me/a-mcp" }],
    portals: {
      authoring: { skills: true, groups: { core: { "a-mcp": ["one"], "test-ops-mcp": OWN } } },
      ...(ext.length ? { ext: { groups: { more: { "a-mcp": ext } } } } : {}),
    },
    skills, guidance: [],
  });

  /** The skills repository's files at a tag, as GitHub's tarball holds them: one skill calling `tools`. */
  const tree = (tools: Record<string, string[]> = { "a-mcp": ["one"] }, escape = false) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-tag-"));
    const dir = path.join(root, "me-skills-0123abc");
    fs.mkdirSync(path.join(dir, "survey"), { recursive: true });
    fs.writeFileSync(path.join(dir, "survey/SKILL.md"), `---\nname: survey\ndescription: Survey a topic. Use when.\n---\n\nCall ${Object.values(tools).flat().map((t) => `\`${t}\``).join(", ")}.\n`);
    fs.writeFileSync(path.join(dir, "tools-used.json"), JSON.stringify({ used: tools }));
    fs.writeFileSync(path.join(dir, "README.md"), "Not copied.\n");
    if (escape) {
      fs.writeFileSync(path.join(root, "secret.txt"), "not a skill\n");
      fs.symlinkSync("../../secret.txt", path.join(dir, "survey/secret.md"));
    }
    return dir;
  };
  /** The deploy's copy (the seed), at a tag. */
  const seed = (tag: string, commit?: string) => {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ops-seed-")), "skills");
    copySkillTree(tree(), out);
    fs.writeFileSync(path.join(out, "version.json"), JSON.stringify({ repo: "me/skills", ref: tag, commit }));
    return out;
  };
  /** GitHub as the skills repository: its tags (name → commit), and every comparison the poller may ask for. */
  const tagged = (w: ReturnType<typeof world>["w"], tags: Record<string, string>) => {
    w.github["/repos/me/skills"] = { default_branch: "main" };
    w.github["/repos/me/skills/tags?per_page=100"] = Object.entries(tags).map(([name, sha]) => ({ name, commit: { sha } }));
    for (const from of Object.values(tags)) for (const to of ["main", ...Object.keys(tags)]) {
      w.github[`/repos/me/skills/compare/${from}...${to}`] = { ahead_by: to === "main" || tags[to] === from ? 0 : 2, behind_by: 0 };
    }
  };
  /** A live folder whose "download" hands over the tree made for each tag, counting the downloads. */
  const liveFolder = (trees: Record<string, string>) => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ops-live-")), "skills");
    const fetched: string[] = [];
    const live = new LiveSkills(dir, { extract: async (_repo, tag) => { fetched.push(tag); return trees[tag]; } });
    return { dir, live, fetched, trees, leftovers: () => fs.readdirSync(dir).filter((n) => n.startsWith(".")) };
  };
  const skillIds = (s: { findings: { id: string }[] }) => ids(s).filter((id) => /^(skills|portal-list|tools):/.test(id));
  const listSkills = async (poller: Poller) => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([createServer(poller).connect(a), client.connect(b)]);
    const listed = JSON.parse((await client.callTool({ name: "list_skills", arguments: {} }) as { content: { text: string }[] }).content[0].text);
    await client.close();
    return listed as { source: string };
  };

  /** Serving v0.5.0 from the deploy, with v0.5.1 tagged. */
  const started = (suite = suiteWith()) => {
    const l = liveFolder({ "v0.5.1": tree() });
    const store = new Store();
    const { w, poller } = world(loadSkills(seed("v0.5.0", "c050")), undefined, suite, undefined, { liveSkills: l.live, store });
    tagged(w, { "v0.5.0": "c050", "v0.5.1": "c051" });
    return { ...l, w, poller, store };
  };

  it("config: pins a ref or follows the tags, never both, and takes only owner/name", () => {
    const skills = (s: unknown) => () => parseConfig({ suite: "x", services: [{ name: "a", mcp: "http://a" }], skills: s });
    expect(skills({ repo: "me/s", auto_sync: true })().skills).toEqual({ repo: "me/s", auto_sync: true });
    expect(skills({ repo: "me/s", ref: "v1.0.0" })().skills).toEqual({ repo: "me/s", ref: "v1.0.0" });
    expect(skills({ repo: "me/s", ref: "v1.0.0", auto_sync: true })).toThrow(/both ref and auto_sync/);
    expect(skills({ repo: "me/s" })).toThrow(/needs a ref/);
    expect(skills({ repo: "me/s", auto_sync: false })).toThrow(/needs a ref/);
    expect(skills({ repo: "../x", auto_sync: true })).toThrow(/owner\/name/);
    expect(skills({ repo: "me/s?x=1", auto_sync: true })).toThrow(/owner\/name/);
    expect(parseConfig(JSON.parse(fs.readFileSync("suites/authoring.json", "utf8"))).skills?.repo).toBe("jmajerus/authoring-skills");
  });

  it("serves a newer tag that passes the checks in the same poll, everywhere at once", async () => {
    const { poller, live, dir, leftovers } = started();
    const s = await poller.poll();
    expect(poller.skills?.version).toMatchObject({ ref: "v0.5.1", commit: "c051" });
    expect(s.skills?.version.ref).toBe("v0.5.1");
    expect(s.skills?.upstream?.latest_tag).toMatchObject({ name: "v0.5.1", ahead: 0 });
    expect(s.skills?.sync?.last_sync).toMatchObject({ from: "v0.5.0", to: "v0.5.1" });
    expect(fs.readlinkSync(path.join(dir, "current"))).toBe("v0.5.1");
    // The seed is kept beside it, so there's a tag to roll back to; nothing half-made is left.
    expect(live.tags()).toEqual(["v0.5.1", "v0.5.0"]);
    expect(leftovers()).toEqual([]);
    expect(fs.existsSync(path.join(dir, "v0.5.1/README.md"))).toBe(false);
    expect(skillIds(s)).toEqual([]);
    expect(healthStatus(poller, "/nonexistent").skills).toMatchObject({ ref: "v0.5.1", commit: "c051" });
    expect((await listSkills(poller)).source).toContain("v0.5.1");
    expect(skillsPage(s, "test", { now: Date.parse(s.polled_at) })).toMatch(/Auto-synced from GitHub tags: moved from v0.5.0 to v0.5.1 <span[^>]*>just now<\/span>\./);
  });

  it("holds back a tag that calls a tool no portal's list has, until something changes", async () => {
    const { w, poller, store, fetched, trees, live, leftovers } = started(suiteWith(undefined, []));
    await poller.poll();
    trees["v0.6.0"] = tree({ "a-mcp": ["one", "two"] });
    tagged(w, { "v0.5.0": "c050", "v0.5.1": "c051", "v0.6.0": "c060" });
    w.tick(61);
    let s = await poller.poll();
    expect(poller.skills?.version.ref).toBe("v0.5.1");
    expect(fetched).toEqual(["v0.5.1", "v0.6.0"]);
    expect(leftovers()).toEqual([]);
    expect(live.tags()).not.toContain("v0.6.0");
    const held = s.findings.find((f) => f.id === "skills:sync-blocked")!;
    expect(held).toMatchObject({ severity: "drift", fix: "test-ops-mcp (portals)" });
    expect(held.summary).toBe("Auto-sync is holding v0.6.0 back, still serving v0.5.1: no portal's list has a-mcp's two.");
    expect(skillsPage(s, "test")).toContain("v0.6.0 held back");

    // The hourly check finds the same commit, and nothing the checks rest on has changed: no download.
    w.tick(61);
    s = await poller.poll();
    expect(fetched).toHaveLength(2);
    expect(ids(s)).toContain("skills:sync-blocked");
    // Poll now tries again.
    await poller.pollByHand();
    expect(fetched).toHaveLength(3);
    expect(poller.skills?.version.ref).toBe("v0.5.1");

    // A deploy that adds the tool to a portal's list (any portal): the next poll takes the tag, without a hand.
    const { w: w2, poller: next } = world(loadActiveSkills("/nonexistent", live.dir), undefined, suiteWith(), undefined, { liveSkills: live, store });
    tagged(w2, { "v0.5.0": "c050", "v0.5.1": "c051", "v0.6.0": "c060" });
    expect(next.skills?.version.ref).toBe("v0.5.1");
    s = await next.poll();
    expect(next.skills?.version.ref).toBe("v0.6.0");
    expect(fetched).toHaveLength(4);
    expect(skillIds(s)).toEqual([]);
    expect(store.skills().blocked).toBeUndefined();
  });

  it("holds back a tag that calls a tool its service doesn't list", async () => {
    const { w, poller, trees, leftovers, dir } = started();
    trees["v0.5.1"] = tree({ "a-mcp": ["one", "nine"] });
    const s = await poller.poll();
    expect(poller.skills?.version.ref).toBe("v0.5.0");
    expect(fs.existsSync(path.join(dir, "current"))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(s.findings.find((f) => f.id === "skills:sync-blocked")).toMatchObject({
      fix: "me/a-mcp; or me/skills",
      summary: "Auto-sync is holding v0.5.1 back, still serving v0.5.0: a-mcp doesn't list nine.",
    });
    // A service that's down still counts with its last good listing.
    w.health = new Error("down");
    w.tools["http://a/mcp"] = new Error("down");
    expect((await poller.pollByHand()).findings.map((f) => f.id)).toContain("skills:sync-blocked");
    expect(poller.skills?.version.ref).toBe("v0.5.0");
  });

  it("refuses a tag with a link out of the tree, and leaves current alone", async () => {
    const { w, poller, trees, leftovers, live } = started();
    await poller.poll();
    trees["v0.5.2"] = tree(undefined, true);
    tagged(w, { "v0.5.0": "c050", "v0.5.1": "c051", "v0.5.2": "c052" });
    const s = await poller.pollByHand();
    expect(live.current()).toBe("v0.5.1");
    expect(poller.skills?.version.ref).toBe("v0.5.1");
    expect(leftovers()).toEqual([]);
    expect(live.tags()).toEqual(["v0.5.1", "v0.5.0"]);
    expect(s.findings.find((f) => f.id === "skills:sync-blocked")?.summary).toMatch(/holding v0\.5\.2 back, still serving v0\.5\.1: .*links outside the skills/);
  });

  it("rolls back on /admin, skips the tag rolled back from, and resumes on a newer tag or by hand", async () => {
    const { w, poller, trees, store, dir } = started();
    await poller.poll();
    const server = await serveHttp(poller, { host: "127.0.0.1", port: 0, stateDir: "/nonexistent", access: NO_TEAM });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (p: string, origin = base) => fetch(`${base}${p}`, { method: "POST", redirect: "manual", headers: { origin } });
    try {
      expect(await (await fetch(`${base}/admin`)).text()).toContain("Roll back skills to v0.5.0");
      expect((await post("/admin/skills/rollback", "http://elsewhere")).status).toBe(403);
      expect((await fetch(`${base}/admin/skills/rollback`)).status).toBe(405);

      const back = await post("/admin/skills/rollback");
      expect(back.status).toBe(303);
      expect(back.headers.get("location")).toBe("/admin");
      expect(poller.skills?.version.ref).toBe("v0.5.0");
      expect(fs.readlinkSync(path.join(dir, "current"))).toBe("v0.5.0");
      expect(store.skills()).toMatchObject({ skip_tag: "v0.5.1", last_sync: { from: "v0.5.1", to: "v0.5.0", rollback: true } });
      let s = poller.snapshot!;
      expect(s.findings.find((f) => f.id === "skills:sync-paused")?.summary).toBe("Auto-sync skipped v0.5.1 after rollback; resume on /admin or ship a newer tag.");
      const admin = await (await fetch(`${base}/admin`)).text();
      expect(admin).toContain("Resume auto-sync (v0.5.1)");
      expect(admin).not.toContain("Roll back skills to");
      expect(await (await fetch(`${base}/skills`)).text()).toContain("v0.5.1 skipped");
      // Polls keep it there.
      w.tick(61);
      expect((await poller.pollByHand()).skills?.version.ref).toBe("v0.5.0");

      // Resume: the tag is taken again (fetched afresh, over the copy kept).
      expect((await post("/admin/skills/resume")).status).toBe(303);
      expect(poller.skills?.version.ref).toBe("v0.5.1");
      expect(store.skills().skip_tag).toBeUndefined();
      expect(ids(poller.snapshot!)).not.toContain("skills:sync-paused");

      // Rolled back again, a newer tag ends the skip by itself.
      await post("/admin/skills/rollback");
      expect(poller.skills?.version.ref).toBe("v0.5.0");
      trees["v0.5.2"] = tree();
      tagged(w, { "v0.5.0": "c050", "v0.5.1": "c051", "v0.5.2": "c052" });
      w.tick(61);
      s = await poller.poll();
      expect(s.skills?.version.ref).toBe("v0.5.2");
      expect(store.skills().skip_tag).toBeUndefined();
      expect(skillIds(s)).toEqual([]);
    } finally {
      server.close();
    }
    // With nothing below it, there's no button and the route says so.
    const lone = world(loadSkills(seed("v0.5.0", "c050")), undefined, suiteWith(), undefined, { liveSkills: liveFolder({}).live });
    const loneServer = await serveHttp(lone.poller, { host: "127.0.0.1", port: 0, stateDir: "/nonexistent", access: NO_TEAM });
    const loneBase = `http://127.0.0.1:${(loneServer.address() as AddressInfo).port}`;
    try {
      const r = await fetch(`${loneBase}/admin/skills/rollback`, { method: "POST", headers: { origin: loneBase } });
      expect(r.status).toBe(409);
    } finally {
      loneServer.close();
    }
  });

  it("a second rollback keeps skipping the first tag rolled back from", async () => {
    const { w, poller, trees, store } = started();
    await poller.poll();
    trees["v0.5.2"] = tree();
    tagged(w, { "v0.5.0": "c050", "v0.5.1": "c051", "v0.5.2": "c052" });
    await poller.pollByHand();
    expect(poller.skills?.version.ref).toBe("v0.5.2");
    await poller.rollbackSkills();
    await poller.pollByHand();
    expect(poller.skills?.version.ref).toBe("v0.5.1");
    expect(store.skills().skip_tag).toBe("v0.5.2");
    // v0.5.1 is bad too: back to v0.5.0, and the poll after it (as the route runs) doesn't take v0.5.2 again.
    await poller.rollbackSkills();
    const s = await poller.pollByHand();
    expect(poller.skills?.version.ref).toBe("v0.5.0");
    expect(store.skills().skip_tag).toBe("v0.5.2");
    expect(ids(s)).toContain("skills:sync-paused");
  });

  it("starts on the later of the deploy's copy and the synced one, and a rollback outlasts a restart", async () => {
    const { poller, dir } = started();
    await poller.poll(); // dir: v0.5.0 (the seed, kept) and v0.5.1, current → v0.5.1
    const ref = (s: SkillSet | undefined) => s?.version.ref;
    expect(ref(loadActiveSkills(seed("v0.5.0", "c050"), dir))).toBe("v0.5.1");
    // A tie at the same commit: the seed, copied by this code (a copy synced by older code can lack a file it reads).
    expect(loadActiveSkills(seed("v0.5.1", "c051"), dir)?.dir).not.toBe(path.join(dir, "v0.5.1"));
    expect(loadActiveSkills(seed("v0.5.1", "c051"), dir)?.version).toMatchObject({ ref: "v0.5.1", commit: "c051" });
    // A tie where the tag has moved since the deploy: the synced copy.
    expect(loadActiveSkills(seed("v0.5.1", "c051-old"), dir)?.dir).toBe(path.join(dir, "v0.5.1"));
    // A tie with no commit to compare: the synced copy.
    expect(loadActiveSkills(seed("v0.5.1"), dir)?.dir).toBe(path.join(dir, "v0.5.1"));
    expect(ref(loadActiveSkills(seed("v0.6.0", "c060"), dir))).toBe("v0.6.0"); // a deploy carrying a later tag
    expect(ref(loadActiveSkills(seed("v0.5.0", "c050"), undefined))).toBe("v0.5.0");
    expect(ref(loadActiveSkills(seed("v0.5.0", "c050"), path.join(dir, "nothing-here")))).toBe("v0.5.0");
    // A synced copy that doesn't read back: the seed.
    fs.rmSync(path.join(dir, "v0.5.1/version.json"));
    expect(ref(loadActiveSkills(seed("v0.5.0", "c050"), dir))).toBe("v0.5.0");
    // Rolled back to v0.5.0 from v0.5.1: a seed at v0.5.1 doesn't undo it at the next start; one at v0.6.0 does.
    new LiveSkills(dir).point("v0.5.0");
    expect(ref(loadActiveSkills(seed("v0.5.1", "c051"), dir, "v0.5.1"))).toBe("v0.5.0");
    // Under the rollback pin, not even a tie at the same commit gives the seed: the synced copy stands.
    expect(loadActiveSkills(seed("v0.5.0", "c050"), dir, "v0.5.1")?.dir).toBe(path.join(dir, "v0.5.0"));
    expect(ref(loadActiveSkills(seed("v0.6.0", "c060"), dir, "v0.5.1"))).toBe("v0.6.0");
  });

  it("keeps the three latest synced tags and the one served", async () => {
    const { w, poller, trees, live } = started();
    for (const [i, tag] of ["v0.5.1", "v0.5.2", "v0.5.3", "v0.5.4"].entries()) {
      trees[tag] = tree();
      tagged(w, Object.fromEntries([["v0.5.0", "c050"], ...["v0.5.1", "v0.5.2", "v0.5.3", "v0.5.4"].slice(0, i + 1).map((t) => [t, `c${t.replaceAll(/\D/g, "")}`])]));
      w.tick(61);
      await poller.poll();
    }
    expect(poller.skills?.version.ref).toBe("v0.5.4");
    expect(live.tags()).toEqual(["v0.5.4", "v0.5.3", "v0.5.2"]);
  });

  it("tries a failed download again hourly, and says so only once it has lasted", async () => {
    const store = new Store();
    const live = new LiveSkills(fs.mkdtempSync(path.join(os.tmpdir(), "ops-live-")), { extract: async () => { throw new SyncError("GitHub: HTTP 502", "download"); } });
    const { w: w2, poller: p2 } = world(loadSkills(seed("v0.5.0", "c050")), undefined, suiteWith(), undefined, { liveSkills: live, store });
    tagged(w2, { "v0.5.0": "c050", "v0.5.1": "c051" });
    await p2.poll();
    expect(store.skills().failed).toMatchObject({ tag: "v0.5.1", error: "GitHub: HTTP 502" });
    expect(ids(p2.snapshot!)).not.toContain("skills:sync-failed");
    w2.tick(121);
    expect(ids(await p2.poll())).toContain("skills:sync-failed");
    expect(p2.skills?.version.ref).toBe("v0.5.0");
  });

  it("with a pinned ref, never syncs, and a newer tag is a finding to bump it", async () => {
    const { poller, fetched } = started(suiteWith({ repo: "me/skills", ref: "v0.5.0" }));
    const s = await poller.poll();
    expect(fetched).toEqual([]);
    expect(poller.skills?.version.ref).toBe("v0.5.0");
    expect(s.skills?.sync).toBeUndefined();
    expect(skillIds(s)).toEqual(["skills:newer-tag"]);
    expect(dashboardPage(s, "test", { admin: true })).not.toContain("/admin/skills/");
  });

  it("refuses a skill folder that is a link, and a tools-used.json of the wrong shape", async () => {
    const { w, poller, trees, live, leftovers } = started();
    await poller.poll();
    const linked = tree();
    fs.renameSync(path.join(linked, "survey"), path.join(path.dirname(linked), "survey-elsewhere"));
    fs.symlinkSync("../survey-elsewhere", path.join(linked, "survey"));
    const shapes: [string, unknown][] = [["v0.5.2", []], ["v0.5.3", {}], ["v0.5.4", { used: { "a-mcp": "one" } }], ["v0.5.5", { used: { "a-mcp": ["one"] }, mentioned: ["x"] }]];
    const cases: [string, string, RegExp][] = [["v0.5.6", linked, /links to a folder; a skill must be a folder of its own/]];
    for (const [tag, shape] of shapes) {
      const dir = tree();
      fs.writeFileSync(path.join(dir, "tools-used.json"), JSON.stringify(shape));
      cases.unshift([tag, dir, /tools-used\.json (must be|has no used section|used\.a-mcp must list|mentioned must be)/]);
    }
    const all: Record<string, string> = { "v0.5.0": "c050", "v0.5.1": "c051" };
    for (const [tag, dir, why] of cases.sort(([a], [b]) => a.localeCompare(b))) {
      trees[tag] = dir;
      all[tag] = `c${tag.replaceAll(/\D/g, "")}`;
      tagged(w, all);
      const s = await poller.pollByHand();
      expect(poller.skills?.version.ref).toBe("v0.5.1");
      expect(s.findings.find((f) => f.id === "skills:sync-blocked")?.summary).toMatch(why);
    }
    expect(live.current()).toBe("v0.5.1");
    expect(leftovers()).toEqual([]);
  });

  it("doesn't serve a new tag when the one it replaces can't be kept to roll back to", async () => {
    class NoRoom extends LiveSkills { protected override adopt(): void { throw new Error("ENOSPC: no space left on device"); } }
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ops-live-")), "skills");
    const live = new NoRoom(dir, { extract: async () => tree() });
    const store = new Store();
    const { w, poller } = world(loadSkills(seed("v0.5.0", "c050")), undefined, suiteWith(), undefined, { liveSkills: live, store });
    tagged(w, { "v0.5.0": "c050", "v0.5.1": "c051" });
    await poller.poll();
    expect(poller.skills?.version.ref).toBe("v0.5.0");
    expect(live.current()).toBeUndefined();
    expect(live.tags()).toEqual([]);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith("."))).toEqual([]);
    expect(store.skills().failed?.error).toBe("v0.5.0 can't be kept to roll back to: ENOSPC: no space left on device");
  });

  it("fetches GitHub's tarball, and refuses one with a link out of the tree", async () => {
    const tarOf = (dir: string) => {
      const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ops-tar-")), "t.tar.gz");
      execFileSync("tar", ["czf", out, "-C", path.dirname(dir), path.basename(dir)]);
      return fs.readFileSync(out);
    };
    const asked: string[] = [];
    const fetchOf = (body: Buffer) => (async (url: string | URL | Request) => { asked.push(String(url)); return new Response(new Uint8Array(body)); }) as typeof fetch;
    const liveDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ops-live-")), "skills");
    const got = await fetchAndMaterializeTag("me/skills", "v0.5.1", "c051", liveDir, { fetch: fetchOf(tarOf(tree())) });
    expect(asked).toEqual(["https://api.github.com/repos/me/skills/tarball/refs/tags/v0.5.1"]);
    expect(got.skills.version).toMatchObject({ repo: "me/skills", ref: "v0.5.1", commit: "c051" });
    expect(got.skills.skills.map((k) => k.name)).toEqual(["survey"]);
    expect(path.basename(got.dir)).toMatch(/^\.staging-v0\.5\.1-/);

    // A link to a file outside the repository's own folder (the tarball holds it beside that folder).
    const error = await fetchAndMaterializeTag("me/skills", "v0.5.2", "c052", liveDir, { fetch: fetchOf(tarOf(tree(undefined, true))) }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncError);
    expect((error as SyncError).kind).toBe("tree");
    expect(fs.readdirSync(liveDir).filter((n) => n.includes("v0.5.2"))).toEqual([]);
    // A download that fails is the network's fault, not the tag's: tried again later.
    const failing = (async () => new Response("no", { status: 502 })) as unknown as typeof fetch;
    expect(await fetchAndMaterializeTag("me/skills", "v0.5.3", "c053", liveDir, { fetch: failing }).catch((e: SyncError) => e.kind)).toBe("download");
  });
});

describe("tools the skills use, and the portals the suite config puts them in", () => {
  const OWN = ["status", "findings", "list_skills", "get_skill"];
  /** a-mcp's `one` in the skills' portal, `two` in ext, and `three` (when given) wherever `threeIn` says. */
  const suite = (threeIn?: "ext") => parseConfig({
    suite: "test",
    services: [{ name: "a-mcp", health: "http://a/health", mcp: "http://a/mcp", repo: "me/a-mcp" }],
    portals: {
      authoring: { skills: true, groups: { core: { "a-mcp": ["one"], "test-ops-mcp": OWN } } },
      ext: { groups: { more: { "a-mcp": threeIn ? ["two", "three"] : ["two"] } } },
    },
    skills: { repo: "me/skills", ref: "v1.0.0" }, guidance: [],
  });
  /** One skill whose SKILL.md names `tools`, and a plain one; tools-used.json as given. */
  const skills = (toolsUsed: unknown, tools = ["one", "two"]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-ext-"));
    for (const [name, names] of [["gather", tools], ["plain", ["one"]]] as const) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} things. Use when.\n---\n\nCall ${names.map((t) => `\`${t}\``).join(", ")}.\n`);
    }
    fs.writeFileSync(path.join(dir, "version.json"), JSON.stringify({ repo: "me/skills", ref: "v1.0.0", commit: "0123456" }));
    fs.writeFileSync(path.join(dir, "tools-used.json"), JSON.stringify(toolsUsed));
    return loadSkills(dir)!;
  };
  const polled = async (set: SkillSet, config = suite(), tools = ["one", "two"]) => {
    const { w, poller } = world(set, undefined, config);
    w.tools["http://a/mcp"] = tools;
    return { poller, s: await poller.poll() };
  };
  const skillish = (s: { findings: { id: string }[] }) => ids(s).filter((id) => /^(skills|portal-list|tools):/.test(id));

  it("a used tool in either portal: no finding, passes the gate, and the skill says which other portal it needs", async () => {
    const set = skills({ used: { "a-mcp": ["one", "two"] } });
    expect(set.toolsUsed).toEqual({ "a-mcp": ["one", "two"] });
    const { poller, s } = await polled(set);
    expect(skillish(s)).toEqual([]);
    expect(gateProblems(suite(), s.services, set)).toEqual([]);
    expect(s.skills?.tools_checked).toBe(2);
    expect(s.skills?.list.find((k) => k.name === "gather")).toMatchObject({ services: ["a-mcp"], extra_portals: ["ext"] });
    expect(s.skills?.list.find((k) => k.name === "plain")?.extra_portals).toBeUndefined();
    expect(skillsPage(s, "test")).toContain("+ ext</span>");

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([createServer(poller).connect(a), client.connect(b)]);
    const listed = JSON.parse((await client.callTool({ name: "list_skills", arguments: {} }) as { content: { text: string }[] }).content[0].text);
    await client.close();
    expect(listed.skills.map((k: { name: string; extra_portals?: string[] }) => [k.name, k.extra_portals])).toEqual([["gather", ["ext"]], ["plain", undefined]]);
  });

  it("the portal a skill needs follows the suite config: a tool moved between portals needs no new skills tag", async () => {
    const set = skills({ used: { "a-mcp": ["one", "two"] } });
    const moved = parseConfig({
      suite: "test", services: [{ name: "a-mcp", health: "http://a/health", mcp: "http://a/mcp", repo: "me/a-mcp" }], skills: { repo: "me/skills", ref: "v1.0.0" }, guidance: [],
      portals: { authoring: { skills: true, groups: { core: { "a-mcp": ["one", "two"], "test-ops-mcp": OWN } } }, ext: { groups: { more: { "a-mcp": ["three"] } } } },
    });
    const { s } = await polled(set, moved, ["one", "two", "three"]);
    expect(skillish(s)).toEqual([]);
    expect(s.skills?.list.every((k) => !k.extra_portals)).toBe(true);
  });

  it("a used tool no portal has: a finding and a held-back tag, until a portal's list has it", async () => {
    const set = skills({ used: { "a-mcp": ["one", "three"] } }, ["one", "three"]);
    const { s } = await polled(set, suite(), ["one", "two", "three"]);
    expect(s.findings.find((f) => f.id === "portal-list:skill:a-mcp:three")).toMatchObject({
      severity: "drift", fix: "test-ops-mcp (portals); or me/skills, if the skills shouldn't need it",
      summary: "The skills call a-mcp's three, which no portal's list has, so no session can reach it.",
    });
    expect(ids(s).filter((id) => id.startsWith("portal-list:skill"))).toEqual(["portal-list:skill:a-mcp:three"]);
    expect(gateProblems(suite(), s.services, set)).toEqual([{ reason: "no portal's list has a-mcp's three", fix: "test-ops-mcp (portals)" }]);
    // Added to ext, not the skills' portal: the gate looks again (its basis moved), and passes.
    expect(gateBasis(suite("ext"), s.services)).not.toBe(gateBasis(suite(), s.services));
    expect(gateProblems(suite("ext"), s.services, set)).toEqual([]);
    expect(skillish((await polled(set, suite("ext"), ["one", "two", "three"])).s)).toEqual([]);
  });

  it("a used tool its service drops is a broken skill, and holds a tag back", async () => {
    const set = skills({ used: { "a-mcp": ["one", "two", "nine"] } }, ["one", "two", "nine"]);
    const { s } = await polled(set);
    expect(s.findings.find((f) => f.id === "skills:missing:a-mcp:nine")).toMatchObject({ severity: "fail", summary: "a-mcp no longer lists nine, which the skills call." });
    expect(s.skills?.list.find((k) => k.name === "gather")?.missing).toEqual(["a-mcp nine"]);
    expect(gateProblems(suite(), s.services, set).map((p) => p.reason)).toContain("a-mcp doesn't list nine");
    const unknown = skills({ used: { "a-mcp": ["one"], "z-mcp": ["zed"] } }, ["one", "zed"]);
    expect(ids((await polled(unknown)).s)).toContain("skills:service:z-mcp");
    expect(gateProblems(suite(), s.services, unknown).map((p) => p.reason)).toContain("it calls tools on z-mcp, which isn't a service in the test suite");
  });

  it("a used tool a skill names is watched, not unwatched", async () => {
    expect(ids((await polled(skills({ used: { "a-mcp": ["one", "two"] } }))).s)).not.toContain("skills:unwatched:a-mcp:two");
    // Without it, the same skill's `two` is a tool nothing watches.
    expect(ids((await polled(skills({ used: { "a-mcp": ["one"] } }))).s)).toContain("skills:unwatched:a-mcp:two");
  });

  it("the tools page says ✓ or mentioned; the service page adds each tool's portal", async () => {
    const set = skills({ used: { "a-mcp": ["one", "two"] }, mentioned: { "a-mcp": ["three"] } }, ["one", "two", "three"]);
    const { s } = await polled(set, suite("ext"), ["one", "two", "three", "four"]);
    const used = `<span title="called by the skills">✓</span>`;
    const mentioned = `<span title="named in the skills' text, not called">mentioned</span>`;
    const tools = toolsPage(s, "test", suite("ext").portals, toolUsageMap(set));
    for (const [tool, cell] of [["one", used], ["two", used], ["three", mentioned]]) expect(tools).toContain(`<code>${tool}</code></td><td>${cell}</td>`);
    expect(tools).toContain(`<code>four</code></td><td></td>`);
    expect(tools).not.toMatch(/>(core|extended)<\/span>/);
    let page = servicePage(s, "a-mcp", toolUsageMap(set)["a-mcp"], Date.now(), false, suite("ext").portals)!;
    expect(page).toContain(`<th>Tool</th><th title="the portal the suite config puts it in">Portal</th><th title="whether the skills call or mention this tool">Skills</th>`);
    const portal = (name: string, group: string) => `<td><a href="/tools#${name}%2F${group}" title="${group}">${name}</a></td>`;
    for (const [tool, where, cell] of [["one", portal("authoring", "core"), used], ["two", portal("ext", "more"), used], ["three", portal("ext", "more"), mentioned], ["four", "<td></td>", ""]]) {
      expect(page).toContain(`<code>${tool}</code></td>${where}<td>${cell}</td>`);
    }
    // Without portals, no Portal column.
    expect(servicePage(s, "a-mcp", toolUsageMap(set)["a-mcp"])).not.toContain(">Portal</th>");
    // Gone from the service: a called tool is broken, a mentioned one only out of date; a list that still has it says where.
    const { s: after } = await polled(set, suite("ext"), ["one"]);
    page = servicePage(after, "a-mcp", toolUsageMap(set)["a-mcp"], Date.now(), false, suite("ext").portals)!;
    expect(page).toContain(`<code>two</code></td>${portal("ext", "more")}<td>${pillHtml("down", "used, not listed")}</td>`);
    expect(page).toContain(`<code>three</code></td>${portal("ext", "more")}<td>${pillHtml("stale", "mentioned, not listed")}</td>`);
  });

  it("links a tool to its own portal's group when two portals have a group of the same name", async () => {
    const config = parseConfig({
      suite: "test", services: [{ name: "a-mcp", health: "http://a/health", mcp: "http://a/mcp", repo: "me/a-mcp" }], guidance: [],
      portals: { authoring: { skills: true, groups: { reading: { "a-mcp": ["one"], "test-ops-mcp": OWN } } }, ext: { groups: { reading: { "a-mcp": ["two"] } } } },
    });
    const { w, poller } = world(undefined, undefined, config);
    w.tools["http://a/mcp"] = ["one", "two"];
    const s = await poller.poll();
    const tools = toolsPage(s, "test", config.portals);
    for (const id of ["authoring/reading", "ext/reading"]) {
      expect(tools.split(`<h3 id="${id}">`)).toHaveLength(2);
      expect(tools).toContain(`<a href="#${encodeURIComponent(id)}">reading</a>`);
    }
    const page = servicePage(s, "a-mcp", {}, Date.now(), false, config.portals)!;
    expect(page).toContain(`<code>one</code></td><td><a href="/tools#authoring%2Freading" title="reading">authoring</a></td>`);
    expect(page).toContain(`<code>two</code></td><td><a href="/tools#ext%2Freading" title="reading">ext</a></td>`);
  });

  it("checks the file's shape", () => {
    const file = { used: { "a-mcp": ["one", "two"] }, mentioned: { "a-mcp": ["three"] } };
    expect(toolsUsedError(file)).toBeUndefined();
    expect(toolsUsedError({ used: { "a-mcp": ["one"] } })).toBeUndefined();
    expect(toolsUsedError([])).toMatch(/^must be/);
    // A file in an old shape reads as no list, not an empty one that every check would pass.
    expect(toolSections({ core: { "a-mcp": ["one"] } })).toBeUndefined();
    expect(skills({ core: { "a-mcp": ["one"] } }).toolsUsed).toBeUndefined();
    expect(toolsUsedError({ mentioned: { "a-mcp": ["three"] } })).toBe("has no used section");
    expect(toolsUsedError({ used: {} })).toBe("names no service in used");
    expect(toolsUsedError({ used: ["one"] })).toBe("used must be { service: [tool, ...] }");
    expect(toolsUsedError({ used: { "a-mcp": "one" } })).toBe("used.a-mcp must list tool names");
    expect(toolsUsedError({ used: { "a-mcp": ["one", "one"] } })).toBe("has a-mcp's one twice (in used)");
    expect(toolsUsedError({ ...file, mentioned: { "a-mcp": ["two"] } })).toBe("has a-mcp's two twice (used and mentioned)");
    // The shapes before used and mentioned are refused.
    expect(toolsUsedError({ core: { "a-mcp": ["one"] } })).toBe('has "core": its sections are used and mentioned');
    expect(toolsUsedError({ ...file, extended: { "b-mcp": ["four"] } })).toBe('has "extended": its sections are used and mentioned');
    expect(toolsUsedError({ "a-mcp": ["one"], named_only: { "a-mcp": ["three"] } })).toBe('has "a-mcp": its sections are used and mentioned');
  });

});

describe("the workarounds the skills carry (tool debt)", () => {
  /** A quote miss: harms the piece, issue filed. */
  const miss = {
    id: "retry-by-other-key", service: "a-mcp", tools: ["one"], problem: "one finds nothing by some keys.", workaround: "Retry with the other key.",
    wanted: "one takes any key.", cost: ["extra-call", "silent-miss"], in: ["shared/library.md", "survey/SKILL.md"], issue: "https://github.com/me/a-mcp/issues/7",
  };
  /** A confusing id: judgment only, no issue. */
  const ids2 = { id: "two-ids", service: "a-mcp", tools: ["two"], problem: "Two numbers look alike.", workaround: "Read the top one.", wanted: "Name them apart.", cost: ["judgment"], in: ["shared/library.md"] };
  const withWorkarounds = (list: unknown[]) => {
    const dir = skillsDir({ used: { "a-mcp": ["one"] }, mentioned: { "a-mcp": ["two"] } });
    fs.writeFileSync(path.join(dir, "workarounds.json"), JSON.stringify({ workarounds: list }));
    return loadSkills(dir)!;
  };
  const debt = (s: { findings: { id: string }[] }) => ids(s).filter((id) => id.startsWith("workarounds:"));

  it("checks the file's shape", async () => {
    const { workaroundsError } = await import("../src/skill-tree.mjs");
    expect(workaroundsError({ workarounds: [miss, ids2] })).toBeUndefined();
    expect(workaroundsError({ workarounds: [] })).toBeUndefined();
    expect(workaroundsError([])).toMatch(/^must be/);
    expect(workaroundsError({ workarounds: [miss], more: 1 })).toBe('has "more" beside workarounds');
    expect(workaroundsError({ workarounds: [miss, miss] })).toBe("has the id retry-by-other-key twice");
    expect(workaroundsError({ workarounds: [{ ...miss, id: "Not Kebab" }] })).toBe("workarounds[0] needs a kebab-case id");
    expect(workaroundsError({ workarounds: [{ ...miss, tools: [] }] })).toBe("retry-by-other-key's tools must list tool names");
    expect(workaroundsError({ workarounds: [{ ...miss, wanted: " " }] })).toBe("retry-by-other-key needs wanted");
    expect(workaroundsError({ workarounds: [{ ...miss, cost: ["slow"] }] })).toMatch(/^retry-by-other-key's cost has "slow": the kinds are silent-miss, degraded/);
    expect(workaroundsError({ workarounds: [{ ...miss, cost: [] }] })).toMatch(/cost must list/);
    expect(workaroundsError({ workarounds: [{ ...miss, in: "shared/library.md" }] })).toBe("retry-by-other-key's in must list the files that carry it");
    expect(workaroundsError({ workarounds: [{ ...miss, issue: "https://example.com/7" }] })).toBe("retry-by-other-key's issue must be a GitHub issue's URL");
    expect(workaroundsError({ workarounds: [{ ...miss, note: "x" }] })).toMatch(/^retry-by-other-key has "note": its fields are/);
  });

  it("is copied with the skills when well formed; a malformed one stops the copy, and none is fine", () => {
    const source = skillsDir();
    expect(() => copySkillTree(source, fs.mkdtempSync(path.join(os.tmpdir(), "ops-copy-")))).not.toThrow();
    fs.writeFileSync(path.join(source, "workarounds.json"), JSON.stringify({ workarounds: [miss] }));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "ops-copy-"));
    copySkillTree(source, out);
    expect(JSON.parse(fs.readFileSync(path.join(out, "workarounds.json"), "utf8")).workarounds[0].id).toBe("retry-by-other-key");
    fs.writeFileSync(path.join(source, "workarounds.json"), JSON.stringify({ workarounds: [{ ...miss, cost: ["slow"] }] }));
    expect(() => copySkillTree(source, fs.mkdtempSync(path.join(os.tmpdir(), "ops-copy-")))).toThrow(/^workarounds\.json retry-by-other-key's cost has "slow"/);
  });

  it("loads worst first, and is listed without findings while the tools are there and the issues open", async () => {
    const set = withWorkarounds([ids2, miss]);
    expect(set.workarounds?.map((w) => w.id)).toEqual(["retry-by-other-key", "two-ids"]);
    const { w, poller } = world(set);
    w.github["/repos/me/a-mcp/issues/7"] = { state: "open" };
    const s = await poller.poll();
    expect(debt(s)).toEqual([]);
    expect(s.skills?.workarounds?.map((x) => [x.id, x.issue_state])).toEqual([["retry-by-other-key", "open"], ["two-ids", undefined]]);
    expect(statusOf(s).services.find((v) => v.name === "a-mcp")).toMatchObject({ workarounds: 2 });
    expect(statusOf(s).services.find((v) => v.name === "b-mcp")).not.toHaveProperty("workarounds");
  });

  it("says when a tool it names is gone, when its issue is closed, and when one that harms the piece has no issue", async () => {
    const { w, poller } = world(withWorkarounds([{ ...miss, issue: undefined }, { ...ids2, id: "elsewhere", service: "z-mcp" }]));
    let s = await poller.poll();
    expect(s.findings.filter((f) => f.id.startsWith("workarounds:")).map((f) => [f.id, f.fix])).toEqual([
      ["workarounds:no-issue:retry-by-other-key", "me/a-mcp"],
      ["workarounds:tool-gone:elsewhere", "me/skills"],
    ]);
    expect(s.findings.find((f) => f.id === "workarounds:no-issue:retry-by-other-key")!.summary).toBe(
      "The skills work around a-mcp's one, in a way that can leave the finished piece wrong, and no issue asks for the fix: one takes any key.");

    // A service run from a fork, with no repository of its own: the issue goes to the fork.
    const forked = world(withWorkarounds([{ ...miss, id: "forked", service: "b-mcp", tools: ["three"], issue: undefined }]));
    expect((await forked.poller.poll()).findings.find((f) => f.id === "workarounds:no-issue:forked")?.fix).toBe("me/b");
    // One with a repository and a fork runs the fork: the issue still goes there.
    const both = parseConfig({ ...JSON.parse(JSON.stringify(config)), services: JSON.parse(JSON.stringify(config.services)).map((v: { name: string }) => v.name === "b-mcp" ? { ...v, repo: "up/b" } : v) });
    const upstreamToo = world(withWorkarounds([{ ...miss, id: "forked", service: "b-mcp", tools: ["three"], issue: undefined }]), undefined, both);
    expect((await upstreamToo.poller.poll()).findings.find((f) => f.id === "workarounds:no-issue:forked")?.fix).toBe("me/b");

    // Filed, then closed: the skills can drop it. Read hourly, or at once by hand.
    const second = world(withWorkarounds([miss]));
    second.w.github["/repos/me/a-mcp/issues/7"] = { state: "open" };
    expect(debt(await second.poller.poll())).toEqual([]);
    second.w.github["/repos/me/a-mcp/issues/7"] = { state: "closed" };
    second.w.tick(5);
    expect(debt(await second.poller.poll())).toEqual([]);
    s = await second.poller.pollByHand();
    expect(s.findings.find((f) => f.id === "workarounds:issue-closed:retry-by-other-key")).toMatchObject({
      severity: "drift", fix: "me/skills", link: miss.issue,
      summary: "The issue behind the skills' workaround retry-by-other-key is closed: if a-mcp now does what's wanted, drop the workaround from its 2 files and its entry.",
    });
    expect(s.skills?.workarounds?.[0]).toMatchObject({ issue_state: "closed", issue_state_reason: null });
    // Why it was closed says what to do: completed reads as above; not planned and duplicate each say their own.
    const closedAs = async (state_reason: string) => {
      second.w.github["/repos/me/a-mcp/issues/7"] = { state: "closed", state_reason };
      const t = await second.poller.pollByHand();
      return { row: t.skills?.workarounds?.[0], summary: t.findings.find((f) => f.id === "workarounds:issue-closed:retry-by-other-key")?.summary };
    };
    expect((await closedAs("completed")).summary).toMatch(/is closed: if a-mcp now does what's wanted, drop the workaround/);
    const notPlanned = await closedAs("not_planned");
    expect(notPlanned.row).toMatchObject({ issue_state: "closed", issue_state_reason: "not_planned" });
    expect(notPlanned.summary).toBe("The issue behind the skills' workaround retry-by-other-key was closed as not planned: decide whether to drop the entry as an accepted limitation or file a new issue.");
    expect((await closedAs("duplicate")).summary).toBe("The issue behind the skills' workaround retry-by-other-key was closed as a duplicate: point its issue URL at the open superseding issue.");
    // A read that fails keeps the last state, and why.
    second.w.github["/repos/me/a-mcp/issues/7"] = new Error("GitHub: HTTP 502");
    s = await second.poller.pollByHand();
    expect(debt(s)).toContain("workarounds:issue-closed:retry-by-other-key");
    expect(s.skills?.workarounds?.[0]).toMatchObject({ issue_state: "closed", issue_state_reason: "duplicate" });

    // The service drops the tool.
    w.tools["http://a/mcp"] = ["two"];
    w.tick(61);
    expect(debt(await poller.pollByHand())).toContain("workarounds:tool-gone:retry-by-other-key");
  });

  it("shows on the service page, the tools page, and the overview, without changing how a service stands", async () => {
    const portals = { authoring: { skills: true, groups: { core: { "a-mcp": ["one", "two"], "b-mcp": ["three"], "test-ops-mcp": ["status", "findings", "list_skills", "get_skill"] } } } };
    const suite = parseConfig({ ...JSON.parse(JSON.stringify(config)), portals: Object.fromEntries(Object.entries(portals)) });
    const { w, poller } = world(withWorkarounds([ids2, miss]), undefined, suite);
    w.github["/repos/me/a-mcp/issues/7"] = { state: "open" };
    const s = await poller.poll();
    const page = servicePage(s, "a-mcp", toolUsageMap(poller.skills)["a-mcp"], Date.now(), false, suite.portals)!;
    expect(page).toContain(`<h2 id="workarounds">Workarounds <span class="s">2, carried by the skills</span></h2>`);
    // Worst first, with its costs, its spread, and its issue.
    expect(page.indexOf(`id="workaround-retry-by-other-key"`)).toBeLessThan(page.indexOf(`id="workaround-two-ids"`));
    expect(page).toContain(`<span class="pill stale" title="an agent that skips the workaround gets a wrong or empty answer, and nothing says so: the finished piece suffers"><span class="dot"></span>silent-miss</span>`);
    expect(page).toContain(`<span class="pill" title="every run makes calls a correct tool would make unnecessary">extra-call</span>`);
    expect(page).toContain(`in 2 skill files</span> · <a href="https://github.com/me/a-mcp/issues/7">issue 7</a> <span class="s">open</span>`);
    expect(page).toContain(`in 1 skill file</span> · <span class="s">no issue filed</span>`);
    expect(page).toContain(`<code>one</code> <a class="s" href="#workaround-retry-by-other-key" title="the skills work around it: one finds nothing by some keys.">workaround</a></td>`);
    expect(servicePage(s, "b-mcp")).not.toContain(`id="workarounds"`);
    // A tool the skills use that its service no longer lists keeps its mark.
    const dropped = { ...s, services: s.services.map((v) => v.name === "a-mcp" ? { ...v, tools: { ...v.tools!, names: ["two"] } } : v) };
    expect(servicePage(dropped, "a-mcp", { one: "used" })).toContain(`<code>one</code> <a class="s" href="#workaround-retry-by-other-key"`);

    const tools = toolsPage(s, "test", suite.portals, toolUsageMap(poller.skills));
    expect(tools).toContain(`<code>two</code> <a class="s" href="/services/a-mcp#workaround-two-ids"`);
    expect(tools).toContain(`<strong>2</strong><span class="s">workarounds in the skills, 1 that can harm the piece</span>`);
    // With no portals in the config, the page still counts and marks them.
    const unsorted = toolsPage(s, "test", [], toolUsageMap(poller.skills));
    expect(unsorted).toContain(`<code>two</code> <a class="s" href="/services/a-mcp#workaround-two-ids"`);
    expect(unsorted).toContain(`<strong>2</strong><span class="s">workarounds in the skills, 1 that can harm the piece</span>`);

    const home = dashboardPage(s, "test", { now: w.now.getTime() });
    expect(home).toContain(`<a class="s" href="/services/a-mcp#workarounds">2 workarounds</a>`);
    expect(home).not.toContain("b-mcp#workarounds");
    // A closed issue: the fix shipped, the skills haven't dropped it yet. The list says so, not just the service page.
    const closed = (state: Record<string, "open" | "closed" | undefined>) => ({ ...s, skills: { ...s.skills!, workarounds: s.skills!.workarounds!.map((x) => ({ ...x, issue_state: state[x.id] })) } });
    expect(dashboardPage(closed({ "retry-by-other-key": "closed" }), "test", { now: w.now.getTime() }))
      .toContain(`<a class="s" href="/services/a-mcp#workarounds">2 workarounds, 1 ready to drop</a>`);
    expect(dashboardPage(closed({ "retry-by-other-key": "closed", "two-ids": "closed" }), "test", { now: w.now.getTime() }))
      .toContain(`<a class="s" href="/services/a-mcp#workarounds">2 workarounds, all ready to drop</a>`);
    const one = (issue_state_reason?: string | null) => ({ ...s, skills: { ...s.skills!, workarounds: [{ ...s.skills!.workarounds!.find((x) => x.id === "retry-by-other-key")!, issue_state: "closed" as const, ...(issue_state_reason !== undefined ? { issue_state_reason } : {}) }] } });
    const listLine = (snap: typeof s) => dashboardPage(snap, "test", { now: w.now.getTime() });
    expect(listLine(one())).toContain(`<a class="s" href="/services/a-mcp#workarounds">1 workaround, issue closed, ready to drop</a>`);
    expect(listLine(one("completed"))).toContain(`<a class="s" href="/services/a-mcp#workarounds">1 workaround, issue closed, ready to drop</a>`);
    // Closed without the fix: a decision or a new link, not a removal. The list and the service page say which.
    expect(listLine(one("not_planned"))).toContain(`<a class="s" href="/services/a-mcp#workarounds">1 workaround, issue closed as not planned</a>`);
    expect(servicePage(one("not_planned"), "a-mcp")).toContain(`<a href="https://github.com/me/a-mcp/issues/7">issue 7</a> <span class="s">closed (not planned)</span>`);
    expect(servicePage(one("duplicate"), "a-mcp")).toContain(`<span class="s">closed (duplicate)</span>`);
    expect(servicePage(one("completed"), "a-mcp")).toContain(`<a href="https://github.com/me/a-mcp/issues/7">issue 7</a> <span class="s">closed</span>`);
    const mixed = { ...s, skills: { ...s.skills!, workarounds: s.skills!.workarounds!.map((x) => ({ ...x, issue_state: "closed" as const, issue_state_reason: x.id === "two-ids" ? "duplicate" : "completed" })) } };
    expect(listLine(mixed)).toContain(`<a class="s" href="/services/a-mcp#workarounds">2 workarounds, 1 ready to drop, 1 closed as duplicate</a>`);
  });

  it("the findings tool lists them by service when asked", async () => {
    const { w, poller } = world(withWorkarounds([miss]));
    w.github["/repos/me/a-mcp/issues/7"] = { state: "open" };
    await poller.poll();
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([createServer(poller).connect(a), client.connect(b)]);
    const call = async (args: Record<string, unknown>) => JSON.parse((await client.callTool({ name: "findings", arguments: args }) as { content: { text: string }[] }).content[0].text);
    expect(await call({})).not.toHaveProperty("workarounds");
    const listed = await call({ workarounds: true });
    await client.close();
    expect(listed.workarounds).toEqual({ "a-mcp": [expect.objectContaining({ id: "retry-by-other-key", issue_state: "open", cost: ["extra-call", "silent-miss"] })] });
  });
});
