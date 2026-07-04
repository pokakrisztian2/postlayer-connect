import { promises as fs } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { Env } from "../env.js";
import { id } from "../lib/ids.js";
import { encryptSecret, decryptSecret } from "../lib/crypto.js";
import { ConfigMissingError, PostlayerError } from "../lib/errors.js";
import { getConnector } from "./registry.js";
import type { AccountAuth, ConnectorContext, ConnectDescriptor, MediaItem } from "./types.js";
import { TokenStore, type StoredAccount } from "../store/tokenStore.js";

/**
 * Bridges the direct connectors to the local token store: encrypts tokens at
 * rest, resolves a stored account back into a live AccountAuth, and runs the
 * connect handshake (persisting the anti-CSRF state between connectUrl and the
 * callback). This is the Node/file-based rewrite of the original D1 version.
 */

function encKey(env: Env, store: TokenStore): string {
  // env.TOKEN_ENC_KEY is resolved (incl. the generated fallback) by the caller
  // before we get here, so this should always be present.
  if (!env.TOKEN_ENC_KEY) {
    throw new ConfigMissingError("POSTLAYER_ENC_KEY", "Needed to encrypt stored platform tokens. `openssl rand -base64 32`.");
  }
  void store;
  return env.TOKEN_ENC_KEY;
}

/** Build the runtime context a connector needs (redirect URL + local media loader). */
export function buildContext(env: Env, platform: string): ConnectorContext {
  const base = env.APP_BASE_URL.replace(/\/$/, "");
  return {
    env,
    // Single callback path; the callback server routes by state -> platform.
    redirectUri: `${base}/callback`,
    loadMedia: async (item: MediaItem) => {
      if (item.path) {
        const abs = resolvePath(item.path);
        const buf = await fs.readFile(abs);
        const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
        return {
          bytes,
          mime: item.mime ?? guessMime(abs),
          filename: abs.split("/").pop() ?? "media",
        };
      }
      if (item.url) {
        const r = await fetch(item.url);
        if (!r.ok) throw new PostlayerError("UPSTREAM_ERROR", `fetch media ${item.url} -> ${r.status}`, 502);
        return {
          bytes: await r.arrayBuffer(),
          mime: item.mime ?? r.headers.get("content-type") ?? "application/octet-stream",
          filename: item.url.split("/").pop()?.split("?")[0] ?? "media",
        };
      }
      throw new PostlayerError("BAD_REQUEST", "media item has neither path nor url", 400);
    },
  };
}

function guessMime(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
    mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4v: "video/x-m4v",
  };
  return map[ext] ?? "application/octet-stream";
}

/** Decrypt a stored account row into a live AccountAuth. */
export async function authFromRow(env: Env, store: TokenStore, row: StoredAccount): Promise<AccountAuth> {
  const key = encKey(env, store);
  return {
    accessToken: await decryptSecret(key, row.accessTokenEnc),
    refreshToken: row.refreshTokenEnc ? await decryptSecret(key, row.refreshTokenEnc) : undefined,
    expiresAt: row.tokenExpiresAt ? new Date(row.tokenExpiresAt) : undefined,
    platformAccountId: row.platformAccountId ?? "",
    meta: row.metaJson ? (JSON.parse(row.metaJson) as Record<string, unknown>) : undefined,
  };
}

