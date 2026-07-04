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

/**
 * Discord direct connector — a bot posts to a channel. Create a Bot at
 * https://discord.com/developers/applications, put its token in DISCORD_BOT_TOKEN,
 * and invite it to the server with the "Send Messages" permission. The customer
 * supplies the target channel id (Discord → Enable Developer Mode → right-click
 * channel → Copy Channel ID).
 *   send      POST https://discord.com/api/v10/channels/{channel}/messages
 */

const API = "https://discord.com/api/v10";

function botToken(ctx: ConnectorContext): string {
  return requireCred(ctx.env.DISCORD_BOT_TOKEN, "DISCORD_BOT_TOKEN", "discord.com/developers → your app → Bot → Reset Token.");
}

export const discordConnector: SocialConnector = {
  platform: "discord",
  requiresOwnAppReview: false,

  async connectUrl(): Promise<ConnectDescriptor> {
    return {
      kind: "credentials",
      note: "Invite the Postlayer bot to your server, then paste the target channel id.",
      fields: [{ key: "channelId", label: "Channel ID", type: "text", placeholder: "123456789012345678" }],
    };
  },

  async handleCallback(ctx, params: CallbackParams): Promise<AccountAuth> {
    const fields = JSON.parse(params.code) as { channelId: string };
    // Validate the bot can see the channel.
    const channel = await http<{ id: string; name?: string; guild_id?: string }>(
      "discord",
      `${API}/channels/${encodeURIComponent(fields.channelId)}`,
      { headers: { Authorization: `Bot ${botToken(ctx)}` } },
    );
    return {
      accessToken: botToken(ctx), // the bot token is the credential; not user-specific
      platformAccountId: channel.id,
      meta: { channelId: channel.id, channelName: channel.name, guildId: channel.guild_id },
    };
  },

  async post(ctx, auth, content: PostContent): Promise<PostResult> {
    const channelId = (auth.meta?.channelId as string) ?? auth.platformAccountId;
    const body = content.text || htmlToText(content.html ?? "");
    const msg = await http<{ id: string; channel_id: string }>("discord", `${API}/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      headers: { Authorization: `Bot ${botToken(ctx)}` },
      json: { content: body },
    });
    return {
      platformPostId: msg.id,
      url: `https://discord.com/channels/${auth.meta?.guildId ?? "@me"}/${channelId}/${msg.id}`,
      raw: msg,
    };
  },

  async getAnalytics(ctx, auth, ref: PostRef): Promise<NormalizedAnalytics> {
    const channelId = (auth.meta?.channelId as string) ?? auth.platformAccountId;
    const msg = await http<{ reactions?: Array<{ count: number }> }>(
      "discord",
      `${API}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(ref.platformPostId)}`,
      { headers: { Authorization: `Bot ${botToken(ctx)}` } },
    );
    // Discord has no post analytics API; total reaction count is the only soft
    // engagement signal. See connectors/metrics.ts.
    const likes = (msg.reactions ?? []).reduce((n, r) => n + (r.count ?? 0), 0);
    return { likes, metrics: { likes }, raw: msg };
  },
};
