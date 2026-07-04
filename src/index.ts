#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { envFromProcess } from "./env.js";
import { TokenStore, resolveEncKey } from "./store/tokenStore.js";
import { buildServer } from "./server.js";
import { listConnectors } from "./connectors/registry.js";
import { PLATFORM_INFO, credsPresent } from "./connectors/platform-info.js";

/**
 * postlayer-connect — a local MCP server that lets your AI client post to your
 * social accounts and read their analytics, using YOUR OWN platform app
 * credentials. stdio transport. IMPORTANT: never write to stdout — that channel
 * carries the MCP protocol. All logging goes to stderr.
 */

/** Minimal .env loader (no dependency). Loads KEY=VALUE lines from ./.env if present. */
function loadDotEnv(): void {
  const file = join(process.cwd(), ".env");
  if (!existsSync(file)) return;
  try {
    for (const raw of readFileSync(file, "utf8").split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) process.env[key] = val;
    }
  } catch {
    /* ignore a malformed .env */
  }
}

async function main(): Promise<void> {
  loadDotEnv();

  const env = envFromProcess();
  const host = process.env.POSTLAYER_OAUTH_HOST || "localhost";
  const port = Number(process.env.POSTLAYER_OAUTH_PORT || "8790");

  const store = new TokenStore();
  // Resolve the at-rest encryption key (env, or a generated + persisted one).
  env.TOKEN_ENC_KEY = resolveEncKey(env.TOKEN_ENC_KEY, store.dir);

  // Boot report (stderr only).
  const ready = listConnectors()
    .filter((c) => PLATFORM_INFO[c.platform]?.works === "now" && credsPresent(PLATFORM_INFO[c.platform], env))
    .map((c) => c.platform);
  const total = listConnectors().length;
  console.error(`postlayer-connect: ${total} platforms available. Ready to connect now: ${ready.length ? ready.join(", ") : "none — add app credentials (see .env.example)"}.`);
  console.error(`postlayer-connect: token store at ${store.dir}. OAuth redirect http://${host}:${port}/callback`);

  const server = buildServer({ env, store, oauthHost: host, oauthPort: port });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("postlayer-connect: MCP server ready on stdio.");
}

main().catch((e) => {
  console.error("postlayer-connect: fatal:", e instanceof Error ? e.stack ?? e.message : e);
  process.exit(1);
});