/** Persist (insert or update) an account with encrypted tokens. */
export async function saveConnectorAccount(
  env: Env,
  store: TokenStore,
  platform: string,
  auth: AccountAuth,
): Promise<{ accountId: string }> {
  const key = encKey(env, store);
  const accessTokenEnc = await encryptSecret(key, auth.accessToken);
  const refreshTokenEnc = auth.refreshToken ? await encryptSecret(key, auth.refreshToken) : null;
  const meta = auth.meta ?? {};

  const existing = store.findAccount(platform, auth.platformAccountId);
  const handle =
    (meta.username as string) ?? (meta.handle as string) ?? (meta.name as string) ?? (meta.npub as string) ?? null;
  const picture = (meta.picture as string) ?? null;

  const row: StoredAccount = {
    id: existing?.id ?? id("acct"),
    platform,
    platformAccountId: auth.platformAccountId,
    handle,
    picture,
    accessTokenEnc,
    refreshTokenEnc,
    tokenExpiresAt: auth.expiresAt ? auth.expiresAt.toISOString() : null,
    metaJson: JSON.stringify(meta),
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  };
  await store.upsertAccount(row);
  return { accountId: row.id };
}

/** After a token refresh, persist the rotated tokens back onto the row. */
export async function updateStoredTokens(env: Env, store: TokenStore, accountId: string, auth: AccountAuth): Promise<void> {
  const key = encKey(env, store);
  await store.patchAccount(accountId, {
    accessTokenEnc: await encryptSecret(key, auth.accessToken),
    refreshTokenEnc: auth.refreshToken ? await encryptSecret(key, auth.refreshToken) : null,
    tokenExpiresAt: auth.expiresAt ? auth.expiresAt.toISOString() : null,
    metaJson: auth.meta ? JSON.stringify(auth.meta) : "{}",
  });
}

/**
 * Start a connect. For OAuth connectors we persist state+verifier so the
 * callback can validate. For credential connectors we just return the fields.
 */
export async function startConnect(env: Env, store: TokenStore, platform: string): Promise<ConnectDescriptor> {
  const connector = getConnector(platform);
  if (!connector) throw new PostlayerError("NOT_FOUND", `no connector for ${platform}`, 404);
  const ctx = buildContext(env, platform);
  const desc = await connector.connectUrl(ctx, "local");
  if (desc.kind === "oauth" && desc.state) {
    await store.saveOAuthState({
      id: id("oas"),
      platform,
      state: desc.state,
      codeVerifier: desc.codeVerifier ?? null,
      redirectUri: ctx.redirectUri,
      expiresAt: Date.now() + 15 * 60_000,
    });
  }
  return desc;
}

/**
 * Finish an OAuth connect: match the persisted state, exchange the code, store
 * the account. For OAuth 1.0a (X) the "code" is the oauth_verifier and "state"
 * is the request oauth_token — the callback server normalizes both namings.
 */
export async function finishOAuthConnect(
  env: Env,
  store: TokenStore,
  query: { code: string; state: string },
): Promise<{ accountId: string; platform: string }> {
  const st = store.getOAuthState(query.state);
  if (!st) throw new PostlayerError("BAD_REQUEST", "unknown or expired oauth state", 400);
  if (st.expiresAt < Date.now()) throw new PostlayerError("BAD_REQUEST", "oauth state expired", 400);

  const connector = getConnector(st.platform);
  if (!connector) throw new PostlayerError("NOT_FOUND", `no connector for ${st.platform}`, 404);

  const ctx = buildContext(env, st.platform);
  const auth = await connector.handleCallback(ctx, {
    code: query.code,
    state: query.state,
    codeVerifier: st.codeVerifier ?? undefined,
  });
  const saved = await saveConnectorAccount(env, store, st.platform, auth);
  await store.deleteOAuthState(st.id);
  return { accountId: saved.accountId, platform: st.platform };
}

/** Finish a credential connect (Bluesky / Nostr / Discord / Telegram). */
export async function finishCredentialConnect(
  env: Env,
  store: TokenStore,
  platform: string,
  fields: Record<string, unknown>,
): Promise<{ accountId: string }> {
  const connector = getConnector(platform);
  if (!connector) throw new PostlayerError("NOT_FOUND", `no connector for ${platform}`, 404);
  const ctx = buildContext(env, platform);
  const auth = await connector.handleCallback(ctx, { code: JSON.stringify(fields) });
  return saveConnectorAccount(env, store, platform, auth);
}
