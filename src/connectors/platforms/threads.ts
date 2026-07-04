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
import { http, requireCred, formEncode, htmlToText } from "../base.js";

/**
 * Threads (Meta) direct connector — OAuth 2.0 on threads.net. Create a Threads
 * app at https://developers.facebook.com/ (Use case: Threads API). Content
 * publishing works for the app OWNER + added testers in dev mode; going live for
 * other customers needs Meta App Review of threads_content_publish.
 *   authorize  https://www.threads.net/oauth/authorize
 *   token      https://graph.threads.net/oauth/access_token
 *   long-lived https://graph.threads.net/access_token?grant_type=th_exchange_token
 *   publish    POST {user}/threads → {user}/threads_publish
 *   insights   {media}/insights?metric=views,likes,replies,reposts,quotes
 */

const GRAPH = "https://graph.threads.net/v1.0";
const SCOPES = ["threads_basic", "threads_content_publish", "threads_manage_insights"];

function creds(ctx: ConnectorContext) {
  return {
    appId: requireCred(ctx.env.THREADS_APP_ID, "THREADS_APP_ID", "developers.facebook.com → Threads app → App ID."),
    appSecret: requireCred(ctx.env.THREADS_APP_SECRET, "THREADS_APP_SECRET", "Threads app → App Secret."),
  };
}

export const threadsConnector: SocialConnector = {
  platform: "threads",
  requiresOwnAppReview: false, // works in dev; App Review needed to scale to other users

  async connectUrl(ctx): Promise<ConnectDescriptor> {
    const { appId } = creds(ctx);
    const state = crypto.randomUUID();
    const url =
      `https://www.threads.net/oauth/authorize?client_id=${encodeURIComponent(appId)}` +
      `&redirect_uri=${encodeURIComponent(ctx.redirectUri)}&scope=${encodeURIComponent(SCOPES.join(","))}` +
      `&response_type=code&state=${state}`;
    return { kind: "oauth", url, state };
  },

  async handleCallback(ctx, params: CallbackParams): Promise<AccountAuth> {
    const { appId, appSecret } = creds(ctx);
    const short = await http<{ access_token: string; user_id: string }>("threads", "https://graph.threads.net/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formEncode({
        client_id: appId,
        client_secret: appSecret,
        grant_type: "authorization_code",
        redirect_uri: ctx.redirectUri,
        code: params.code,
      }),
    });
    // Exchange for a long-lived (60-day) token.
    const long = await http<{ access_token: string; expires_in: number }>(
      "threads",
      `https://graph.threads.net/access_token?grant_type=th_exchange_token&client_secret=${encodeURIComponent(appSecret)}&access_token=${encodeURIComponent(short.access_token)}`,
    );
    const me = await http<{ id: string; username: string; threads_profile_picture_url?: string }>(
      "threads",
      `${GRAPH}/me`,
      { query: { fields: "id,username,threads_profile_picture_url", access_token: long.access_token } },
    );
    return {
      accessToken: long.access_token,
      expiresAt: long.expires_in ? new Date(Date.now() + long.expires_in * 1000) : undefined,
      platformAccountId: me.id,
      meta: { username: me.username, picture: me.threads_profile_picture_url },
    };
  },

  async refresh(_ctx, auth): Promise<AccountAuth> {
    const refreshed = await http<{ access_token: string; expires_in: number }>(
      "threads",
      `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(auth.accessToken)}`,
    );
    return { ...auth, accessToken: refreshed.access_token, expiresAt: new Date(Date.now() + refreshed.expires_in * 1000) };
  },

  async post(_ctx, auth, content: PostContent): Promise<PostResult> {
    const userId = auth.platformAccountId;
    const text = content.text || htmlToText(content.html ?? "");
    const image = content.media?.find((m) => m.type === "image");
    const video = content.media?.find((m) => m.type === "video");

    // 1. Create a media container.
    const createParams: Record<string, string> = { access_token: auth.accessToken, text };
    if (video?.url) {
      createParams.media_type = "VIDEO";
      createParams.video_url = video.url;
    } else if (image?.url) {
      createParams.media_type = "IMAGE";
      createParams.image_url = image.url;
    } else {
      createParams.media_type = "TEXT";
    }
    const container = await http<{ id: string }>("threads", `${GRAPH}/${userId}/threads`, {
      method: "POST",
      query: createParams,
    });

    // 2. Publish the container.
    const published = await http<{ id: string }>("threads", `${GRAPH}/${userId}/threads_publish`, {
      method: "POST",
      query: { creation_id: container.id, access_token: auth.accessToken },
    });

    // 3. Resolve permalink.
    const info = await http<{ permalink?: string }>("threads", `${GRAPH}/${published.id}`, {
      query: { fields: "permalink", access_token: auth.accessToken },
    }).catch(() => ({ permalink: undefined }));

    return { platformPostId: published.id, url: info.permalink, raw: { container, published } };
  },

  // Metrics (Threads insights): views, likes, replies, reposts, quotes. No reach
  // or save metric. See connectors/metrics.ts.
  async getAnalytics(_ctx, auth, ref: PostRef): Promise<NormalizedAnalytics> {
    const data = await http<{ data?: Array<{ name: string; values?: Array<{ value: number }> }> }>(
      "threads",
      `${GRAPH}/${encodeURIComponent(ref.platformPostId)}/insights`,
      { query: { metric: "views,likes,replies,reposts,quotes", access_token: auth.accessToken } },
    );
    const byName: Record<string, number> = {};
    for (const m of data.data ?? []) byName[m.name] = m.values?.[0]?.value ?? 0;
    const metrics: Record<string, number> = {};
    if ("views" in byName) metrics.views = byName.views;
    if ("likes" in byName) metrics.likes = byName.likes;
    if ("replies" in byName) metrics.comments = byName.replies;
    if ("reposts" in byName) metrics.reposts = byName.reposts;
    if ("quotes" in byName) metrics.quotes = byName.quotes;
    metrics.shares = (byName.reposts ?? 0) + (byName.quotes ?? 0);
    return {
      impressions: byName.views,
      likes: byName.likes,
      comments: byName.replies,
      shares: metrics.shares,
      metrics,
      raw: data,
    };
  },
};
