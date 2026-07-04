import type { Env } from "../env.js";

/**
 * The direct social-platform connector contract. Every connector knows four
 * things: how to start an OAuth/credential connect, how to finish it (return
 * tokens), how to publish content, and how to read analytics back. Each
 * connector depends on YOUR OWN developer-app credentials (env vars).
 *
 * Adapted from the Postlayer Cloudflare Worker build to run on plain Node — the
 * only shape change is MediaItem (local file `path` instead of an R2 object key).
 */

/** A single media asset attached to a post. A local file path or a public URL. */
export interface MediaItem {
  type: "image" | "video";
  /** Absolute (or cwd-relative) local file path. Read from disk at post time. */
  path?: string;
  /** Public HTTPS URL — most platform APIs can fetch media by URL. */
  url?: string;
  alt?: string;
  mime?: string;
  /** Video thumbnail URL (platforms that require one, e.g. some IG/TikTok flows). */
  thumbnailUrl?: string;
}

/** The content to publish. Connectors format it per-platform. */
export interface PostContent {
  /** Plain-text body (connectors that want HTML derive from `html`). */
  text: string;
  /** Optional rich HTML (LinkedIn / Threads editors accept limited HTML). */
  html?: string;
  media?: MediaItem[];
  /** Per-platform settings: subreddit, telegram silent, x reply-settings, etc. */
  settings?: Record<string, unknown>;
}

/** Result of a successful publish. */
export interface PostResult {
  /** The platform's own id for the created post. */
  platformPostId: string;
  /** Canonical URL of the live post, if the API returns/derives one. */
  url?: string;
  /** Full raw platform payload (kept for debugging / reconciliation). */
  raw?: unknown;
}

/**
 * Normalized analytics. Two layers:
 *  - the 6 COMMON fields (impressions/likes/comments/shares/saves/clicks),
 *    filled where a platform has them;
 *  - `metrics`: a FLEXIBLE metric_name -> value map holding the FULL, platform-
 *    specific set (e.g. YouTube estimatedMinutesWatched, X bookmarks, IG
 *    total_interactions), so each platform's real fields fit without churn.
 * A missing key = the platform does not expose that metric (never faked/zeroed).
 * See `metrics.ts` PLATFORM_METRICS for exactly what each platform returns.
 */
export interface NormalizedAnalytics {
  impressions?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  saves?: number;
  clicks?: number;
  /** Channel-level (only meaningful for getChannelAnalytics). */
  followers?: number;
  engagement?: number;
  /** Full platform-specific metric_name -> value map (the superset). */
  metrics?: Record<string, number>;
  /** Full raw payload — never dropped. */
  raw: unknown;
}

/** The stored, decrypted auth for one connected account. */
export interface AccountAuth {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: Date;
  /** The platform's own account/user/page/channel id. */
  platformAccountId: string;
  /** Extra per-platform state (mastodon/bluesky instance URL, telegram chat id...). */
  meta?: Record<string, unknown>;
}

/** A field a credential-based connector needs the user to supply (Bluesky, Nostr...). */
export interface ConnectField {
  key: string;
  label: string;
  type: "text" | "password";
  placeholder?: string;
  defaultValue?: string;
}

/**
 * What `connectUrl` returns. OAuth connectors return a redirect `url` (+ state
 * to persist); credential connectors return a `fields` descriptor to collect,
 * which is then passed back to `handleCallback` as JSON in `code`.
 */
export interface ConnectDescriptor {
  kind: "oauth" | "credentials";
  /** oauth: the provider authorization URL to open. */
  url?: string;
  /** oauth: anti-CSRF state to persist and match on callback. */
  state?: string;
  /** oauth: PKCE verifier / OAuth1 token-secret to persist alongside state. */
  codeVerifier?: string;
  /** credentials: the fields to collect. */
  fields?: ConnectField[];
  /** Human note (e.g. "connect the bot to your channel first"). */
  note?: string;
}

/** Parameters handed to `handleCallback`. */
export interface CallbackParams {
  /** OAuth: the `code` query param. Credentials: JSON.stringify of the field values. */
  code: string;
  /** OAuth: the `state` echoed back by the provider. */
  state?: string;
  /** OAuth: the PKCE verifier / OAuth1 secret persisted at connectUrl time. */
  codeVerifier?: string;
  /** Extra state persisted at connectUrl time (e.g. mastodon instance). */
  meta?: Record<string, unknown>;
}

/** Everything a connector needs at runtime. */
export interface ConnectorContext {
  env: Env;
  /** The full callback URL the provider must redirect back to. */
  redirectUri: string;
  /** Resolve a MediaItem to bytes (used by connectors that upload raw). */
  loadMedia?: (item: MediaItem) => Promise<{ bytes: ArrayBuffer; mime: string; filename: string }>;
}

/** A reference to a published post, for analytics. */
export interface PostRef {
  platformPostId: string;
  /** Some analytics APIs need the account/channel id too. */
  platformAccountId?: string;
  meta?: Record<string, unknown>;
}

/**
 * A "plug" engage action — an automatic action on YOUR OWN post after it
 * publishes. Own accounts only; never engage strangers' content.
 *   comment — post a first/follow-up comment or reply (X thread, LinkedIn reply).
 *   like    — like your own post.
 *   repost  — repost/boost/reshare your own post.
 */
export type PlugActionKind = "comment" | "like" | "repost";

export interface PlugAction {
  kind: PlugActionKind;
  /** Your own post to act on. */
  ref: PostRef;
  /** Comment/reply body (required for kind "comment"). */
  text?: string;
}

export interface PlugActionResult {
  actionKind: PlugActionKind;
  resultId?: string;
  url?: string;
  raw?: unknown;
}

export interface SocialConnector {
  readonly platform: string;
  /**
   * True for platforms that require YOUR OWN reviewed developer app before the
   * platform will allow publishing (Instagram, TikTok, YouTube). Code is real;
   * `post()`/`getAnalytics()` throw NotApprovedYetError until the gate flips.
   */
  readonly requiresOwnAppReview: boolean;

  /** Begin a connect. OAuth -> a redirect URL; credentials -> a field list. */
  connectUrl(ctx: ConnectorContext, customerId: string): Promise<ConnectDescriptor>;

  /** Finish a connect: exchange the code / validate credentials -> tokens. */
  handleCallback(ctx: ConnectorContext, params: CallbackParams): Promise<AccountAuth>;

  /** Refresh an expiring access token (if the platform supports it). */
  refresh?(ctx: ConnectorContext, auth: AccountAuth): Promise<AccountAuth>;

  /** Publish content. Returns the platform post id + url. */
  post(ctx: ConnectorContext, auth: AccountAuth, content: PostContent): Promise<PostResult>;

  /** Read per-post analytics, normalized. */
  getAnalytics(ctx: ConnectorContext, auth: AccountAuth, ref: PostRef): Promise<NormalizedAnalytics>;

  /** Read channel-level analytics (followers etc.), normalized. Optional. */
  getChannelAnalytics?(ctx: ConnectorContext, auth: AccountAuth): Promise<NormalizedAnalytics>;

  /**
   * Run a plug engage action (auto-comment / auto-like / auto-repost) on YOUR
   * OWN post. Optional. Own accounts only.
   */
  engage?(ctx: ConnectorContext, auth: AccountAuth, action: PlugAction): Promise<PlugActionResult>;
}
