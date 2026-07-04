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
import { http, requireCred, htmlToText } from "../base.js";
import { UpstreamError } from "../../lib/errors.js";
import { assertApproved } from "./gated.js";

/**
 * Instagram direct connector (via the Facebook Graph API + an IG Business
 * account). GATED: the OAuth + publish + insights code is real and correct, but
 * publishing on behalf of customers requires OUR OWN Meta app to pass App Review
 * + Business Verification. Until INSTAGRAM_APP_APPROVED=true, post()/analytics
 * throw NotApprovedYetError (never a fake success).
 *   authorize  https://www.facebook.com/v20.0/dialog/oauth
 *   token      https://graph.facebook.com/v20.0/oauth/access_token
 *   publish    POST {ig-user}/media → {ig-user}/media_publish
 *   insights   {media}/insights?metric=views,reach,saved,likes,comments,shares
 * Register at: https://developers.facebook.com/apps
 */

const GRAPH = "https://graph.facebook.com/v20.0";
const SCOPES = [
  "instagram_basic",
  "pages_show_list",
  "pages_read_engagement",
  "business_management",
  "instagram_content_publish",
  "instagram_manage_comments",
  "instagram_manage_insights",
];

function creds(ctx: ConnectorContext) {
  return {
    appId: requireCred(ctx.env.META_APP_ID, "META_APP_ID", "developers.facebook.com → app → Settings → Basic (App ID)."),
    appSecret: requireCred(ctx.env.META_APP_SECRET, "META_APP_SECRET", "Meta app → Settings → Basic (App Secret)."),
  };
}

export const instagramConnector: SocialConnector = {
  platform: "instagram",
  requiresOwnAppReview: true,

  async connectUrl(ctx): Promise<ConnectDescriptor> {
    const { appId } = creds(ctx);
    const state = crypto.randomUUID();
    const url =
      `https://www.facebook.com/v20.0/dialog/oauth?client_id=${encodeURIComponent(appId)}` +
      `&redirect_uri=${encodeURIComponent(ctx.redirectUri)}&scope=${encodeURIComponent(SCOPES.join(","))}` +
      `&response_type=code&state=${state}`;
    return { kind: "oauth", url, state, note: "Requires our approved Meta app (Business Verification + App Review)." };
  },

  async handleCallback(ctx, params: CallbackParams): Promise<AccountAuth> {
    const { appId, appSecret } = creds(ctx);
    const short = await http<{ access_token: string }>("instagram", `${GRAPH}/oauth/access_token`, {
      query: { client_id: appId, client_secret: appSecret, redirect_uri: ctx.redirectUri, code: params.code },
    });
    const long = await http<{ access_token: string; expires_in?: number }>("instagram", `${GRAPH}/oauth/access_token`, {
      query: { grant_type: "fb_exchange_token", client_id: appId, client_secret: appSecret, fb_exchange_token: short.access_token },
    });
    // Find the IG business account behind the user's first eligible Page.
    const pages = await http<{
      data: Array<{ id: string; name: string; access_token: string; instagram_business_account?: { id: string } }>;
    }>("instagram", `${GRAPH}/me/accounts`, {
      query: { fields: "id,name,access_token,instagram_business_account", access_token: long.access_token, limit: 100 },
    });
    const page = pages.data.find((p) => p.instagram_business_account);
    if (!page?.instagram_business_account) {
      throw new UpstreamError("instagram", "no Instagram Business account linked to a managed Facebook Page", 400);
    }
    const igId = page.instagram_business_account.id;
    const profile = await http<{ username?: string; profile_picture_url?: string }>("instagram", `${GRAPH}/${igId}`, {
      query: { fields: "username,profile_picture_url", access_token: page.access_token },
    });
    return {
      accessToken: page.access_token, // Page token is what publishes IG media
      expiresAt: long.expires_in ? new Date(Date.now() + long.expires_in * 1000) : undefined,
      platformAccountId: igId,
      meta: { username: profile.username, picture: profile.profile_picture_url, pageId: page.id, userToken: long.access_token },
    };
  },

  async post(ctx, auth, content: PostContent): Promise<PostResult> {
    assertApproved("instagram", ctx.env.INSTAGRAM_APP_APPROVED);
    const igId = auth.platformAccountId;
    const caption = content.text || htmlToText(content.html ?? "");
    const image = content.media?.find((m) => m.type === "image");
    const video = content.media?.find((m) => m.type === "video");
    if (!image && !video) throw new UpstreamError("instagram", "Instagram requires at least one image or video", 400);

    // 1. Create the media container.
    const createParams: Record<string, string> = { access_token: auth.accessToken, caption };
    if (video?.url) {
      createParams.media_type = "REELS";
      createParams.video_url = video.url;
    } else if (image?.url) {
      createParams.image_url = image.url;
    }
    const container = await http<{ id: string }>("instagram", `${GRAPH}/${igId}/media`, { method: "POST", query: createParams });

    // 2. Publish it.
    const published = await http<{ id: string }>("instagram", `${GRAPH}/${igId}/media_publish`, {
      method: "POST",
      query: { creation_id: container.id, access_token: auth.accessToken },
    });
    const info = await http<{ permalink?: string }>("instagram", `${GRAPH}/${published.id}`, {
      query: { fields: "permalink", access_token: auth.accessToken },
    }).catch(() => ({ permalink: undefined }));
    return { platformPostId: published.id, url: info.permalink, raw: { container, published } };
  },

  // Metrics (IG Graph API media insights, v20+): reach, views (replaces the
  // deprecated `impressions` for media created after Jul 2024), likes, comments,
  // shares, saved, total_interactions. Reels also surface video views under
  // `views`. IG does NOT expose link clicks per media. See connectors/metrics.ts.
  async getAnalytics(ctx, auth, ref: PostRef): Promise<NormalizedAnalytics> {
    assertApproved("instagram", ctx.env.INSTAGRAM_APP_APPROVED);
    const data = await http<{ data?: Array<{ name: string; values?: Array<{ value: number }> }> }>(
      "instagram",
      `${GRAPH}/${encodeURIComponent(ref.platformPostId)}/insights`,
      { query: { metric: "reach,likes,comments,saved,shares,views,total_interactions", access_token: auth.accessToken } },
    );
    const byName: Record<string, number> = {};
    for (const m of data.data ?? []) byName[m.name] = m.values?.[0]?.value ?? 0;
    const metrics: Record<string, number> = {};
    if ("reach" in byName) metrics.reach = byName.reach;
    if ("views" in byName) metrics.views = byName.views;
    if ("likes" in byName) metrics.likes = byName.likes;
    if ("comments" in byName) metrics.comments = byName.comments;
    if ("shares" in byName) metrics.shares = byName.shares;
    if ("saved" in byName) metrics.saves = byName.saved;
    if ("total_interactions" in byName) metrics.total_interactions = byName.total_interactions;
    return {
      impressions: metrics.views ?? metrics.reach, // IG deprecated true impressions → use views/reach
      likes: metrics.likes,
      comments: metrics.comments,
      shares: metrics.shares,
      saves: metrics.saves,
      metrics,
      raw: data,
    };
  },
};
