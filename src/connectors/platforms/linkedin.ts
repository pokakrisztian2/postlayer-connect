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
import { http, httpRaw, requireCred, formEncode, htmlToText } from "../base.js";
import { UpstreamError } from "../../lib/errors.js";

/**
 * LinkedIn (personal profile) direct connector.
 * Auth: OAuth 2.0 authorization-code (member scopes). Docs:
 *   authorize  https://www.linkedin.com/oauth/v2/authorization
 *   token      https://www.linkedin.com/oauth/v2/accessToken
 *   userinfo   https://api.linkedin.com/v2/userinfo  (OpenID)
 *   posts      https://api.linkedin.com/rest/posts   (Community Management, versioned)
 * Register the app at: https://www.linkedin.com/developers/apps
 */

const AUTHORIZE = "https://www.linkedin.com/oauth/v2/authorization";
const TOKEN = "https://www.linkedin.com/oauth/v2/accessToken";
const REST_VERSION = "202601"; // LinkedIn-Version header (YYYYMM)

// Member scopes only — posting to the person's own feed + reading their profile.
const SCOPES = ["openid", "profile", "email", "w_member_social"];

function creds(ctx: ConnectorContext) {
  return {
    clientId: requireCred(ctx.env.LINKEDIN_CLIENT_ID, "LINKEDIN_CLIENT_ID", "Create at https://www.linkedin.com/developers/apps"),
    clientSecret: requireCred(ctx.env.LINKEDIN_CLIENT_SECRET, "LINKEDIN_CLIENT_SECRET", "LinkedIn app → Auth tab."),
  };
}

