/** The public pages' own port: OPS_PUBLIC_PORT, 8001 by default as in the sibling services, or null for none. */
export function publicPort(value: string | undefined, mainPort: number): number | null {
  const raw = value?.trim().toLowerCase();
  // An instance whose own port is 8001 (a second local copy, say) simply has no public listener by default.
  if (!raw) return mainPort === 8001 ? null : 8001;
  if (raw === "off") return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("OPS_PUBLIC_PORT must be off or between 1 and 65535.");
  if (port === mainPort) throw new Error("OPS_PUBLIC_PORT must differ from the main port.");
  return port;
}
