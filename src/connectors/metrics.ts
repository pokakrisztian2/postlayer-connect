/**
 * Per-platform post-analytics capability map. Load-bearing: the learning layer
 * reads this to know WHICH signal exists per platform (a missing metric is not a
 * zero — it does not exist), so it never compares apples to oranges across
 * networks. Verified against each platform's current official docs (see the URL
 * per entry). Each connector's getAnalytics fills `NormalizedAnalytics.metrics`
 * with the `available` keys below; anything in `unavailable` is never returned.
 *
 * `available` uses OUR canonical metric names (also the metrics_json keys):
 *   impressions, reach, views, likes, comments, shares, saves, bookmarks,
 *   quotes, reposts, clicks, watch_time_min, avg_view_seconds, ctr, engagement.
 */
export interface PlatformMetricSupport {
  /** Canonical metric names this platform actually returns per post. */
  available: string[];
  /** Notable metrics this platform does NOT expose per post (honesty for the model). */
  unavailable: string[];
  /** The endpoint the connector calls. */
  endpoint: string;
  /** Official docs the endpoint + field set was verified against. */
  docs: string;
  notes?: string;
}

export const PLATFORM_METRICS: Record<string, PlatformMetricSupport> = {
  instagram: {
    available: ["reach", "views", "likes", "comments", "shares", "saves", "total_interactions"],
    unavailable: ["impressions", "clicks"], // `impressions` deprecated → `views` (Graph API v22, media after Jul 2024)
    endpoint: "GET /{ig-media-id}/insights?metric=reach,likes,comments,saved,shares,views,total_interactions",
    docs: "https://developers.facebook.com/docs/instagram-platform/api-reference/instagram-media/insights",
    notes: "Reels add plays/video views under `views` + watch-time metrics when the media is a reel.",
  },
  tiktok: {
    available: ["views", "likes", "comments", "shares"],
    unavailable: ["watch_time_min", "avg_view_seconds", "reach", "impressions", "saves"], // Display API gives none of these; no FYP/watch-time
    endpoint: "POST /v2/video/query/?fields=id,view_count,like_count,comment_count,share_count",
    docs: "https://developers.tiktok.com/doc/display-api-video-query",
    notes: "Display API only. Full watch-time/FYP data needs the (separate) Research API, not available to us.",
  },
  youtube: {
    available: ["views", "likes", "comments", "shares", "watch_time_min", "avg_view_seconds", "impressions", "ctr"],
    unavailable: ["reach", "saves", "bookmarks"],
    endpoint:
      "GET youtube/v3/videos?part=statistics (views/likes/comments) + youtubeAnalytics.reports.query (watch time, impressions, CTR)",
    docs: "https://developers.google.com/youtube/analytics/metrics",
    notes:
      "Richest. Data API v3 gives lifetime view/like/comment counts; the Analytics API gives watch time, " +
      "avg view duration, thumbnail impressions + impressionClickThroughRate (needs yt-analytics.readonly + channel owner).",
  },
  x: {
    available: ["impressions", "likes", "comments", "reposts", "quotes", "shares", "bookmarks", "clicks"],
    unavailable: ["reach", "saves", "watch_time_min"],
    endpoint: "GET /2/tweets/:id?tweet.fields=public_metrics,non_public_metrics,organic_metrics",
    docs: "https://docs.x.com/x-api/posts/post-lookup/introduction",
    notes:
      "Owned-post metrics: public_metrics (impression_count, like/reply/retweet/quote/bookmark counts); " +
      "non_public/organic add url_link_clicks + user_profile_clicks (require the author's user-context token).",
  },
  linkedin: {
    available: ["likes", "comments"],
    unavailable: ["impressions", "shares", "clicks", "reach", "saves"], // member posts: impressions NOT exposed (org-only)
    endpoint: "GET /rest/socialActions/{urn}",
    docs: "https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/network-update-social-actions",
    notes:
      "Per-post impressions/engagement are ONLY available for organization posts " +
      "(organizationalEntityShareStatistics). Personal-profile posts expose likes + comments only.",
  },
  threads: {
    available: ["views", "likes", "comments", "reposts", "quotes", "shares"],
    unavailable: ["reach", "saves", "clicks"],
    endpoint: "GET /{media-id}/insights?metric=views,likes,replies,reposts,quotes",
    docs: "https://developers.facebook.com/docs/threads/insights",
  },
  mastodon: {
    available: ["likes", "shares", "comments"], // favourites, reblogs, replies
    unavailable: ["impressions", "reach", "views", "saves", "clicks"],
    endpoint: "GET /api/v1/statuses/{id}",
    docs: "https://docs.joinmastodon.org/methods/statuses/",
    notes: "Mastodon exposes only counts a status carries; no impression/reach concept.",
  },
  bluesky: {
    available: ["likes", "reposts", "shares", "comments", "quotes"],
    unavailable: ["impressions", "reach", "views", "saves", "clicks"],
    endpoint: "GET /xrpc/app.bsky.feed.getPostThread",
    docs: "https://docs.bsky.app/docs/api/app-bsky-feed-get-post-thread",
  },
  reddit: {
    available: ["likes", "comments", "shares"], // score (ups), num_comments, num_crossposts
    unavailable: ["impressions", "reach", "views", "saves", "clicks"],
    endpoint: "GET /api/info?id=t3_{id}",
    docs: "https://www.reddit.com/dev/api/#GET_api_info",
    notes: "`likes` = net score (ups). Reddit hides raw view counts from the public API.",
  },
  discord: {
    available: ["likes"], // sum of reaction counts
    unavailable: ["impressions", "reach", "views", "comments", "shares", "saves", "clicks"],
    endpoint: "GET /channels/{channel}/messages/{id}",
    docs: "https://discord.com/developers/docs/resources/message#get-channel-message",
    notes: "No native post analytics; we surface total reaction count as a soft engagement signal.",
  },
  telegram: {
    available: [],
    unavailable: ["impressions", "views", "likes", "comments", "shares", "reach", "clicks"],
    endpoint: "n/a",
    docs: "https://core.telegram.org/bots/api",
    notes: "The Bot API exposes no per-post view/reaction data to bots. Honest empty snapshot.",
  },
  nostr: {
    available: [],
    unavailable: ["impressions", "views", "likes", "comments", "shares", "reach", "clicks"],
    endpoint: "n/a",
    docs: "https://github.com/nostr-protocol/nips",
    notes: "Reactions are scattered across relays with no canonical count. Honest empty snapshot.",
  },
};

export function metricSupport(platform: string): PlatformMetricSupport | undefined {
  return PLATFORM_METRICS[platform];
}
