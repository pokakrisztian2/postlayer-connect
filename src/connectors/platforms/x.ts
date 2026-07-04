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
  MediaItem,
  PlugAction,
  PlugActionResult,
} from "../types.js";
import { http, requireCred, htmlToText } from "../base.js";
import { hmacSha1Base64, makeId } from "../../lib/crypto.js";
import { UpstreamError } from "../../lib/errors.js";

/**
 * X (Twitter) direct connector — OAuth 1.0a user context (matches how X still
 * gates write access for most app tiers). We sign every request ourselves with
 * HMAC-SHA1 over WebCrypto (no SDK).
 *   request_token  https://api.x.com/oauth/request_token
 *   authorize      https://api.x.com/oauth/authorize
 *   access_token   https://api.x.com/oauth/access_token
 *   tweet          https://api.x.com/2/tweets
 *   media upload    https://upload.twitter.com/1.1/media/upload.json
 * Register at: https://developer.x.com/en/portal/dashboard (app with Read+Write).
 *
 * We store the user token + secret together as "token:secret" in accessToken.
 */

function creds(ctx: ConnectorContext) {
  return {
    key: requireCred(ctx.env.X_API_KEY, "X_API_KEY", "developer.x.com → app → Keys and tokens (API Key)."),
    secret: requireCred(ctx.env.X_API_SECRET, "X_API_SECRET", "developer.x.com → app → Keys and tokens (API Secret)."),
  };
}

