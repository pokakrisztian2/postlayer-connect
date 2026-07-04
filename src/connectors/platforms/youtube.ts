import type {
  SocialConnector,
  ConnectorContext,
  ConnectDescriptor,
  CallbackParams,
  AccountAuth,
  PostContent,
  PostResult,
  PostRef,
  NormalizedAnalytics,
} from "../types.js";
import { http, requireCred, formEncode } from "../base.js";
import { UpstreamError } from "../../lib/errors.js";
import { assertApproved } from "./gated.js";

/**
 * YouTube direct connector (Data API v3). GATED: OAuth + resumable upload code
 * is real, but publishing requires OUR OWN Google project to pass OAuth
 * verification (sensitive/restricted scopes) + a quota increase. Until
 * YOUTUBE_APP_APPROVED=true, post()/analytics throw NotApprovedYetError.
 *   authorize  https://accounts.google.com/o/oauth2/v2/auth
 *   token      https://oauth2.googleapis.com/token
 *   upload     POST https://www.googleapis.com/upload/youtube/v3/videos (resumable)
 *   analytics  GET  https://www.googleapis.com/youtube/v3/videos?part=statistics
 * Register at: https://console.cloud.google.com/apis/credentials
 */

const SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/yt-analytics.readonly", // watch time, impressions, CTR
  "https://www.googleapis.com/auth/userinfo.profile",
];

function creds(ctx: ConnectorContext) {
  return {
    clientId: requireCred(ctx.env.GOOGLE_CLIENT_ID, "GOOGLE_CLIENT_ID", "console.cloud.google.com → Credentials → OAuth client ID."),
    clientSecret: requireCred(ctx.env.GOOGLE_CLIENT_SECRET, "GOOGLE_CLIENT_SECRET", "Same OAuth client — client secret."),
  };
}

