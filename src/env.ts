/**
 * The runtime environment for postlayer-connect. In the original Postlayer
 * Cloudflare Worker this was a big binding-heavy interface; here it is just the
 * per-platform developer-app credentials plus a couple of local settings, all
 * read from process.env. Anything that can be missing at runtime is typed
 * `string | undefined` so a connector throws an honest ConfigMissingError
 * instead of assuming a value exists.
 */
export interface Env {
  /** Base URL the OAuth redirect comes back to. Local loopback, e.g. http://localhost:8790 */
  APP_BASE_URL: string;

  /** AES-256-GCM passphrase for encrypting stored tokens at rest. */
  TOKEN_ENC_KEY?: string;

  // ---- Self-serve platforms (usable today once you register your own app) ----
  LINKEDIN_CLIENT_ID?: string;
  LINKEDIN_CLIENT_SECRET?: string;
  X_API_KEY?: string; // OAuth 1.0a consumer key
  X_API_SECRET?: string; // OAuth 1.0a consumer secret
  REDDIT_CLIENT_ID?: string;
  REDDIT_CLIENT_SECRET?: string;
  DISCORD_BOT_TOKEN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  MASTODON_CLIENT_ID?: string;
  MASTODON_CLIENT_SECRET?: string;
  MASTODON_INSTANCE?: string; // default https://mastodon.social
  // Bluesky + Nostr are credential/key based — no app registration needed.

  // Threads (self-serve app; content-publish for other users needs App Review):
  THREADS_APP_ID?: string;
  THREADS_APP_SECRET?: string;

  // ---- Scaffolded platforms — coded, but each needs YOUR OWN reviewed app ----
  META_APP_ID?: string; // Instagram (via Facebook Graph)
  META_APP_SECRET?: string;
  INSTAGRAM_APP_APPROVED?: string;
  TIKTOK_CLIENT_KEY?: string;
  TIKTOK_CLIENT_SECRET?: string;
  TIKTOK_APP_APPROVED?: string;
  GOOGLE_CLIENT_ID?: string; // YouTube (Data API v3)
  GOOGLE_CLIENT_SECRET?: string;
  YOUTUBE_APP_APPROVED?: string;
}

/** Build the Env from process.env. APP_BASE_URL defaults to the local loopback. */
export function envFromProcess(): Env {
  const host = process.env.POSTLAYER_OAUTH_HOST || "localhost";
  const port = process.env.POSTLAYER_OAUTH_PORT || "8790";
  const p = process.env;
  return {
    APP_BASE_URL: p.APP_BASE_URL || `http://${host}:${port}`,
    TOKEN_ENC_KEY: p.POSTLAYER_ENC_KEY || p.TOKEN_ENC_KEY,
    LINKEDIN_CLIENT_ID: p.LINKEDIN_CLIENT_ID,
    LINKEDIN_CLIENT_SECRET: p.LINKEDIN_CLIENT_SECRET,
    X_API_KEY: p.X_API_KEY,
    X_API_SECRET: p.X_API_SECRET,
    REDDIT_CLIENT_ID: p.REDDIT_CLIENT_ID,
    REDDIT_CLIENT_SECRET: p.REDDIT_CLIENT_SECRET,
    DISCORD_BOT_TOKEN: p.DISCORD_BOT_TOKEN,
    TELEGRAM_BOT_TOKEN: p.TELEGRAM_BOT_TOKEN,
    MASTODON_CLIENT_ID: p.MASTODON_CLIENT_ID,
    MASTODON_CLIENT_SECRET: p.MASTODON_CLIENT_SECRET,
    MASTODON_INSTANCE: p.MASTODON_INSTANCE,
    THREADS_APP_ID: p.THREADS_APP_ID,
    THREADS_APP_SECRET: p.THREADS_APP_SECRET,
    META_APP_ID: p.META_APP_ID,
    META_APP_SECRET: p.META_APP_SECRET,
    INSTAGRAM_APP_APPROVED: p.INSTAGRAM_APP_APPROVED,
    TIKTOK_CLIENT_KEY: p.TIKTOK_CLIENT_KEY,
    TIKTOK_CLIENT_SECRET: p.TIKTOK_CLIENT_SECRET,
    TIKTOK_APP_APPROVED: p.TIKTOK_APP_APPROVED,
    GOOGLE_CLIENT_ID: p.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: p.GOOGLE_CLIENT_SECRET,
    YOUTUBE_APP_APPROVED: p.YOUTUBE_APP_APPROVED,
  };
}
