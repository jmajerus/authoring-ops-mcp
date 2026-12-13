import fs from "node:fs";
import path from "node:path";
import type { Installed } from "./github.js";

/**
 * The little this server remembers between polls and restarts: since when each service has been up or down,
 * when each finding was first seen, the commit each fork's server was last read to run, and what skills auto-sync
 * holds back or skips. One small JSON file (OPS_STATE), rewritten when it changes. There is no
 * history beyond "since": uptime over time would want a database, and nothing asks for it yet.
 */

/** What auto-sync remembers about the skills (skills.auto_sync): kept across restarts. */
export interface SkillsSyncData {
  /** The last tag switched to, by a sync or a rollback. */
  last_sync?: { from: string; to: string; at: string; rollback?: boolean };
  /** The highest tag the safety gate held back, so it isn't fetched again each poll while nothing has changed.
   *  `fixes` names who can clear each reason; `basis` is what the gate's answer rested on (skills-sync.ts gateBasis). */
  blocked?: { tag: string; commit: string; checked_at: string; reasons: string[]; fixes?: string[]; basis?: string };
  /** The last fetch that failed before the gate could look (GitHub down, say): tried again hourly, or on Poll now. */
  failed?: { tag: string; commit: string; at: string; error: string };
  /** The tag rolled back from on /admin: auto-sync takes no tag up to it until a later one ships or Resume. */
  skip_tag?: string;
}

interface Data {
  services: Record<string, { up: boolean; since: string }>;
  findings: Record<string, string>;
  installed: Record<string, Installed>;
  skills?: SkillsSyncData;
}

export class Store {
  private data: Data = { services: {}, findings: {}, installed: {} };
  private saved = "";

  /** With no file, nothing is kept past the process (tests, `status` from a checkout). */
  constructor(private readonly file?: string) {
    if (!file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Data>;
      this.data = { services: raw.services ?? {}, findings: raw.findings ?? {}, installed: raw.installed ?? {}, ...(raw.skills ? { skills: raw.skills } : {}) };
      this.saved = JSON.stringify(this.data);
    } catch { /* A first run, or a file cut short: start again; "since" restarts from now. */ }
  }

  /** Since when the service has been in this state. */
  since(name: string, up: boolean, at: string): string {
    const last = this.data.services[name];
    if (last?.up === up) return last.since;
    this.data.services[name] = { up, since: at };
    return at;
  }

  /** When the finding was first seen, in an unbroken run up to now. */
  firstSeen(id: string, at: string): string {
    return (this.data.findings[id] ??= at);
  }

  /** The commit a fork's server was last read to run, so a restart while it can't be read still knows it. */
  installed(name: string, read?: Installed): Installed | undefined {
    if (read) this.data.installed[name] = read;
    return this.data.installed[name];
  }

  /** What auto-sync remembers. With `change`, sets those fields (undefined clears one) and saves at once: a switch of
   *  skills must survive a restart even if the poll after it never finishes. */
  skills(change?: Partial<SkillsSyncData>): SkillsSyncData {
    if (change) {
      const next: SkillsSyncData = { ...this.data.skills };
      for (const [key, value] of Object.entries(change) as [keyof SkillsSyncData, unknown][]) {
        if (value === undefined) delete next[key];
        else (next as Record<string, unknown>)[key] = value;
      }
      if (Object.keys(next).length) this.data.skills = next;
      else delete this.data.skills;
      this.save();
    }
    return this.data.skills ?? {};
  }

  /** Forgets what is no longer there, so a finding that returns starts a new run. */
  keep(services: string[], findings: string[]): void {
    for (const name of Object.keys(this.data.services)) if (!services.includes(name)) delete this.data.services[name];
    for (const name of Object.keys(this.data.installed)) if (!services.includes(name)) delete this.data.installed[name];
    for (const id of Object.keys(this.data.findings)) if (!findings.includes(id)) delete this.data.findings[id];
  }

  save(): void {
    if (!this.file) return;
    const body = JSON.stringify(this.data);
    if (body === this.saved) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.new`, body);
    fs.renameSync(`${this.file}.new`, this.file);
    this.saved = body;
  }
}
