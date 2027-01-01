import fs from "node:fs";
import path from "node:path";
import { type SuiteConfig, loadConfig, mergeToolGroups } from "./config.js";
import { statusOf } from "./mcp.js";
import { Poller } from "./poller.js";
import { readHealth } from "./probes.js";
import { publicPort } from "./public-port.js";
import { serveHttp, servePublic, serveStdio } from "./server.js";
import { type PortalPlan, applyPortals, planPortals, syncServers } from "./portal-apply.js";
import { type CloudflareGet, cloudflareGet, cloudflarePost, cloudflarePut } from "./portals.js";
import { loadSkills } from "./skills.js";
import { LiveSkills, loadActiveSkills } from "./skills-sync.js";
import { gatusConfig } from "./uptime.js";
import { Store } from "./store.js";

/**
 *   ops serve      The dashboard at /, MCP over HTTP at /mcp, and /health (OPS_HOST, OPS_PORT), polling the suite
 *                  in OPS_SUITE every OPS_POLL_SECONDS (60) and keeping "since" times in OPS_STATE. Serves the
 *                  skills in OPS_SKILLS (./skills), if this release carries any; with skills.auto_sync, the
 *                  later of those and the tags it syncs into OPS_SKILLS_LIVE (skills/ beside OPS_STATE).
 *   ops status     Polls once and prints what the status tool answers, then the findings. Keeps nothing.
 *   ops stdio      MCP over stdio, for local clients and tests.
 *   ops portals    Reads each portal from Cloudflare and prints what it exposes against its list in the suite
 *                  config. Reads only. --raw prints Cloudflare's answers as they came.
 *   ops uptime [file]   Gatus's checks for the suite, from the suite config: printed, or written to file.
 *                       npm run uptime:install (tools/uptime.mjs) puts them on the Gatus host.
 *   ops portals plan    What apply would change in each portal, tool by tool. Reads only.
 *   ops portals apply   With CLOUDFLARE_PORTALS_WRITE_TOKEN (MCP Portals Edit): has Cloudflare sync each suite
 *                       server the lists name, sets each portal to its list, checks it again, and has the deployed
 *                       server poll now (self.health's /api/poll) so its pages show the result. The write token
 *                       stays on the machine it's run from: never deployed. npm run deploy runs it when the
 *                       portal lists changed.
 *
 * With CLOUDFLARE_ACCOUNT_ID and a read-only CLOUDFLARE_PORTALS_TOKEN set, serve and status read the portals too.
 */

const stateFile = () => process.env.OPS_STATE ?? "data/state.json";
/** The skills this release carries (OPS_SKILLS, ./skills): put there by `npm run skills`, or by the deploy. */
const seedDir = () => process.env.OPS_SKILLS ?? "skills";
const skills = () => loadSkills(seedDir());
/** With skills.auto_sync, the tags synced at run time (OPS_SKILLS_LIVE, beside the state file). */
const liveDir = () => process.env.OPS_SKILLS_LIVE ?? path.join(path.dirname(stateFile()), "skills");

/** What this server's own deploy recorded, from deployed.json beside the state file: read each poll. */
const deployed = () => () => {
  try { return readHealth({ deployed: JSON.parse(fs.readFileSync(path.join(path.dirname(stateFile()), "deployed.json"), "utf8")) }, "").deployed; } catch { return undefined; }
};

/** Cloudflare's API with the read-only portals token, when both settings are there. */
const cloudflare = (): CloudflareGet | undefined => {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID?.trim(), token = process.env.CLOUDFLARE_PORTALS_TOKEN?.trim();
  return account && token ? cloudflareGet(account, token) : undefined;
};

