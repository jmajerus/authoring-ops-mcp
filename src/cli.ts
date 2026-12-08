import fs from "node:fs";
import path from "node:path";
import { type SuiteConfig, loadConfig, mergeToolGroups } from "./config.js";
import { statusOf } from "./mcp.js";
import { Poller } from "./poller.js";
import { readHealth } from "./probes.js";
import { serveHttp, serveStdio } from "./server.js";
import { type CloudflareGet, cloudflareGet } from "./portals.js";
import { loadSkills } from "./skills.js";
import { Store } from "./store.js";

/**
 *   ops serve      The dashboard at /, MCP over HTTP at /mcp, and /health (OPS_HOST, OPS_PORT), polling the suite
 *                  in OPS_SUITE every OPS_POLL_SECONDS (60) and keeping "since" times in OPS_STATE. Serves the
 *                  skills in OPS_SKILLS (./skills), if this release carries any.
 *   ops status     Polls once and prints what the status tool answers, then the findings. Keeps nothing.
 *   ops stdio      MCP over stdio, for local clients and tests.
 *   ops portals    Reads each portal from Cloudflare and prints what it exposes against its list in the suite
 *                  config. Reads only. --raw prints Cloudflare's answers as they came.
 *
 * With CLOUDFLARE_ACCOUNT_ID and a read-only CLOUDFLARE_PORTALS_TOKEN set, serve and status read the portals too.
 */

const stateFile = () => process.env.OPS_STATE ?? "data/state.json";
/** The skills this release carries (OPS_SKILLS, ./skills): put there by `npm run skills`, or by the deploy. */
const skills = () => loadSkills(process.env.OPS_SKILLS ?? "skills");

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
  if (!get) throw new Error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_PORTALS_TOKEN (read-only: Access: Apps and Policies Read) in .env.");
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

const commands: Record<string, () => unknown> = {
  serve: async () => {
    const poller = new Poller(loadConfig(), new Store(stateFile()), { skills: skills(), deployed: deployed(), cloudflare: cloudflare() });
    await serveHttp(poller, { host: process.env.OPS_HOST ?? "0.0.0.0", port: Number(process.env.OPS_PORT ?? 8000), stateDir: path.dirname(stateFile()) });
    poller.start(Number(process.env.OPS_POLL_SECONDS ?? 60));
  },
  status: async () => {
    const snapshot = await new Poller(loadConfig(), new Store(), { skills: skills(), cloudflare: cloudflare() }).poll();
    console.log(JSON.stringify({ ...statusOf(snapshot), findings: snapshot.findings }, null, 2));
  },
  stdio: () => serveStdio(new Poller(loadConfig(), new Store(), { skills: skills() })),
  portals: () => portals(process.argv.includes("--raw")),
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
