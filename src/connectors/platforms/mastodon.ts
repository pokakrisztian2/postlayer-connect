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
  PlugAction,
  PlugActionResult,
} from "../types.js";
import { http, requireCred, formEncode, htmlToText } from "../base.js";

/**
 * Mastodon direct connector — OAuth 2.0 against a chosen instance (default
 * mastodon.social). Register an app on the instance (Preferences → Development)
 * or via POST /api/v1/apps; put the client id/secret in env.
 *   authorize  {instance}/oauth/authorize
 *   token      {instance}/oauth/token
 *   post       {instance}/api/v1/statuses
 */

const SCOPES = ["read", "write:statuses", "write:media", "profile"];

function instanceOf(ctx: ConnectorContext): string {
  return (ctx.env.MASTODON_INSTANCE || "https://mastodon.social").replace(/\/$/, "");
}
function creds(ctx: ConnectorContext) {
  return {
    clientId: requireCred(ctx.env.MASTODON_CLIENT_ID, "MASTODON_CLIENT_ID", "Register an app on your instance (Preferences → Development)."),
    clientSecret: requireCred(ctx.env.MASTODON_CLIENT_SECRET, "MASTODON_CLIENT_SECRET", "From the same instance app registration."),
  };
}

export const mastodonConnector: SocialConnector = {
  platform: "mastodon",
  requiresOwnAppReview: false,

  async connectUrl(ctx): Promise<ConnectDescriptor> {
    const { clientId } = creds(ctx);
    const instance = instanceOf(ctx);
    const state = crypto.randomUUID();
    const url =
      `${instance}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&response_type=code` +
      `&redirect_uri=${encodeURIComponent(ctx.redirectUri)}&scope=${encodeURIComponent(SCOPES.join(" "))}&state=${state}`;
    return { kind: "oauth", url, state };
  },

  async handleCallback(ctx, params: CallbackParams): Promise<AccountAuth> {
    const { clientId, clientSecret } = creds(ctx);
    const instance = instanceOf(ctx);
    const token = await http<{ access_token: string }>("mastodon", `${instance}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code: params.code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: ctx.redirectUri,
        scope: SCOPES.join(" "),
      }),
    });
    const me = await http<{ id: string; username: string; avatar?: string; display_name?: string }>(
      "mastodon",
      `${instance}/api/v1/accounts/verify_credentials`,
      { headers: { Authorization: `Bearer ${token.access_token}` } },
    );
    return {
      accessToken: token.access_token,
      platformAccountId: me.id,
      meta: { instance, username: me.username, name: me.display_name, picture: me.avatar },
    };
  },

  async post(ctx, auth, content: PostContent): Promise<PostResult> {
    const instance = (auth.meta?.instance as string) ?? instanceOf(ctx);
    const status = content.text || htmlToText(content.html ?? "");
    const post = await http<{ id: string; url: string }>("mastodon", `${instance}/api/v1/statuses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      json: { status, visibility: "public" },
    });
    return { platformPostId: post.id, url: post.url, raw: post };
  },

  async getAnalytics(ctx, auth, ref: PostRef): Promise<NormalizedAnalytics> {
    const instance = (auth.meta?.instance as string) ?? instanceOf(ctx);
    // Metrics: favourites (likes), reblogs (shares), replies (comments). Mastodon
    // has no impression/reach/view concept. See connectors/metrics.ts.
    const s = await http<{ favourites_count?: number; reblogs_count?: number; replies_count?: number }>(
      "mastodon",
      `${instance}/api/v1/statuses/${encodeURIComponent(ref.platformPostId)}`,
      { headers: { Authorization: `Bearer ${auth.accessToken}` } },
    );
    const metrics: Record<string, number> = {};
    if (s.favourites_count != null) metrics.likes = s.favourites_count;
    if (s.reblogs_count != null) metrics.shares = s.reblogs_count;
    if (s.replies_count != null) metrics.comments = s.replies_count;
    return { likes: s.favourites_count, shares: s.reblogs_count, comments: s.replies_count, metrics, raw: s };
  },

  // Plug engage on the customer's OWN status (own account only):
  //   comment → reply status (POST /api/v1/statuses, in_reply_to_id)
  //   like    → favourite  (POST /api/v1/statuses/:id/favourite)
  //   repost  → reblog     (POST /api/v1/statuses/:id/reblog)
  async engage(ctx, auth, action: PlugAction): Promise<PlugActionResult> {
    const instance = (auth.meta?.instance as string) ?? instanceOf(ctx);
    const headers = { Authorization: `Bearer ${auth.accessToken}` };
    const statusId = encodeURIComponent(action.ref.platformPostId);

    if (action.kind === "comment") {
      const res = await http<{ id: string; url: string }>("mastodon", `${instance}/api/v1/statuses`, {
        method: "POST",
        headers,
        json: { status: action.text ?? "", in_reply_to_id: action.ref.platformPostId, visibility: "public" },
      });
      return { actionKind: "comment", resultId: res.id, url: res.url, raw: res };
    }
    const path = action.kind === "like" ? "favourite" : "reblog";
    const res = await http<{ id: string }>("mastodon", `${instance}/api/v1/statuses/${statusId}/${path}`, { method: "POST", headers });
    return { actionKind: action.kind, resultId: action.ref.platformPostId, raw: res };
  },
};
