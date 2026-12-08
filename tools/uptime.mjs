#!/usr/bin/env node
// Installs the suite's Gatus checks (npm run uptime writes them) on the Gatus host, as the other deploys reach
// their hosts: SSH as the shared `authoring` login, one `sudo -S` call with the password piped on stdin. Gatus
// reads every YAML file in its config folder, so this writes one file there, authoring-suite.yaml, beside the
// host's own, restarts Gatus when it changed, and then reads Gatus's API until it reports each check.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAsRoot, shellQuote } from "./remote.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FILE = "authoring-suite.yaml";

const USAGE = `Usage: npm run uptime:install -- [--use-folder] [--skip-build]

  Writes Gatus's checks for the suite (what npm run uptime prints) into Gatus's config folder on
  GATUS_DEPLOY_HOST (default authoring@gatus.localdomain) as ${FILE}, then waits until Gatus reports
  every check. The folder is GATUS_CONFIG_PATH from the gatus service when it names a folder.
  --use-folder   when Gatus reads a single file, copy it into a folder of its own (GATUS_CONFIG_DIR,
                 default /etc/gatus), point the service's GATUS_CONFIG_PATH there (a systemd drop-in),
                 and restart Gatus. Needed once; the old file stays where it was, no longer read

Needs AUTHORING_DEPLOY_PASSWORD in .env, and the authoring login on the Gatus host with sudo.`;

/** Where Gatus reads its config, from its service: a folder, or the one file it reads now. */
const FIND = `
set -e
p=$(systemctl show gatus -p Environment --value 2>/dev/null | tr ' ' '\\n' | sed -n 's/^GATUS_CONFIG_PATH=//p' | tail -1)
wd=$(systemctl show gatus -p WorkingDirectory --value 2>/dev/null)
if [ -z "$p" ]; then p="\${wd:-/}/config/config.yaml"; fi
case "$p" in /*) ;; *) p="\${wd:-/}/$p" ;; esac
if [ -d "$p" ]; then echo "folder $p"; elif [ -f "$p" ]; then echo "file $p"; else echo "missing $p"; fi`;

/**
 * Copies the one file Gatus reads into a folder of its own (GATUS_CONFIG_DIR, default /etc/gatus) and points the
 * service at the folder. A copy, not a move: the file may sit in Gatus's source tree (/opt/gatus/config), which an
 * update of Gatus expects to find as it was.
 */
const useFolder = (file) => {
  const dir = process.env.GATUS_CONFIG_DIR ?? "/etc/gatus";
  return `
set -e
mkdir -p ${shellQuote(dir)}
[ -e ${shellQuote(`${dir}/config.yaml`)} ] || cp -p ${shellQuote(file)} ${shellQuote(`${dir}/config.yaml`)}
mkdir -p /etc/systemd/system/gatus.service.d
printf '[Service]\nEnvironment=GATUS_CONFIG_PATH=%s\n' ${shellQuote(dir)} > /etc/systemd/system/gatus.service.d/config-folder.conf
systemctl daemon-reload
systemctl restart gatus
echo "folder ${dir}"`;
};

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help")) return console.log(USAGE);
  const password = process.env.AUTHORING_DEPLOY_PASSWORD;
  if (!password) throw new Error("Needs AUTHORING_DEPLOY_PASSWORD in .env.");
  const host = process.env.GATUS_DEPLOY_HOST ?? "authoring@gatus.localdomain";

  if (!args.includes("--skip-build")) execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  const { loadConfig, gatusKey } = await import(path.join(root, "dist", "config.js"));
  const { gatusConfig } = await import(path.join(root, "dist", "uptime.js"));
  const suitePath = process.env.OPS_SUITE ?? path.join(root, "suites", "authoring.json");
  const config = loadConfig({ OPS_SUITE: suitePath });
  const yaml = gatusConfig(config, path.basename(suitePath));
  const names = [...yaml.matchAll(/^ {2}- name: "(.+)"$/gm)].map((m) => m[1]);

  let [kind, where] = (await runAsRoot(host, password, FIND)).trim().split("\n").pop().split(" ");
  if (kind === "file" && args.includes("--use-folder")) [kind, where] = (await runAsRoot(host, password, useFolder(where))).trim().split("\n").pop().split(" ");
  if (kind === "file") throw new Error(`Gatus reads one file, ${where}, so a second can't sit beside it. Run again with --use-folder to move it into a folder of its own and point Gatus there (once).`);
  if (kind !== "folder") throw new Error(`No Gatus config at ${where}: is the gatus service installed on ${host}?`);

  const target = `${where}/${FILE}`;
  await runAsRoot(host, password, `
set -e
printf %s ${shellQuote(Buffer.from(yaml).toString("base64"))} | base64 -d > ${shellQuote(`${target}.new`)}
chown --reference=${shellQuote(where)} ${shellQuote(`${target}.new`)}
chmod 0644 ${shellQuote(`${target}.new`)}
if cmp -s ${shellQuote(`${target}.new`)} ${shellQuote(target)}; then
  rm ${shellQuote(`${target}.new`)}; echo "unchanged ${target}"
else
  mv ${shellQuote(`${target}.new`)} ${shellQuote(target)}
  # Gatus doesn't always notice a file new to its folder (2026-12-08): a restart loads it for certain.
  systemctl restart gatus
  echo "wrote ${target}; restarted gatus"
fi`);

  // Wait until Gatus reports every check, with a result for each.
  const keys = names.map((n) => gatusKey(config.uptime.group, n));
  const deadline = Date.now() + 180_000;
  let missing = keys;
  while (Date.now() < deadline) {
    try {
      const statuses = await (await fetch(`${config.uptime.url}/api/v1/endpoints/statuses`, { signal: AbortSignal.timeout(5000) })).json();
      const seen = new Map(statuses.map((s) => [s.key, s.results?.at(-1)]));
      missing = keys.filter((k) => !seen.get(k));
      if (!missing.length) {
        for (const k of keys) {
          const r = seen.get(k);
          console.log(`${r.success ? "ok  " : "FAIL"} ${k} ${Math.round(r.duration / 1e6)} ms`);
        }
        return console.log(`Gatus checks the ${keys.length} services: ${config.uptime.url}`);
      }
    } catch { /* Gatus restarting */ }
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`Gatus hasn't reported ${missing.join(", ")} after 3 minutes: see journalctl -u gatus on the host.`);
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
