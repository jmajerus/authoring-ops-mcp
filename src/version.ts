import fs from "node:fs";

/** This server's version, for its MCP handshake, its pages, and its own row. package.json is the one place it's
 *  set: it sits one level above both src/ and dist/, and every release carries it. */
export const VERSION: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
