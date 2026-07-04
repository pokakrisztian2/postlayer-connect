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
import { http, htmlToText } from "../base.js";
import { UpstreamError } from "../../lib/errors.js";

/**
 * Bluesky (AT Protocol) direct connector — credential based (no app to
 * register). The user supplies their handle + an APP PASSWORD (Settings → App
 * Passwords) and a PDS service (default https://bsky.social). We talk raw XRPC
 * over fetch — no SDK.
 *   session   com.atproto.server.createSession
 *   post      com.atproto.repo.createRecord (app.bsky.feed.post)
 *   blob      com.atproto.repo.uploadBlob
 *   thread    app.bsky.feed.getPostThread
 */

export const blueskyConnector: SocialConnector = {
  platform: "bluesky",
  requiresOwnAppReview: false,

  async connectUrl(): Promise<ConnectDescriptor> {
    return {
      kind: "credentials",
      note: "Create an App Password in Bluesky → Settings → App Passwords (do not use your main password).",
      fields: [
        { key: "service", label: "Service URL", type: "text", defaultValue: "https://bsky.social" },
        { key: "identifier", label: "Handle or email", type: "text", placeholder: "you.bsky.social" },
        { key: "password", label: "App password", type: "password" },
      ],
    };
  },

  async handleCallback(_ctx, params: CallbackParams): Promise<AccountAuth> {
    const fields = JSON.parse(params.code) as { service: string; identifier: string; password: string };
    const service = (fields.service || "https://bsky.social").replace(/\/$/, "");
    const session = await http<{ accessJwt: string; refreshJwt: string; did: string; handle: string }>(
      "bluesky",
      `${service}/xrpc/com.atproto.server.createSession`,
      { method: "POST", json: { identifier: fields.identifier, password: fields.password } },
    );
    return {
      accessToken: session.accessJwt,
      refreshToken: session.refreshJwt,
      platformAccountId: session.did,
      meta: { service, handle: session.handle, identifier: fields.identifier, password: fields.password },
    };
  },

  async refresh(_ctx, auth): Promise<AccountAuth> {
    // App-password sessions can be refreshed; re-create is simplest & robust.
    const service = (auth.meta?.service as string) ?? "https://bsky.social";
    const session = await http<{ accessJwt: string; refreshJwt: string; did: string; handle: string }>(
      "bluesky",
      `${service}/xrpc/com.atproto.server.createSession`,
      { method: "POST", json: { identifier: auth.meta?.identifier, password: auth.meta?.password } },
    );
    return { ...auth, accessToken: session.accessJwt, refreshToken: session.refreshJwt };
  },

  async post(ctx, auth, content: PostContent): Promise<PostResult> {
    const service = (auth.meta?.service as string) ?? "https://bsky.social";
    const text = content.text || htmlToText(content.html ?? "");

    let embed: unknown;
    const images = (content.media ?? []).filter((m) => m.type === "image").slice(0, 4);
    if (images.length) {
      const uploaded = [];
      for (const img of images) {
        const bytes = ctx.loadMedia ? (await ctx.loadMedia(img)).bytes : await (await fetch(img.url!)).arrayBuffer();
        const blobRes = await http<{ blob: unknown }>("bluesky", `${service}/xrpc/com.atproto.repo.uploadBlob`, {
          method: "POST",
          headers: { Authorization: `Bearer ${auth.accessToken}`, "Content-Type": img.mime ?? "image/jpeg" },
          body: bytes,
        });
        uploaded.push({ alt: img.alt ?? "", image: blobRes.blob });
      }
      embed = { $type: "app.bsky.embed.images", images: uploaded };
    }

    const record = {
      $type: "app.bsky.feed.post",
      text,
      createdAt: new Date().toISOString(),
      ...(embed ? { embed } : {}),
    };
    const res = await http<{ uri: string; cid: string }>("bluesky", `${service}/xrpc/com.atproto.repo.createRecord`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      json: { repo: auth.platformAccountId, collection: "app.bsky.feed.post", record },
    });
    const rkey = res.uri.split("/").pop();
    return {
      platformPostId: res.uri,
      url: `https://bsky.app/profile/${auth.platformAccountId}/post/${rkey}`,
      raw: res,
    };
  },

  // Metrics (getPostThread → post): likeCount, repostCount, replyCount, quoteCount.
  // AT Protocol has no impression/reach/view concept. See connectors/metrics.ts.
  async getAnalytics(_ctx, auth, ref: PostRef): Promise<NormalizedAnalytics> {
    const service = (auth.meta?.service as string) ?? "https://bsky.social";
    const data = await http<{
      thread?: { post?: { likeCount?: number; repostCount?: number; replyCount?: number; quoteCount?: number } };
    }>("bluesky", `${service}/xrpc/app.bsky.feed.getPostThread`, {
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      query: { uri: ref.platformPostId, depth: 0 },
    });
    const p = data.thread?.post;
    if (!p) throw new UpstreamError("bluesky", "post not found in thread response", 404);
    const metrics: Record<string, number> = {};
    if (p.likeCount != null) metrics.likes = p.likeCount;
    if (p.repostCount != null) metrics.reposts = p.repostCount;
    if (p.replyCount != null) metrics.comments = p.replyCount;
    if (p.quoteCount != null) metrics.quotes = p.quoteCount;
    metrics.shares = (p.repostCount ?? 0) + (p.quoteCount ?? 0);
    return { likes: p.likeCount, shares: metrics.shares, comments: p.replyCount, metrics, raw: data };
  },

  // Plug engage on the customer's OWN post (own account only). AT Protocol needs
  // the strong ref (uri + cid), so we resolve the cid from the thread first.
  //   comment → app.bsky.feed.post with reply.root/parent
  //   like    → app.bsky.feed.like
  //   repost  → app.bsky.feed.repost
  async engage(_ctx, auth, action: PlugAction): Promise<PlugActionResult> {
    const service = (auth.meta?.service as string) ?? "https://bsky.social";
    const uri = action.ref.platformPostId;
    const headers = { Authorization: `Bearer ${auth.accessToken}` };

    // Resolve the strong ref (cid) for the target post.
    const thread = await http<{ thread?: { post?: { cid?: string } } }>(
      "bluesky",
      `${service}/xrpc/app.bsky.feed.getPostThread`,
      { headers, query: { uri, depth: 0 } },
    );
    const cid = thread.thread?.post?.cid;
    if (!cid) throw new UpstreamError("bluesky", "could not resolve post cid for engage", 404);
    const subject = { uri, cid };

    const create = (collection: string, record: Record<string, unknown>) =>
      http<{ uri: string; cid: string }>("bluesky", `${service}/xrpc/com.atproto.repo.createRecord`, {
        method: "POST",
        headers,
        json: { repo: auth.platformAccountId, collection, record: { ...record, createdAt: new Date().toISOString() } },
      });

    if (action.kind === "comment") {
      const res = await create("app.bsky.feed.post", {
        $type: "app.bsky.feed.post",
        text: action.text ?? "",
        reply: { root: subject, parent: subject },
      });
      const rkey = res.uri.split("/").pop();
      return { actionKind: "comment", resultId: res.uri, url: `https://bsky.app/profile/${auth.platformAccountId}/post/${rkey}`, raw: res };
    }
    if (action.kind === "like") {
      const res = await create("app.bsky.feed.like", { $type: "app.bsky.feed.like", subject });
      return { actionKind: "like", resultId: res.uri, raw: res };
    }
    const res = await create("app.bsky.feed.repost", { $type: "app.bsky.feed.repost", subject });
    return { actionKind: "repost", resultId: res.uri, raw: res };
  },
};