/** Each portal as Cloudflare has it, against its list: what it should add or turn off, by service. */
async function portals(raw: boolean) {
  const config: SuiteConfig = loadConfig();
  const get = cloudflare();
  if (!get) throw new Error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_PORTALS_TOKEN (read-only: Account: MCP Portals Read) in .env.");
  if (raw) {
    const servers = await get("/access/ai-controls/mcp/servers");
    const list = await get("/access/ai-controls/mcp/portals");
    const detail = Array.isArray(list) ? await Promise.all(list.map((p) => get(`/access/ai-controls/mcp/portals/${encodeURIComponent((p as { id: string }).id)}`))) : [];
    return console.log(JSON.stringify({ servers, portals: list, detail }, null, 2));
  }
  if (!config.portals) throw new Error("The suite config has no portals.");
  const snapshot = await new Poller(config, new Store(), { skills: skills(), cloudflare: get }).poll();
  for (const row of snapshot.portals ?? []) {
    const groups = Object.entries(row.groups).map(([g, n]) => `${n} ${g}`).join(", ");
    console.log(`\n${row.name}${row.skills ? " (the skills' portal)" : ""}: ${row.hostname ?? "no hostname yet"} — ${groups}${row.found === false ? " — NOT FOUND in Cloudflare" : ""}`);
    const mine = snapshot.findings.filter((f) => f.id.startsWith("portal:") && f.id.split(":")[2] === row.name);
    for (const f of mine) console.log(`  ${f.summary}`);
    if (row.found && !mine.length) console.log("  Matches its list.");
  }
  const rest = snapshot.findings.filter((f) => /^(source:portals|portal:stale|portal-list|tools:unsorted)/.test(f.id));
  if (rest.length) console.log(`\n${rest.map((f) => f.summary + (f.detail ? ` (${f.detail})` : "")).join("\n")}`);
  const sorted = config.portals.map((p) => Object.values(mergeToolGroups(p.groups)).flat().length).reduce((a, b) => a + b, 0);
  console.log(`\n${sorted} of ${snapshot.tools_total} tools sorted into ${config.portals.length} portals.`);
}

const names = (tools: string[]) => tools.join(", ");

/** One portal's plan, as lines to read before applying it. */
function describe(plan: PortalPlan): string[] {
  const head = `${plan.name} (${plan.hostname})`;
  if (!plan.id) return [`${head}: NOT FOUND in Cloudflare: create a portal with this hostname first.`];
  const lines = [`${head}: ${plan.changed ? `${plan.changes.length} server${plan.changes.length === 1 ? "" : "s"} to change` : "matches its list"}`];
  for (const c of plan.changes) {
    const what = c.link === "add" ? "+ link" : c.link === "remove" ? "- unlink" : "  ";
    lines.push(`  ${what} ${c.service} (${c.server_id})`);
    if (c.show.length) lines.push(`      show ${c.show.length}: ${names(c.show)}`);
    if (c.hide.length) lines.push(`      hide ${c.hide.length}: ${names(c.hide)}`);
    if (c.unsynced.length) lines.push(`      not synced by Cloudflare yet, shown once it is: ${names(c.unsynced)}`);
  }
  if (plan.changed && !plan.changes.length) lines.push("  The same tools, set as an allowlist: a tool a server adds later stays hidden until a list takes it.");
  for (const service of plan.no_server) lines.push(`  ! ${service} has no Cloudflare server: add it under MCP servers in the dashboard, then plan again.`);
  return lines;
}

/** Plans each portal, and with apply, syncs the servers first, sets the portals, checks them, and has ops poll. */
async function portalsPlan(apply: boolean) {
  const config: SuiteConfig = loadConfig();
  if (!config.portals) throw new Error("The suite config has no portals.");
  const account = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const token = (apply ? process.env.CLOUDFLARE_PORTALS_WRITE_TOKEN : process.env.CLOUDFLARE_PORTALS_WRITE_TOKEN ?? process.env.CLOUDFLARE_PORTALS_TOKEN)?.trim();
  if (!account || !token) throw new Error(apply
    ? "Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_PORTALS_WRITE_TOKEN (Account: MCP Portals Edit) in .env."
    : "Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_PORTALS_TOKEN (Account: MCP Portals Read) in .env.");
  const services = [...config.services, { name: `${config.suite}-ops-mcp`, ...(config.self?.portal_server ? { portal_server: config.self.portal_server } : {}) }];
  const get = cloudflareGet(account, token);

  if (apply) {
    console.log("Syncing each server the lists name, so Cloudflare has its tools as they are now:");
    for (const s of await syncServers(config.portals, services, get, cloudflarePost(account, token))) {
      const what = [s.added.length ? `+ ${names(s.added)}` : "", s.removed.length ? `- ${names(s.removed)}` : ""].filter(Boolean).join("; ");
      console.log(`  ${s.service} (${s.server_id}): ${s.ok ? what || "no change" : `FAILED, ${s.error}${what ? `; ${what}` : ""}`}`);
      if (!s.ok) process.exitCode = 1;
    }
  }

  const plans = await planPortals(config.portals, services, get);
  console.log(plans.flatMap((p) => ["", ...describe(p)]).join("\n"));
  const changing = plans.filter((p) => p.changed);
  if (!changing.length) {
    console.log("\nNothing to change.");
    if (apply) await pollOps(config);
    return;
  }
  if (plans.some((p) => p.no_server.length)) console.log("\nA service has no Cloudflare server: apply sets the rest, and plan again once it's added.");
  if (!apply) return console.log(`\n${changing.length} portal${changing.length === 1 ? "" : "s"} to change. npm run portals -- apply syncs the servers and sets ${changing.length === 1 ? "it" : "them"}.`);
  console.log("");
  await applyPortals(plans, cloudflarePut(account, token), (p) => console.log(`Set the ${p.name} portal.`));
  const again = await planPortals(config.portals, services, get);
  const left = again.filter((p) => p.changed);
  if (left.length) {
    process.exitCode = 1;
    console.log(`\nStill out of step after applying:${left.flatMap((p) => ["", ...describe(p)]).join("\n")}`);
  } else console.log("Checked again: every portal matches its list. A client sees the change when it reconnects.");
  await pollOps(config);
}

