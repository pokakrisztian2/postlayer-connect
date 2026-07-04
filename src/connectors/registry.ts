import type { SocialConnector } from "./types.js";
import { linkedinConnector } from "./platforms/linkedin.js";
import { xConnector } from "./platforms/x.js";
import { mastodonConnector } from "./platforms/mastodon.js";
import { blueskyConnector } from "./platforms/bluesky.js";
import { discordConnector } from "./platforms/discord.js";
import { telegramConnector } from "./platforms/telegram.js";
import { redditConnector } from "./platforms/reddit.js";
import { nostrConnector } from "./platforms/nostr.js";
import { threadsConnector } from "./platforms/threads.js";
import { instagramConnector } from "./platforms/instagram.js";
import { tiktokConnector } from "./platforms/tiktok.js";
import { youtubeConnector } from "./platforms/youtube.js";

/**
 * The direct-connector registry. Maps a platform id → OUR OWN connector.
 * Platforms not listed here have no direct connector yet and fall back to Postiz
 * (when CONNECTOR_MODE allows). Adding a network = one import + one map entry.
 */
const CONNECTORS: Record<string, SocialConnector> = {
  linkedin: linkedinConnector,
  x: xConnector,
  mastodon: mastodonConnector,
  bluesky: blueskyConnector,
  discord: discordConnector,
  telegram: telegramConnector,
  reddit: redditConnector,
  nostr: nostrConnector,
  threads: threadsConnector,
  instagram: instagramConnector,
  tiktok: tiktokConnector,
  youtube: youtubeConnector,
};

export function getConnector(platform: string): SocialConnector | undefined {
  return CONNECTORS[platform];
}

export function hasConnector(platform: string): boolean {
  return platform in CONNECTORS;
}

/** All platforms with a direct connector + whether they need our own app review. */
export function listConnectors(): Array<{ platform: string; requiresOwnAppReview: boolean }> {
  return Object.values(CONNECTORS).map((c) => ({ platform: c.platform, requiresOwnAppReview: c.requiresOwnAppReview }));
}
