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
import { UpstreamError } from "../../lib/errors.js";

/**
 * Reddit direct connector — OAuth 2.0 (permanent). Create an app (type "web app")
 * at https://www.reddit.com/prefs/apps. Reddit requires a descriptive User-Agent.
 *   authorize  https://www.reddit.com/api/v1/authorize
 *   token      https://www.reddit.com/api/v1/access_token   (HTTP Basic auth)
 *   submit     https://oauth.reddit.com/api/submit
 *   info       https://oauth.reddit.com/api/info
 * The target subreddit + title come from content.settings.
 */

const SCOPES = ["identity", "submit", "read", "flair"];
const UA = "web:postlayer:v1 (by /u/postlayer)";

function creds(ctx: ConnectorContext) {
  return {
    clientId: requireCred(ctx.env.REDDIT_CLIENT_ID, "REDDIT_CLIENT_ID", "reddit.com/prefs/apps → create app (web app)."),
    clientSecret: requireCred(ctx.env.REDDIT_CLIENT_SECRET, "REDDIT_CLIENT_SECRET", "The 'secret' from the same Reddit app."),
  };
}
function basicAuth(ctx: ConnectorContext): string {
  const { clientId, clientSecret } = creds(ctx);
  return "Basic " + btoa(`${clientId}:${clientSecret}`);
}

export const redditConnector: SocialConnector = {
  platform: "reddit",
  requiresOwnAppReview: false,

  async connectUrl(ctx): Promise<ConnectDescriptor> {
    const { clientId } = creds(ctx);
    const state = crypto.randomUUID();
    const url =
      `https://www.reddit.com/api/v1/authorize?client_id=${encodeURIComponent(clientId)}&response_type=code` +
      `&state=${state}&redirect_uri=${encodeURIComponent(ctx.redirectUri)}&duration=permanent&scope=${encodeURIComponent(SCOPES.join(" "))}`;
    return { kind: "oauth", url, state };
  },

  async handleCallback(ctx, params: CallbackParams): Promise<AccountAuth> {
    const token = await http<{ access_token: string; refresh_token?: string; expires_in: number }>(
      "reddit",
      "https://www.reddit.com/api/v1/access_token",
      {
        method: "POST",
        headers: { Authorization: basicAuth(ctx), "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA },
        body: formEncode({ grant_type: "authorization_code", code: params.code, redirect_uri: ctx.redirectUri }),
      },
    );
    const me = await http<{ id: string; name: string; icon_img?: string }>("reddit", "https://oauth.reddit.com/api/v1/me", {
      headers: { Authorization: `Bearer ${token.access_token}`, "User-Agent": UA },
    });
    return {
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : undefined,
      platformAccountId: me.id,
      meta: { username: me.name, picture: me.icon_img },
    };
  },

  async refresh(ctx, auth): Promise<AccountAuth> {
    if (!auth.refreshToken) throw new UpstreamError("reddit", "no refresh token — reconnect required", 401);
    const token = await http<{ access_token: string; expires_in: number }>("reddit", "https://www.reddit.com/api/v1/access_token", {
      method: "POST",
      headers: { Authorization: basicAuth(ctx), "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA },
      body: formEncode({ grant_type: "refresh_token", refresh_token: auth.refreshToken }),
    });
    return { ...auth, accessToken: token.access_token, expiresAt: new Date(Date.now() + token.expires_in * 1000) };
  },

  async post(_ctx, auth, content: PostContent): Promise<PostResult> {
    const settings = (content.settings ?? {}) as { subreddit?: string; title?: string; url?: string };
    const subreddit = (settings.subreddit ?? "").replace(/^r\//, "");
    if (!subreddit) throw new UpstreamError("reddit", "settings.subreddit is required", 400);
    const title = settings.title ?? (content.text || htmlToText(content.html ?? "")).slice(0, 300);
    const isLink = Boolean(settings.url);
    const form: Record<string, string> = {
      sr: subreddit,
      title,
      kind: isLink ? "link" : "self",
      api_type: "json",
      resubmit: "true",
      sendreplies: "true",
    };
    if (isLink) form.url = settings.url!;
    else form.text = content.text || htmlToText(content.html ?? "");

    const res = await http<{ json: { errors: unknown[]; data?: { id: string; name: string; url: string } } }>(
      "reddit",
      "https://oauth.reddit.com/api/submit",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${auth.accessToken}`, "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA },
        body: formEncode(form),
      },
    );
    if (res.json.errors?.length) throw new UpstreamError("reddit", `submit rejected: ${JSON.stringify(res.json.errors)}`, 422);
    const data = res.json.data;
    return { platformPostId: data?.name ?? data?.id ?? "", url: data?.url, raw: res };
  },

  async getAnalytics(_ctx, auth, ref: PostRef): Promise<NormalizedAnalytics> {
    // fullname (t3_xxx) required; ref.platformPostId is the "name" we stored.
    const id = ref.platformPostId.startsWith("t3_") ? ref.platformPostId : `t3_${ref.platformPostId}`;
    // Metrics: score (ups = net upvotes), num_comments, num_crossposts, upvote_ratio.
    // Reddit hides raw view/impression counts from the public API. See connectors/metrics.ts.
    const res = await http<{
      data: { children: Array<{ data: { ups?: number; num_comments?: number; num_crossposts?: number; upvote_ratio?: number } }> };
    }>("reddit", "https://oauth.reddit.com/api/info", {
      headers: { Authorization: `Bearer ${auth.accessToken}`, "User-Agent": UA },
      query: { id },
    });
    const d = res.data.children[0]?.data ?? {};
    const metrics: Record<string, number> = {};
    if (d.ups != null) metrics.likes = d.ups; // net score
    if (d.num_comments != null) metrics.comments = d.num_comments;
    if (d.num_crossposts != null) metrics.shares = d.num_crossposts;
    if (d.upvote_ratio != null) metrics.upvote_ratio = d.upvote_ratio;
    return { likes: d.ups, comments: d.num_comments, shares: d.num_crossposts, metrics, raw: res };
  },
};
