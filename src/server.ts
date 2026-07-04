import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Env } from "./env.js";
import { TokenStore, type StoredAccount } from "./store/tokenStore.js";
import { OAuthCallbackServer } from "./oauth/callbackServer.js";
import { getConnector, listConnectors } from "./connectors/registry.js";
import { PLATFORM_INFO, credsPresent } from "./connectors/platform-info.js";
import { metricSupport } from "./connectors/metrics.js";
import { startConnect, finishCredentialConnect } from "./connectors/accounts.js";
import { publishViaConnector, analyticsViaConnector } from "./connectors/publish.js";
import type { MediaItem, PostContent } from "./connectors/types.js";

const VERSION = "0.1.0";

/** A tool text result (optionally an error result). */
function text(body: string, isError = false) {
  return { content: [{ type: "text" as const, text: body }], ...(isError ? { isError: true } : {}) };
}

/** Format any thrown error into an actionable message. */
function errText(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  return text(`Error: ${msg}`, true);
}

export interface ServerDeps {
  env: Env;
  store: TokenStore;
  oauthHost: string;
  oauthPort: number;
}

export function buildServer(deps: ServerDeps): McpServer {
  const { env, store } = deps;
  const callbackServer = new OAuthCallbackServer(env, store, deps.oauthHost, deps.oauthPort);
  const server = new McpServer({ name: "postlayer-connect", version: VERSION });

  // ---- resolve which stored account a post/analytics call targets ----
  function resolveAccount(args: { account_id?: string; platform?: string }): StoredAccount {
    if (args.account_id) {
      const acc = store.getAccount(args.account_id);
      if (!acc) throw new Error(`no connected account with id "${args.account_id}". Use list_accounts.`);
      return acc;
    }
    if (args.platform) {
      const matches = store.accountsForPlatform(args.platform);
      if (matches.length === 0) throw new Error(`no connected ${args.platform} account. Run connect_account first.`);
      if (matches.length > 1) {
        const ids = matches.map((m) => `${m.id} (${m.handle ?? "?"})`).join(", ");
        throw new Error(`multiple ${args.platform} accounts — pass account_id. Options: ${ids}`);
      }
      return matches[0];
    }
    const all = store.listAccounts();
    if (all.length === 1) return all[0];
    if (all.length === 0) throw new Error("no connected accounts yet. Run connect_account first.");
    throw new Error("pass account_id or platform — more than one account is connected. Use list_accounts.");
  }

  // ---- list_platforms ----
  server.registerTool(
    "list_platforms",
    {
      title: "List platforms",
      description:
        "List every supported social platform, whether it works today or needs your own approved app, how you connect it, which credentials it needs, and what analytics it returns.",
      inputSchema: {},
    },
    async () => {
      const rows = listConnectors().map((c) => {
        const info = PLATFORM_INFO[c.platform];
        const ready = credsPresent(info, env);
        const m = metricSupport(c.platform);
        const status = info.works === "needs-your-own-app" ? "needs-your-own-app" : ready ? "ready" : "add-credentials";
        return { info, status, metrics: m?.available ?? [] };
      });
      const lines = rows.map(({ info, status, metrics }) => {
        const env_ = info.requiredEnv.length ? info.requiredEnv.join(", ") : "(no app needed)";
        const met = metrics.length ? metrics.join(", ") : "(no per-post analytics)";
        return [
          `• ${info.platform} — ${info.label}`,
          `    auth: ${info.authKind} | status: ${status} | works: ${info.works}`,
          `    credentials: ${env_}`,
          info.console ? `    register: ${info.console}` : null,
          `    analytics: ${met}`,
          info.note ? `    note: ${info.note}` : null,
        ]
          .filter(Boolean)
          .join("\n");
      });
      const header =
        "postlayer-connect — supported platforms\n" +
        "status: ready = creds present, connect now | add-credentials = set the env vars | needs-your-own-app = coded, needs your reviewed app\n";
      return text(header + "\n" + lines.join("\n\n"));
    },
  );

  // ---- connect_account ----
  server.registerTool(
    "connect_account",
    {
      title: "Connect an account",
      description:
        "Connect one of your social accounts. For OAuth platforms (LinkedIn, X, Reddit, Mastodon, Threads) this returns a URL to open in your browser; after you approve, the account is saved automatically. For credential platforms (Bluesky, Nostr, Discord, Telegram) pass the required fields and it connects immediately. Call with just a platform to see which fields it needs.",
      inputSchema: {
        platform: z.string().describe("Platform id, e.g. linkedin, x, bluesky, mastodon, reddit, nostr, discord, telegram, threads"),
        fields: z
          .record(z.string())
          .optional()
          .describe("For credential/key platforms: the field values (e.g. bluesky {identifier, password}; nostr {privateKey, relays})."),
      },
    },
    async (args) => {
      try {
        const platform = args.platform.trim().toLowerCase();
        const info = PLATFORM_INFO[platform];
        const connector = getConnector(platform);
        if (!info || !connector) return text(`Unknown platform "${platform}". Run list_platforms.`, true);

        if (!credsPresent(info, env)) {
          return text(
            `Missing credentials for ${platform}. Set these env vars first: ${info.requiredEnv.join(", ")}.` +
              (info.console ? `\nRegister an app: ${info.console}` : ""),
            true,
          );
        }

        if (info.authKind === "oauth") {
          await callbackServer.ensureStarted();
          const desc = await startConnect(env, store, platform);
          const redirect = `${env.APP_BASE_URL.replace(/\/$/, "")}/callback`;
          return text(
            `Open this URL in your browser to authorize ${platform}:\n\n${desc.url}\n\n` +
              `Make sure ${redirect} is registered as an authorized redirect URL in your ${platform} app.\n` +
              `After you approve, the account is saved automatically — then run list_accounts to confirm.`,
          );
        }

        // credentials / key platforms
        if (!args.fields || Object.keys(args.fields).length === 0) {
          const desc = await connector.connectUrl({ env, redirectUri: "", loadMedia: undefined }, "local");
          const fieldList = (desc.fields ?? [])
            .map((f) => `  - ${f.key} (${f.type})${f.defaultValue ? ` [default: ${f.defaultValue}]` : ""}: ${f.label}`)
            .join("\n");
          return text(
            `${platform} connects with these fields — call connect_account again with them in "fields":\n${fieldList}` +
              (desc.note ? `\n\nNote: ${desc.note}` : ""),
          );
        }
        const saved = await finishCredentialConnect(env, store, platform, args.fields);
        const acc = store.getAccount(saved.accountId);
        return text(`Connected ${platform}: ${acc?.handle ?? saved.accountId} (account id ${saved.accountId}).`);
      } catch (e) {
        return errText(e);
      }
    },
  );

  // ---- list_accounts ----
  server.registerTool(
    "list_accounts",
    {
      title: "List connected accounts",
      description: "List every social account you have connected, with its platform, handle, and account id (use the id in post / get_analytics).",
      inputSchema: {},
    },
    async () => {
      const accts = store.listAccounts();
      if (accts.length === 0) return text("No accounts connected yet. Run connect_account.");
      const lines = accts.map(
        (a) => `• ${a.platform} — ${a.handle ?? "(no handle)"} | account_id: ${a.id} | connected: ${a.createdAt.slice(0, 10)}`,
      );
      // surface any connects that landed on the callback server this session
      const recent = callbackServer.recentResults();
      const note = recent.length ? `\n\n(recently authorized this session: ${recent.map((r) => r.platform).join(", ")})` : "";
      return text(`Connected accounts:\n${lines.join("\n")}${note}`);
    },
  );

  // ---- post ----
  server.registerTool(
    "post",
    {
      title: "Post to a connected account",
      description:
        "Publish a post to a connected account. Give the text, optionally media (local file path or public URL), and any per-platform settings (e.g. reddit {subreddit, title}). Target the account by account_id, or by platform if only one account is connected.",
      inputSchema: {
        account_id: z.string().optional().describe("The connected account id (from list_accounts)."),
        platform: z.string().optional().describe("Platform id — use instead of account_id when only one account of that platform is connected."),
        text: z.string().describe("The post body."),
        media: z
          .array(
            z.object({
              type: z.enum(["image", "video"]),
              path: z.string().optional().describe("Local file path."),
              url: z.string().optional().describe("Public HTTPS URL."),
              alt: z.string().optional(),
              mime: z.string().optional(),
            }),
          )
          .optional()
          .describe("Attached media. Provide either path or url per item."),
        settings: z
          .record(z.any())
          .optional()
          .describe("Per-platform settings, e.g. reddit {subreddit:'test', title:'...'} or {url:'https://...'} for a link post."),
      },
    },
    async (args) => {
      try {
        const account = resolveAccount(args);
        const content: PostContent = {
          text: args.text,
          media: (args.media as MediaItem[] | undefined) ?? undefined,
          settings: args.settings as Record<string, unknown> | undefined,
        };
        const result = await publishViaConnector(env, store, account, content);
        return text(
          `Posted to ${account.platform} (${account.handle ?? account.id}).\n` +
            `post id: ${result.platformPostId}` +
            (result.url ? `\nurl: ${result.url}` : ""),
        );
      } catch (e) {
        return errText(e);
      }
    },
  );

  // ---- get_analytics ----
  server.registerTool(
    "get_analytics",
    {
      title: "Get post analytics",
      description:
        "Read normalized analytics for one published post. Returns the metrics the platform actually exposes (a missing metric means the platform does not provide it — never a fake zero). Target by account_id or platform, plus the post_id returned by `post`.",
      inputSchema: {
        account_id: z.string().optional().describe("The connected account id (from list_accounts)."),
        platform: z.string().optional().describe("Platform id — use instead of account_id when only one account of that platform is connected."),
        post_id: z.string().describe("The platform post id returned by the `post` tool."),
      },
    },
    async (args) => {
      try {
        const account = resolveAccount(args);
        const a = await analyticsViaConnector(env, store, account, args.post_id);
        const support = metricSupport(account.platform);
        const metrics = a.metrics ?? {};
        const shown = Object.keys(metrics).length
          ? Object.entries(metrics).map(([k, v]) => `  ${k}: ${v}`).join("\n")
          : "  (this platform exposes no per-post analytics)";
        const unavailable = support?.unavailable?.length ? `\nnot exposed by ${account.platform}: ${support.unavailable.join(", ")}` : "";
        return text(`Analytics for ${account.platform} post ${args.post_id}:\n${shown}${unavailable}`);
      } catch (e) {
        return errText(e);
      }
    },
  );

  return server;
}
