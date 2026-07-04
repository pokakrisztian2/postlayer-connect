import type { Env } from "../env.js";

/**
 * Human-facing catalog for each platform: how you connect, which env vars its
 * developer app needs, and where to register that app. Drives list_platforms
 * and the connect_account guidance. `requiredEnv` is what must be set for a
 * connect to even start; `works` = usable today vs. needs-your-own-approved-app.
 */
export type AuthKind = "oauth" | "credentials" | "key";

export interface PlatformInfo {
  platform: string;
  label: string;
  authKind: AuthKind;
  works: "now" | "needs-your-own-app";
  /** Env vars the connector needs before a connect can start. */
  requiredEnv: string[];
  /** Where to register the developer app. */
  console?: string;
  /** For credential/key connectors: the fields connect_account collects. */
  note?: string;
}

export const PLATFORM_INFO: Record<string, PlatformInfo> = {
  linkedin: {
    platform: "linkedin",
    label: "LinkedIn (personal profile)",
    authKind: "oauth",
    works: "now",
    requiredEnv: ["LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET"],
    console: "https://www.linkedin.com/developers/apps",
    note: "Add the 'Sign In with LinkedIn using OpenID Connect' + 'Share on LinkedIn' products.",
  },
  x: {
    platform: "x",
    label: "X / Twitter",
    authKind: "oauth",
    works: "now",
    requiredEnv: ["X_API_KEY", "X_API_SECRET"],
    console: "https://developer.x.com/en/portal/dashboard",
    note: "App must have Read+Write. Uses OAuth 1.0a user context.",
  },
  reddit: {
    platform: "reddit",
    label: "Reddit",
    authKind: "oauth",
    works: "now",
    requiredEnv: ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET"],
    console: "https://www.reddit.com/prefs/apps",
    note: "Create an app of type 'web app'. Posting needs settings.subreddit + settings.title.",
  },
  mastodon: {
    platform: "mastodon",
    label: "Mastodon",
    authKind: "oauth",
    works: "now",
    requiredEnv: ["MASTODON_CLIENT_ID", "MASTODON_CLIENT_SECRET"],
    console: "your instance -> Preferences -> Development",
    note: "Set MASTODON_INSTANCE (default https://mastodon.social).",
  },
  bluesky: {
    platform: "bluesky",
    label: "Bluesky (AT Protocol)",
    authKind: "credentials",
    works: "now",
    requiredEnv: [],
    note: "No app to register. Connect with fields: service (default https://bsky.social), identifier (handle/email), password (an App Password from Settings -> App Passwords).",
  },
  nostr: {
    platform: "nostr",
    label: "Nostr",
    authKind: "key",
    works: "now",
    requiredEnv: [],
    note: "No app to register. Connect with fields: privateKey (nsec or hex), relays (comma separated).",
  },
  discord: {
    platform: "discord",
    label: "Discord (bot -> channel)",
    authKind: "credentials",
    works: "now",
    requiredEnv: ["DISCORD_BOT_TOKEN"],
    console: "https://discord.com/developers/applications",
    note: "Invite the bot with Send Messages, then connect with field: channelId.",
  },
  telegram: {
    platform: "telegram",
    label: "Telegram (bot -> channel)",
    authKind: "credentials",
    works: "now",
    requiredEnv: ["TELEGRAM_BOT_TOKEN"],
    console: "@BotFather in Telegram",
    note: "Add the bot as a channel admin, then connect with field: chat (@username or chat id).",
  },
  threads: {
    platform: "threads",
    label: "Threads (Meta)",
    authKind: "oauth",
    works: "now",
    requiredEnv: ["THREADS_APP_ID", "THREADS_APP_SECRET"],
    console: "https://developers.facebook.com",
    note: "Works for you + testers in dev mode; scaling to other users needs Meta App Review of threads_content_publish.",
  },
  instagram: {
    platform: "instagram",
    label: "Instagram (Business, via Facebook Graph)",
    authKind: "oauth",
    works: "needs-your-own-app",
    requiredEnv: ["META_APP_ID", "META_APP_SECRET"],
    console: "https://developers.facebook.com/apps",
    note: "Publishing needs Meta App Review + Business Verification. Then set INSTAGRAM_APP_APPROVED=true.",
  },
  tiktok: {
    platform: "tiktok",
    label: "TikTok",
    authKind: "oauth",
    works: "needs-your-own-app",
    requiredEnv: ["TIKTOK_CLIENT_KEY", "TIKTOK_CLIENT_SECRET"],
    console: "https://developers.tiktok.com/apps",
    note: "Direct posting needs the Content Posting API audit. Then set TIKTOK_APP_APPROVED=true.",
  },
  youtube: {
    platform: "youtube",
    label: "YouTube (Data API v3)",
    authKind: "oauth",
    works: "needs-your-own-app",
    requiredEnv: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
    console: "https://console.cloud.google.com/apis/credentials",
    note: "Uploading needs Google OAuth verification for sensitive scopes + quota. Then set YOUTUBE_APP_APPROVED=true.",
  },
};

/** True when every required env var for this platform is set. */
export function credsPresent(info: PlatformInfo, env: Env): boolean {
  return info.requiredEnv.every((k) => Boolean((env as unknown as Record<string, string | undefined>)[k]));
}
