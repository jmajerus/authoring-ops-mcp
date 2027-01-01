import type { SuiteConfig } from "./config.js";
import { esc } from "./dashboard.js";

/**
 * Gatus's checks for the suite, written from the suite config by `npm run uptime`: one endpoint per service or
 * publishing instance with
 * a /health (status 200 and "ok": true), and, for one without, a GET of its MCP address that only shows it
 * answers (an MCP endpoint refuses a bare GET, so any status under 500 will do; this opens no session). This
 * server is checked too when `self.health` says where, and its public page, as a visitor gets it, when
 * `uptime.public_page` does: that one goes through the tunnel to the visitors' port, which no /health covers.
 *
 * Gatus reads every YAML file in its config folder, so this one sits beside the host's own (alert providers,
 * the UI) and replaces only itself. Alerts name a provider type; how it alerts (where, after how many failures)
 * is that provider's `default-alert` in the host's own file.
 */
export function gatusConfig(config: SuiteConfig, source = "the suite config"): string {
  if (!config.uptime) throw new Error("The suite config has no uptime section: add { url, group } for Gatus.");
  const { group, alerts = [], public_page } = config.uptime;
  const q = (v: string) => JSON.stringify(v);
  const checks: { name: string; url: string; conditions: string[] }[] = [];
  for (const s of config.services) {
    if (s.health) checks.push({ name: s.name, url: s.health, conditions: ["[STATUS] == 200", "[BODY].ok == true"] });
    else if (s.mcp) checks.push({ name: s.name, url: s.mcp, conditions: ["[CONNECTED] == true", "[STATUS] < 500"] });
  }
  for (const i of config.publishing?.instances ?? []) checks.push({ name: i.name, url: i.health, conditions: ["[STATUS] == 200", "[BODY].ok == true"] });
  if (config.self?.health) checks.push({ name: `${config.suite}-ops-mcp`, url: config.self.health, conditions: ["[STATUS] == 200", "[BODY].ok == true"] });
  // The heading too: a sign-in page in front of the public one would also answer 200. The name as the page writes
  // it, escaped, with ? (any one character) for what Gatus's patterns would read as their own.
  const heading = `<h1>${esc(config.suite).replace(/[*?[\\]/g, "?")} suite`;
  if (public_page) checks.push({ name: `${config.suite}-ops-public`, url: public_page, conditions: ["[STATUS] == 200", `[BODY] == pat(*${heading}*)`] });

  const lines = [
    `# Written by authoring-ops-mcp's \`npm run uptime\` from ${source}. Don't edit it here: change that and run it again.`,
    "endpoints:",
  ];
  for (const c of checks) {
    lines.push(
      `  - name: ${q(c.name)}`,
      `    group: ${q(group)}`,
      `    url: ${q(c.url)}`,
      "    interval: 60s",
      "    conditions:",
      ...c.conditions.map((x) => `      - ${q(x)}`),
    );
    if (alerts.length) lines.push("    alerts:", ...alerts.map((type) => `      - type: ${q(type)}`));
  }
  return `${lines.join("\n")}\n`;
}