export const linkedinConnector: SocialConnector = {
  platform: "linkedin",
  requiresOwnAppReview: false,

  async connectUrl(ctx, _customerId): Promise<ConnectDescriptor> {
    const { clientId } = creds(ctx);
    const state = crypto.randomUUID();
    const url =
      `${AUTHORIZE}?response_type=code&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(ctx.redirectUri)}` +
      `&state=${state}&scope=${encodeURIComponent(SCOPES.join(" "))}`;
    return { kind: "oauth", url, state };
  },

  async handleCallback(ctx, params: CallbackParams): Promise<AccountAuth> {
    const { clientId, clientSecret } = creds(ctx);
    const token = await http<{ access_token: string; expires_in: number; refresh_token?: string }>(
      "linkedin",
      TOKEN,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formEncode({
          grant_type: "authorization_code",
          code: params.code,
          redirect_uri: ctx.redirectUri,
          client_id: clientId,
          client_secret: clientSecret,
        }),
      },
    );
    const me = await http<{ sub: string; name?: string; picture?: string }>("linkedin", "https://api.linkedin.com/v2/userinfo", {
      headers: { Authorization: `Bearer ${token.access_token}` },
    });
    return {
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : undefined,
      platformAccountId: me.sub,
      meta: { name: me.name, picture: me.picture },
    };
  },

  async refresh(ctx, auth): Promise<AccountAuth> {
    if (!auth.refreshToken) throw new UpstreamError("linkedin", "no refresh token stored — reconnect required", 401);
    const { clientId, clientSecret } = creds(ctx);
    const token = await http<{ access_token: string; expires_in: number; refresh_token?: string }>("linkedin", TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "refresh_token",
        refresh_token: auth.refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });
    return {
      ...auth,
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? auth.refreshToken,
      expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : undefined,
    };
  },

  async post(ctx, auth, content: PostContent): Promise<PostResult> {
    const author = `urn:li:person:${auth.platformAccountId}`;
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      "LinkedIn-Version": REST_VERSION,
      "X-Restli-Protocol-Version": "2.0.0",
      "Content-Type": "application/json",
    };
    const text = content.text || htmlToText(content.html ?? "");

    // Upload the first image (if any) via the Images API and attach it.
    let contentBlock: Record<string, unknown> | undefined;
    const firstImage = content.media?.find((m) => m.type === "image");
    if (firstImage) {
      const imageUrn = await uploadImage(ctx, auth, author, firstImage, headers);
      contentBlock = { media: { id: imageUrn } };
    }

    const payload = {
      author,
      commentary: text,
      visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      ...(contentBlock ? { content: contentBlock } : {}),
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
    };

    const res = await httpRaw("linkedin", "https://api.linkedin.com/rest/posts", { method: "POST", headers, json: payload });
    const urn = res.headers.get("x-restli-id") ?? "";
    return {
      platformPostId: urn,
      url: urn ? `https://www.linkedin.com/feed/update/${encodeURIComponent(urn)}` : undefined,
      raw: { status: res.status, urn },
    };
  },

  // Metrics — LinkedIn is deliberately WEAK per-post for personal profiles:
  // socialActions gives likes + comments only. Impressions/engagement rate exist
  // ONLY for organization (company Page) posts via organizationalEntityShareStatistics,
  // not for member posts — so we honestly omit them. See connectors/metrics.ts.
  async getAnalytics(_ctx, auth, ref: PostRef): Promise<NormalizedAnalytics> {
    const urn = ref.platformPostId;
    const data = await http<{
      likesSummary?: { totalLikes?: number };
      commentsSummary?: { aggregatedTotalComments?: number };
    }>("linkedin", `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(urn)}`, {
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        "LinkedIn-Version": REST_VERSION,
        "X-Restli-Protocol-Version": "2.0.0",
      },
    });
    const likes = data.likesSummary?.totalLikes;
    const comments = data.commentsSummary?.aggregatedTotalComments;
    const metrics: Record<string, number> = {};
    if (likes != null) metrics.likes = likes;
    if (comments != null) metrics.comments = comments;
    return { likes, comments, metrics, raw: data };
  },

  // Plug engage on the customer's OWN post (own account only):
  //   comment → POST /rest/socialActions/{urn}/comments  { actor, message.text }
  //   like    → POST /rest/socialActions/{urn}/likes     { actor }
  //   repost  → POST /rest/posts with reshareContext.parent = {urn}
  async engage(_ctx, auth, action: PlugAction): Promise<PlugActionResult> {
    const actor = `urn:li:person:${auth.platformAccountId}`;
    const urn = action.ref.platformPostId;
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      "LinkedIn-Version": REST_VERSION,
      "X-Restli-Protocol-Version": "2.0.0",
      "Content-Type": "application/json",
    };

    if (action.kind === "comment") {
      const res = await httpRaw("linkedin", `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(urn)}/comments`, {
        method: "POST",
        headers,
        json: { actor, object: urn, message: { text: action.text ?? "" } },
      });
      return { actionKind: "comment", resultId: res.headers.get("x-restli-id") ?? undefined, raw: { status: res.status } };
    }
    if (action.kind === "like") {
      const res = await httpRaw("linkedin", `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(urn)}/likes`, {
        method: "POST",
        headers,
        json: { actor, object: urn },
      });
      return { actionKind: "like", resultId: urn, raw: { status: res.status } };
    }
    // repost — a reshare post referencing the original share urn.
    const res = await httpRaw("linkedin", "https://api.linkedin.com/rest/posts", {
      method: "POST",
      headers,
      json: {
        author: actor,
        commentary: action.text ?? "",
        visibility: "PUBLIC",
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
        reshareContext: { parent: urn },
      },
    });
    return { actionKind: "repost", resultId: res.headers.get("x-restli-id") ?? undefined, raw: { status: res.status } };
  },
};

/** Upload one image via the Community-Management Images API and return its URN. */
async function uploadImage(
  ctx: ConnectorContext,
  auth: AccountAuth,
  owner: string,
  media: MediaItem,
  headers: Record<string, string>,
): Promise<string> {
  // 1. initializeUpload → { value: { uploadUrl, image } }
  const init = await http<{ value: { uploadUrl: string; image: string } }>(
    "linkedin",
    "https://api.linkedin.com/rest/images?action=initializeUpload",
    { method: "POST", headers, json: { initializeUploadRequest: { owner } } },
  );
  // 2. PUT the bytes to uploadUrl.
  const bytes = await resolveBytes(ctx, media);
  const put = await fetch(init.value.uploadUrl, {
    method: "PUT",
    headers: { Authorization: `Bearer ${auth.accessToken}` },
    body: bytes,
  });
  if (!put.ok) throw new UpstreamError("linkedin", `image upload PUT → ${put.status}`, put.status);
  return init.value.image;
}

async function resolveBytes(ctx: ConnectorContext, media: MediaItem): Promise<ArrayBuffer> {
  if (ctx.loadMedia) return (await ctx.loadMedia(media)).bytes;
  if (media.url) {
    const r = await fetch(media.url);
    if (!r.ok) throw new UpstreamError("linkedin", `fetch media ${media.url} → ${r.status}`, r.status);
    return r.arrayBuffer();
  }
  throw new UpstreamError("linkedin", "no way to resolve media bytes (need url or loadMedia)", 400);
}