/**
 * Has the deployed server poll now, so its pages show the portals as just set rather than as last read (hourly).
 * Its /api/poll answers on the LAN only; from elsewhere this says so and changes nothing.
 */
async function pollOps(config: SuiteConfig) {
  const health = config.self?.health;
  if (!health) return console.log("The suite config has no self.health: poll the server by hand to see the result there.");
  const url = health.replace(/\/health\/?$/, "/api/poll");
  try {
    const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const snapshot = await response.json() as { findings?: { id: string }[] };
    const portal = (snapshot.findings ?? []).filter((f) => f.id.startsWith("portal"));
    console.log(`Polled ${new URL(url).host}: ${portal.length ? `${portal.length} portal finding${portal.length === 1 ? "" : "s"} still open (${portal.map((f) => f.id).join(", ")})` : "no portal findings"}.`);
  } catch (error) {
    console.log(`Couldn't have ${new URL(url).host} poll (${(error as Error).message}): its pages catch up within the hour, or use Poll now on its admin page.`);
  }
}

const commands: Record<string, () => unknown> = {
  serve: async () => {
    const config = loadConfig();
    const store = new Store(stateFile());
    // With auto_sync, the later of the deploy's skills and the last tag synced (src/skills-sync.ts).
    const live = config.skills?.auto_sync ? new LiveSkills(liveDir()) : undefined;
    const served = live ? loadActiveSkills(seedDir(), live.dir, store.skills().skip_tag) : skills();
    const poller = new Poller(config, store, { skills: served, deployed: deployed(), cloudflare: cloudflare(), ...(live ? { liveSkills: live } : {}) });
    const host = process.env.OPS_HOST ?? "0.0.0.0";
    const port = Number(process.env.OPS_PORT ?? 8000);
    const visitors = publicPort(process.env.OPS_PUBLIC_PORT, port);
    await serveHttp(poller, { host, port, stateDir: path.dirname(stateFile()) });
    if (visitors !== null) await servePublic(poller, { host, port: visitors });
    poller.start(Number(process.env.OPS_POLL_SECONDS ?? 60));
  },
  status: async () => {
    const snapshot = await new Poller(loadConfig(), new Store(), { skills: skills(), cloudflare: cloudflare() }).poll();
    console.log(JSON.stringify({ ...statusOf(snapshot), findings: snapshot.findings }, null, 2));
  },
  stdio: () => serveStdio(new Poller(loadConfig(), new Store(), { skills: skills() })),
  uptime: () => {
    const out = gatusConfig(loadConfig(), path.basename(process.env.OPS_SUITE ?? "suites/authoring.json"));
    const file = process.argv[3];
    if (!file) return process.stdout.write(out);
    fs.writeFileSync(file, out);
    console.error(`Wrote ${file}. npm run uptime:install puts the checks on the Gatus host.`);
  },
  portals: () => process.argv[3] === "plan" || process.argv[3] === "apply" ? portalsPlan(process.argv[3] === "apply") : portals(process.argv.includes("--raw")),
};

const command = process.argv[2];
if (!command || !commands[command]) {
  console.error(`Usage: ops <${Object.keys(commands).join(" | ")}>`);
  process.exitCode = 2;
} else {
  Promise.resolve(commands[command]()).catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
