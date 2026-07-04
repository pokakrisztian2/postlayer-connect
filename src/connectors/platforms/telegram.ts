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
 * Telegram direct connector — a bot posts to a channel/group. Create a bot with
 * @BotFather, put its token in TELEGRAM_BOT_TOKEN, add the bot as an admin of
 * the channel, then supply the channel @username or numeric chat id.
 *   send   POST https://api.telegram.org/bot{token}/sendMessage
 */

function api(ctx: ConnectorContext): string {
  const token = requireCred(ctx.env.TELEGRAM_BOT_TOKEN, "TELEGRAM_BOT_TOKEN", "Create a bot with @BotFather in Telegram.");
  return `https://api.telegram.org/bot${token}`;
}

export const telegramConnector: SocialConnector = {
  platform: "telegram",
  requiresOwnAppReview: false,

  async connectUrl(): Promise<ConnectDescriptor> {
    return {
      kind: "credentials",
      note: "Add the Postlayer bot as an admin of your channel, then paste the channel @username or chat id.",
      fields: [{ key: "chat", label: "Channel @username or chat id", type: "text", placeholder: "@mychannel" }],
    };
  },

  async handleCallback(ctx, params: CallbackParams): Promise<AccountAuth> {
    const fields = JSON.parse(params.code) as { chat: string };
    const res = await http<{ ok: boolean; result: { id: number; title?: string; username?: string } }>(
      "telegram",
      `${api(ctx)}/getChat`,
      { method: "POST", json: { chat_id: fields.chat } },
    );
    const chat = res.result;
    return {
      accessToken: String(chat.id), // chat id is the posting target
      platformAccountId: String(chat.username ?? chat.id),
      meta: { chatId: chat.id, title: chat.title, username: chat.username },
    };
  },

  async post(ctx, auth, content: PostContent): Promise<PostResult> {
    const chatId = (auth.meta?.chatId as number) ?? auth.accessToken;
    const text = content.text || htmlToText(content.html ?? "");
    const image = content.media?.find((m) => m.type === "image");
    if (image?.url) {
      const res = await http<{ result: { message_id: number } }>("telegram", `${api(ctx)}/sendPhoto`, {
        method: "POST",
        json: { chat_id: chatId, photo: image.url, caption: text },
      });
      return { platformPostId: String(res.result.message_id), url: messageUrl(auth, res.result.message_id), raw: res };
    }
    const res = await http<{ result: { message_id: number } }>("telegram", `${api(ctx)}/sendMessage`, {
      method: "POST",
      json: { chat_id: chatId, text, disable_web_page_preview: false },
    });
    return { platformPostId: String(res.result.message_id), url: messageUrl(auth, res.result.message_id), raw: res };
  },

  async getAnalytics(_ctx, _auth, _ref: PostRef): Promise<NormalizedAnalytics> {
    // The Telegram Bot API does not expose per-post view/reaction counts to bots.
    // We return an empty (honest) snapshot rather than inventing numbers.
    return { metrics: {}, raw: { note: "Telegram Bot API exposes no per-post analytics." } };
  },
};

function messageUrl(auth: AccountAuth, messageId: number): string | undefined {
  const username = auth.meta?.username as string | undefined;
  return username ? `https://t.me/${username}/${messageId}` : undefined;
}