export const youtubeConnector: SocialConnector = {
  platform: "youtube",
  requiresOwnAppReview: true,

  async connectUrl(ctx): Promise<ConnectDescriptor> {
    const { clientId } = creds(ctx);
    const state = crypto.randomUUID();
    const url =
      `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(ctx.redirectUri)}&response_type=code&scope=${encodeURIComponent(SCOPES.join(" "))}` +
      `&access_type=offline&prompt=consent&state=${state}`;
    return { kind: "oauth", url, state, note: "Requires our Google project to pass OAuth verification for YouTube scopes." };
  },

  async handleCallback(ctx, params: CallbackParams): Promise<AccountAuth> {
    const { clientId, clientSecret } = creds(ctx);
    const token = await http<{ access_token: string; refresh_token?: string; expires_in: number }>(
      "youtube",
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formEncode({
          code: params.code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: ctx.redirectUri,
          grant_type: "authorization_code",
        }),
      },
    );
    const channel = await http<{ items?: Array<{ id: string; snippet?: { title?: string; thumbnails?: { default?: { url?: string } } } }> }>(
      "youtube",
      "https://www.googleapis.com/youtube/v3/channels",
      { query: { part: "snippet", mine: "true" }, headers: { Authorization: `Bearer ${token.access_token}` } },
    );
    const ch = channel.items?.[0];
    return {
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: new Date(Date.now() + token.expires_in * 1000),
      platformAccountId: ch?.id ?? "",
      meta: { name: ch?.snippet?.title, picture: ch?.snippet?.thumbnails?.default?.url },
    };
  },

  async refresh(ctx, auth): Promise<AccountAuth> {
    if (!auth.refreshToken) throw new UpstreamError("youtube", "no refresh token — reconnect required", 401);
    const { clientId, clientSecret } = creds(ctx);
    const token = await http<{ access_token: string; expires_in: number }>("youtube", "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formEncode({ client_id: clientId, client_secret: clientSecret, grant_type: "refresh_token", refresh_token: auth.refreshToken }),
    });
    return { ...auth, accessToken: token.access_token, expiresAt: new Date(Date.now() + token.expires_in * 1000) };
  },

  async post(ctx, auth, content: PostContent): Promise<PostResult> {
    assertApproved("youtube", ctx.env.YOUTUBE_APP_APPROVED);
    const video = content.media?.find((m) => m.type === "video");
    if (!video) throw new UpstreamError("youtube", "YouTube requires a video asset", 400);
    const bytes = ctx.loadMedia ? (await ctx.loadMedia(video)).bytes : await (await fetch(video.url!)).arrayBuffer();

    const metadata = {
      snippet: { title: (content.text || "Untitled").slice(0, 100), description: content.text ?? "" },
      status: { privacyStatus: "private", selfDeclaredMadeForKids: false },
    };

    // 1. Start a resumable upload session.
    const start = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        "Content-Type": "application/json",
        "X-Upload-Content-Type": video.mime ?? "video/*",
      },
      body: JSON.stringify(metadata),
    });
    if (!start.ok) throw new UpstreamError("youtube", `resumable init → ${start.status}`, start.status, (await start.text()).slice(0, 300));
    const uploadUrl = start.headers.get("location");
    if (!uploadUrl) throw new UpstreamError("youtube", "no resumable upload URL returned", 502);

    // 2. Upload the bytes.
    const put = await fetch(uploadUrl, {
      method: "PUT",
      headers: { Authorization: `Bearer ${auth.accessToken}`, "Content-Type": video.mime ?? "video/*" },
      body: bytes,
    });
    const putText = await put.text();
    if (!put.ok) throw new UpstreamError("youtube", `upload PUT → ${put.status}`, put.status, putText.slice(0, 300));
    const data = JSON.parse(putText) as { id: string };
    return { platformPostId: data.id, url: `https://www.youtube.com/watch?v=${data.id}`, raw: data };
  },

  // Metrics — YouTube is the richest source, from TWO APIs:
  //  1) Data API v3 videos.list?part=statistics → lifetime views/likes/comments.
  //  2) YouTube Analytics API reports.query → watch time (estimatedMinutesWatched),
  //     avg view duration, shares, AND (best-effort) thumbnail impressions + CTR
  //     (impressions, impressionClickThroughRate). The impressions/CTR pull needs
  //     the channel-owner token + yt-analytics.readonly and is swallowed if the
  //     API rejects it, so the core numbers always come back.
  async getAnalytics(ctx, auth, ref: PostRef): Promise<NormalizedAnalytics> {
    assertApproved("youtube", ctx.env.YOUTUBE_APP_APPROVED);
    const authHeader = { Authorization: `Bearer ${auth.accessToken}` };
    const metrics: Record<string, number> = {};

    // 1. Lifetime statistics.
    const stats = await http<{ items?: Array<{ statistics?: { viewCount?: string; likeCount?: string; commentCount?: string } }> }>(
      "youtube",
      "https://www.googleapis.com/youtube/v3/videos",
      { query: { part: "statistics", id: ref.platformPostId }, headers: authHeader },
    );
    const s = stats.items?.[0]?.statistics ?? {};
    if (s.viewCount != null) metrics.views = Number(s.viewCount);
    if (s.likeCount != null) metrics.likes = Number(s.likeCount);
    if (s.commentCount != null) metrics.comments = Number(s.commentCount);

    // 2. Analytics API — watch time + engagement (lifetime window, filtered by video).
    const analyticsBase = "https://youtubeanalytics.googleapis.com/v2/reports";
    const window = { startDate: "2005-02-14", endDate: new Date().toISOString().slice(0, 10) };
    try {
      const core = await http<{ columnHeaders?: Array<{ name: string }>; rows?: number[][] }>("youtube", analyticsBase, {
        query: {
          ids: "channel==MINE",
          ...window,
          metrics: "views,estimatedMinutesWatched,averageViewDuration,shares",
          filters: `video==${ref.platformPostId}`,
        },
        headers: authHeader,
      });
      assignAnalyticsRow(metrics, core, { estimatedMinutesWatched: "watch_time_min", averageViewDuration: "avg_view_seconds", shares: "shares", views: "views" });
    } catch {
      /* Analytics core report unavailable for this token — keep the Data API stats. */
    }

    // 3. Best-effort thumbnail impressions + CTR (may be unsupported → swallow).
    try {
      const reach = await http<{ columnHeaders?: Array<{ name: string }>; rows?: number[][] }>("youtube", analyticsBase, {
        query: {
          ids: "channel==MINE",
          ...window,
          metrics: "impressions,impressionClickThroughRate",
          filters: `video==${ref.platformPostId}`,
        },
        headers: authHeader,
      });
      assignAnalyticsRow(metrics, reach, { impressions: "impressions", impressionClickThroughRate: "ctr" });
    } catch {
      /* impressions/CTR not exposed for this token — omit honestly. */
    }

    return {
      impressions: metrics.impressions ?? metrics.views,
      likes: metrics.likes,
      comments: metrics.comments,
      shares: metrics.shares,
      metrics,
      raw: { statistics: s, analyticsMetrics: metrics },
    };
  },
};

/** Copy named columns from an Analytics API report row into our metric map. */
function assignAnalyticsRow(
  target: Record<string, number>,
  report: { columnHeaders?: Array<{ name: string }>; rows?: number[][] },
  rename: Record<string, string>,
): void {
  const headers = report.columnHeaders ?? [];
  const row = report.rows?.[0];
  if (!row) return;
  headers.forEach((h, i) => {
    const key = rename[h.name];
    if (key && typeof row[i] === "number") target[key] = row[i];
  });
}
