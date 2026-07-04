import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { Env } from "../env.js";
import { TokenStore } from "../store/tokenStore.js";
import { finishOAuthConnect } from "../connectors/accounts.js";

/**
 * A tiny loopback HTTP server that catches the OAuth redirect. Because this MCP
 * server runs locally with no public URL, we spin up a localhost listener the
 * platform can redirect back to. Register  http://<host>:<port>/callback  as the
 * redirect URL in each OAuth app.
 *
 * Flow: the user opens the authorize URL -> approves -> the platform redirects to
 * /callback?code=..&state=.. (OAuth 2) or ?oauth_token=..&oauth_verifier=..
 * (OAuth 1, X). We exchange the code, save the account, and show a done page.
 * It stays up for the life of the process and handles repeat connects.
 */
export class OAuthCallbackServer {
  private server: Server | null = null;
  private starting: Promise<void> | null = null;
  private lastResults: Array<{ platform: string; accountId: string; at: number }> = [];

  constructor(
    private readonly env: Env,
    private readonly store: TokenStore,
    private readonly host: string,
    private readonly port: number,
  ) {}

  /** Recently completed connects (so a tool can report what just landed). */
  recentResults(): Array<{ platform: string; accountId: string; at: number }> {
    return [...this.lastResults];
  }

  /** Idempotently start the listener. */
  ensureStarted(): Promise<void> {
    if (this.server) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      const server = createServer((req, res) => this.handle(req, res));
      server.on("error", (err) => {
        this.starting = null;
        reject(err);
      });
      server.listen(this.port, this.host, () => {
        this.server = server;
        resolve();
      });
    });
    return this.starting;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", `http://${this.host}:${this.port}`);
      if (!url.pathname.startsWith("/callback")) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("postlayer-connect: not found");
        return;
      }
      const q = url.searchParams;
      const error = q.get("error") || q.get("error_description");
      if (error) {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end(page("Connection failed", `The platform returned an error: ${escapeHtml(error)}. You can close this tab and try again.`));
        return;
      }
      // Normalize OAuth2 (code/state) and OAuth1 / X (oauth_verifier/oauth_token).
      const code = q.get("code") ?? q.get("oauth_verifier") ?? "";
      const state = q.get("state") ?? q.get("oauth_token") ?? "";
      if (!code || !state) {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end(page("Missing parameters", "The redirect did not include the expected code + state. You can close this tab."));
        return;
      }
      const result = await finishOAuthConnect(this.env, this.store, { code, state });
      this.lastResults.push({ platform: result.platform, accountId: result.accountId, at: Date.now() });
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(page("Connected", `Your ${escapeHtml(result.platform)} account is connected. You can close this tab and return to your AI client.`));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.writeHead(500, { "Content-Type": "text/html" });
      res.end(page("Something went wrong", escapeHtml(msg)));
    }
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)} · postlayer-connect</title>
<style>body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#0b0b0c;color:#f5f5f7;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.card{max-width:440px;padding:40px;text-align:center}h1{font-size:22px;margin:0 0 12px}p{color:#a1a1a6;line-height:1.5;margin:0}</style>
</head><body><div class="card"><h1>${escapeHtml(title)}</h1><p>${body}</p></div></body></html>`;
}