function pctEncode(s: string): string {
  return encodeURIComponent(s).replace(/[!*'()]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

/** Build the OAuth 1.0a Authorization header for a request. */
async function oauth1Header(
  ctx: ConnectorContext,
  method: string,
  url: string,
  opts: { token?: string; tokenSecret?: string; extra?: Record<string, string>; bodyParams?: Record<string, string> },
): Promise<string> {
  const { key, secret } = creds(ctx);
  const oauth: Record<string, string> = {
    oauth_consumer_key: key,
    oauth_nonce: makeId(32),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_version: "1.0",
    ...(opts.token ? { oauth_token: opts.token } : {}),
    ...(opts.extra ?? {}),
  };
  // Signature base: method & url & sorted(params) — including query + body-form params.
  const allParams: Record<string, string> = { ...oauth, ...(opts.bodyParams ?? {}) };
  const u = new URL(url);
  u.searchParams.forEach((v, k) => (allParams[k] = v));
  const baseUrl = `${u.protocol}//${u.host}${u.pathname}`;
  const paramString = Object.keys(allParams)
    .sort()
    .map((k) => `${pctEncode(k)}=${pctEncode(allParams[k])}`)
    .join("&");
  const baseString = `${method.toUpperCase()}&${pctEncode(baseUrl)}&${pctEncode(paramString)}`;
  const signingKey = `${pctEncode(secret)}&${pctEncode(opts.tokenSecret ?? "")}`;
  oauth.oauth_signature = await hmacSha1Base64(signingKey, baseString);
  const header =
    "OAuth " +
    Object.keys(oauth)
      .sort()
      .map((k) => `${pctEncode(k)}="${pctEncode(oauth[k])}"`)
      .join(", ");
  return header;
}

function parseForm(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of text.split("&")) {
    const [k, v] = pair.split("=");
    if (k) out[decodeURIComponent(k)] = decodeURIComponent(v ?? "");
  }
  return out;
}

export const xConnector: SocialConnector = {
  platform: "x",
  requiresOwnAppReview: false,

  async connectUrl(ctx, _customerId): Promise<ConnectDescriptor> {
    const url = "https://api.x.com/oauth/request_token";
    const header = await oauth1Header(ctx, "POST", url, { extra: { oauth_callback: ctx.redirectUri } });
    const res = await fetch(url, { method: "POST", headers: { Authorization: header } });
    const text = await res.text();
    if (!res.ok) throw new UpstreamError("x", `request_token → ${res.status}`, res.status, text.slice(0, 300));
    const form = parseForm(text);
    const oauthToken = form.oauth_token;
    const oauthTokenSecret = form.oauth_token_secret;
    if (!oauthToken) throw new UpstreamError("x", "no oauth_token in request_token response");
    return {
      kind: "oauth",
      url: `https://api.x.com/oauth/authorize?oauth_token=${encodeURIComponent(oauthToken)}`,
      state: oauthToken,
      codeVerifier: oauthTokenSecret, // carry the request-token secret to the callback
    };
  },

  async handleCallback(ctx, params: CallbackParams): Promise<AccountAuth> {
    // X redirects back with ?oauth_token=…&oauth_verifier=…  We pass the
    // verifier in as `code` from the route handler.
    const url = "https://api.x.com/oauth/access_token";
    const header = await oauth1Header(ctx, "POST", url, {
      token: params.state, // the request oauth_token
      tokenSecret: params.codeVerifier, // the request token secret
      extra: { oauth_verifier: params.code },
    });
    const res = await fetch(url, { method: "POST", headers: { Authorization: header } });
    const text = await res.text();
    if (!res.ok) throw new UpstreamError("x", `access_token → ${res.status}`, res.status, text.slice(0, 300));
    const form = parseForm(text);
    return {
      accessToken: `${form.oauth_token}:${form.oauth_token_secret}`,
      platformAccountId: form.user_id,
      meta: { username: form.screen_name },
    };
  },

  async post(ctx, auth, content: PostContent): Promise<PostResult> {
    const [token, tokenSecret] = auth.accessToken.split(":");
    const text = content.text || htmlToText(content.html ?? "");

    // Optional: upload first image via v1.1 (chunked-simple) and attach.
    const mediaIds: string[] = [];
    const firstImage = content.media?.find((m) => m.type === "image");
    if (firstImage) {
      mediaIds.push(await uploadMedia(ctx, token, tokenSecret, firstImage));
    }

    const url = "https://api.x.com/2/tweets";
    const body = { text, ...(mediaIds.length ? { media: { media_ids: mediaIds } } : {}) };
    const header = await oauth1Header(ctx, "POST", url, { token, tokenSecret });
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: header, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const respText = await res.text();
    if (!res.ok) throw new UpstreamError("x", `tweet → ${res.status}`, res.status, respText.slice(0, 400));
    const data = JSON.parse(respText) as { data: { id: string } };
    const username = (auth.meta?.username as string) ?? "i";
    return {
      platformPostId: data.data.id,
      url: `https://x.com/${username}/status/${data.data.id}`,
      raw: data,
    };
  },

  // Metrics — owned-post fields (author user-context token required):
  //   public_metrics  → impression_count, like_count, reply_count, retweet_count,
  //                     quote_count, bookmark_count
  //   non_public/organic → impression_count, url_link_clicks, user_profile_clicks
  // X exposes NO reach or save metric. `fields` requested together; the private
  // groups are best-effort (dropped if the token lacks organic access).
  async getAnalytics(ctx, auth, ref: PostRef): Promise<NormalizedAnalytics> {
    const [token, tokenSecret] = auth.accessToken.split(":");
    const url = `https://api.x.com/2/tweets/${encodeURIComponent(ref.platformPostId)}`;
    const fields = "public_metrics,non_public_metrics,organic_metrics";
    const header = await oauth1Header(ctx, "GET", url, { token, tokenSecret, bodyParams: { "tweet.fields": fields } });
    let data: {
      data?: {
        public_metrics?: Record<string, number>;
        non_public_metrics?: Record<string, number>;
        organic_metrics?: Record<string, number>;
      };
    };
    try {
      data = await http("x", `${url}?tweet.fields=${fields}`, { headers: { Authorization: header } });
    } catch {
      // organic/non-public may be unauthorized for this token — retry public only.
      const h2 = await oauth1Header(ctx, "GET", url, { token, tokenSecret, bodyParams: { "tweet.fields": "public_metrics" } });
      data = await http("x", `${url}?tweet.fields=public_metrics`, { headers: { Authorization: h2 } });
    }
    const pm = data.data?.public_metrics ?? {};
    const np = { ...(data.data?.organic_metrics ?? {}), ...(data.data?.non_public_metrics ?? {}) };
    const metrics: Record<string, number> = {};
    const impressions = np.impression_count ?? pm.impression_count;
    if (impressions != null) metrics.impressions = impressions;
    if (pm.like_count != null) metrics.likes = pm.like_count;
    if (pm.reply_count != null) metrics.comments = pm.reply_count;
    if (pm.retweet_count != null) metrics.reposts = pm.retweet_count;
    if (pm.quote_count != null) metrics.quotes = pm.quote_count;
    if (pm.bookmark_count != null) metrics.bookmarks = pm.bookmark_count;
    const clicks = (np.url_link_clicks ?? 0) + (np.user_profile_clicks ?? 0);
    if (np.url_link_clicks != null || np.user_profile_clicks != null) metrics.clicks = clicks;
    const shares = (pm.retweet_count ?? 0) + (pm.quote_count ?? 0);
    metrics.shares = shares;
    return {
      likes: pm.like_count,
      comments: pm.reply_count,
      shares,
      impressions,
      clicks: metrics.clicks,
      metrics,
      raw: data,
    };
  },

  // Plug engage — act on the customer's OWN tweet (own account only):
  //   comment → reply tweet (POST /2/tweets, reply.in_reply_to_tweet_id) — the "thread".
  //   like    → POST /2/users/:id/likes { tweet_id }
  //   repost  → POST /2/users/:id/retweets { tweet_id }
  async engage(ctx, auth, action: PlugAction): Promise<PlugActionResult> {
    const [token, tokenSecret] = auth.accessToken.split(":");
    const userId = auth.platformAccountId;
    const tweetId = action.ref.platformPostId;

    if (action.kind === "comment") {
      const url = "https://api.x.com/2/tweets";
      const body = { text: action.text ?? "", reply: { in_reply_to_tweet_id: tweetId } };
      const header = await oauth1Header(ctx, "POST", url, { token, tokenSecret });
      const res = await fetch(url, { method: "POST", headers: { Authorization: header, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const text = await res.text();
      if (!res.ok) throw new UpstreamError("x", `reply → ${res.status}`, res.status, text.slice(0, 300));
      const data = JSON.parse(text) as { data: { id: string } };
      const username = (auth.meta?.username as string) ?? "i";
      return { actionKind: "comment", resultId: data.data.id, url: `https://x.com/${username}/status/${data.data.id}`, raw: data };
    }

    if (action.kind === "like") {
      const url = `https://api.x.com/2/users/${encodeURIComponent(userId)}/likes`;
      const header = await oauth1Header(ctx, "POST", url, { token, tokenSecret });
      const res = await fetch(url, { method: "POST", headers: { Authorization: header, "Content-Type": "application/json" }, body: JSON.stringify({ tweet_id: tweetId }) });
      const text = await res.text();
      if (!res.ok) throw new UpstreamError("x", `like → ${res.status}`, res.status, text.slice(0, 300));
      return { actionKind: "like", resultId: tweetId, raw: JSON.parse(text) as unknown };
    }

    // repost
    const url = `https://api.x.com/2/users/${encodeURIComponent(userId)}/retweets`;
    const header = await oauth1Header(ctx, "POST", url, { token, tokenSecret });
    const res = await fetch(url, { method: "POST", headers: { Authorization: header, "Content-Type": "application/json" }, body: JSON.stringify({ tweet_id: tweetId }) });
    const text = await res.text();
    if (!res.ok) throw new UpstreamError("x", `retweet → ${res.status}`, res.status, text.slice(0, 300));
    return { actionKind: "repost", resultId: tweetId, raw: JSON.parse(text) as unknown };
  },
};

/** Upload a single image via v1.1 media/upload (simple, base64). Returns media_id_string. */
async function uploadMedia(ctx: ConnectorContext, token: string, tokenSecret: string, media: MediaItem): Promise<string> {
  const bytes = ctx.loadMedia ? (await ctx.loadMedia(media)).bytes : await (await fetch(media.url!)).arrayBuffer();
  const b64 = base64(new Uint8Array(bytes));
  const url = "https://upload.twitter.com/1.1/media/upload.json";
  // media_data goes as a body-form param and must be included in the signature base.
  const header = await oauth1Header(ctx, "POST", url, { token, tokenSecret, bodyParams: { media_data: b64 } });
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: header, "Content-Type": "application/x-www-form-urlencoded" },
    body: `media_data=${encodeURIComponent(b64)}`,
  });
  const text = await res.text();
  if (!res.ok) throw new UpstreamError("x", `media upload → ${res.status}`, res.status, text.slice(0, 300));
  return (JSON.parse(text) as { media_id_string: string }).media_id_string;
}

function base64(buf: Uint8Array): string {
  let s = "";
  for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
  return btoa(s);
}
