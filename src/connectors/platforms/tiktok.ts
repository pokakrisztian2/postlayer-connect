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
 * TikTok direct connector (Content Posting API). GATED: OAuth + publish code is
 * real, but direct posting requires OUR OWN app to pass the TikTok Content
 * Posting API audit. Until TIKTOK_APP_APPROVED=true, post()/analytics throw
 * NotApprovedYetError.
 *   authorize  https://www.tiktok.com/v2/auth/authorize/
 *   token      https://open.tiktokapis.com/v2/oauth/token/
 *   publish    https://open.tiktokapis.com/v2/post/publish/video/init/  (PULL_FROM_URL)
 *   status     https://open.tiktokapis.com/v2/post/publish/status/fetch/
 *   analytics  https://open.tiktokapis.com/v2/video/query/
 * Register at: https://developers.tiktok.com/apps
 */

const API = "https://open.tiktokapis.com/v2";
const SCOPES = ["user.info.basic", "video.publish", "video.upload"];

function creds(ctx: ConnectorContext) {
  return {
    clientKey: requireCred(ctx.env.TIKTOK_CLIENT_KEY, "TIKTOK_CLIENT_KEY", "developers.tiktok.com → app → Client key."),
    clientSecret: requireCred(ctx.env.TIKTOK_CLIENT_SECRET, "TIKTOK_CLIENT_SECRET", "TikTok app → Client secret."),
  };
}

export const tiktokConnector: SocialConnector = {
  platform: "tiktok",
  requiresOwnAppReview: true,

  async connectUrl(ctx): Promise<ConnectDescriptor> {
    const { clientKey } = creds(ctx);
    const state = crypto.randomUUID();
    const url =
      `https://www.tiktok.com/v2/auth/authorize/?client_key=${encodeURIComponent(clientKey)}` +
      `&scope=${encodeURIComponent(SCOPES.join(","))}&response_type=code` +
      `&redirect_uri=${encodeURIComponent(ctx.redirectUri)}&state=${state}`;
    return { kind: "oauth", url, state, note: "Requires our TikTok app to pass the Content Posting API audit." };
  },

  async handleCallback(ctx, params: CallbackParams): Promise<AccountAuth> {
    const { clientKey, clientSecret } = creds(ctx);
    const token = await http<{ access_token: string; refresh_token?: string; expires_in: number; open_id: string }>(
      "tiktok",
      `${API}/oauth/token/`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formEncode({
          client_key: clientKey,
          client_secret: clientSecret,
          code: params.code,
          grant_type: "authorization_code",
          redirect_uri: ctx.redirectUri,
        }),
      },
    );
    const info = await http<{ data?: { user?: { display_name?: string; avatar_url?: string; username?: string } } }>(
      "tiktok",
      `${API}/user/info/`,
      { query: { fields: "open_id,display_name,avatar_url,username" }, headers: { Authorization: `Bearer ${token.access_token}` } },
    );
    return {
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : undefined,
      platformAccountId: token.open_id,
      meta: { username: info.data?.user?.username, name: info.data?.user?.display_name, picture: info.data?.user?.avatar_url },
    };
  },

  async refresh(ctx, auth): Promise<AccountAuth> {
    if (!auth.refreshToken) throw new UpstreamError("tiktok", "no refresh token — reconnect required", 401);
    const { clientKey, clientSecret } = creds(ctx);
    const token = await http<{ access_token: string; refresh_token?: string; expires_in: number }>("tiktok", `${API}/oauth/token/`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formEncode({ client_key: clientKey, client_secret: clientSecret, grant_type: "refresh_token", refresh_token: auth.refreshToken }),
    });
    return {
      ...auth,
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? auth.refreshToken,
      expiresAt: new Date(Date.now() + token.expires_in * 1000),
    };
  },

  async post(ctx, auth, content: PostContent): Promise<PostResult> {
    assertApproved("tiktok", ctx.env.TIKTOK_APP_APPROVED);
    const video = content.media?.find((m) => m.type === "video");
    if (!video?.url) throw new UpstreamError("tiktok", "TikTok requires a public video URL (PULL_FROM_URL)", 400);
    const title = (content.text || "").slice(0, 2200);

    // Direct post via PULL_FROM_URL (URL domain must be verified on the app).
    const init = await http<{ data?: { publish_id: string }; error?: { code: string; message: string } }>(
      "tiktok",
      `${API}/post/publish/video/init/`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${auth.accessToken}` },
        json: {
          post_info: { title, privacy_level: "SELF_ONLY", disable_comment: false },
          source_info: { source: "PULL_FROM_URL", video_url: video.url },
        },
      },
    );
    if (!init.data?.publish_id) throw new UpstreamError("tiktok", `init failed: ${JSON.stringify(init.error)}`, 502);
    return { platformPostId: init.data.publish_id, raw: init };
  },

  // Metrics (TikTok Display API video/query): view_count, like_count,
  // comment_count, share_count. The Display API exposes NO watch-time, retention,
  // FYP/traffic-source, or reach data — those need the Research API (not granted
  // to posting apps). We map view_count → `views` (not true impressions).
  async getAnalytics(ctx, auth, ref: PostRef): Promise<NormalizedAnalytics> {
    assertApproved("tiktok", ctx.env.TIKTOK_APP_APPROVED);
    const data = await http<{
      data?: { videos?: Array<{ like_count?: number; comment_count?: number; share_count?: number; view_count?: number }> };
    }>("tiktok", `${API}/video/query/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      query: { fields: "id,like_count,comment_count,share_count,view_count" },
      json: { filters: { video_ids: [ref.platformPostId] } },
    });
    const v = data.data?.videos?.[0] ?? {};
    const metrics: Record<string, number> = {};
    if (v.view_count != null) metrics.views = v.view_count;
    if (v.like_count != null) metrics.likes = v.like_count;
    if (v.comment_count != null) metrics.comments = v.comment_count;
    if (v.share_count != null) metrics.shares = v.share_count;
    return { likes: v.like_count, comments: v.comment_count, shares: v.share_count, impressions: v.view_count, metrics, raw: data };
  },
};
