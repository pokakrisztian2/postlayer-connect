import type { Env } from "../env.js";
import { getConnector } from "./registry.js";
import { authFromRow, buildContext, updateStoredTokens } from "./accounts.js";
import type { AccountAuth, PostContent, PostResult, NormalizedAnalytics, PostRef } from "./types.js";
import { PostlayerError } from "../lib/errors.js";
import { TokenStore, type StoredAccount } from "../store/tokenStore.js";

/**
 * The publish/analytics resolver. Loads the stored account, refreshes an
 * expiring token if the connector supports it, then calls through to the
 * platform connector. Node/file-store rewrite of the original Worker resolver.
 */

/** Refresh the access token if it is expired (or near-expired) and the connector supports it. */
async function ensureFresh(env: Env, store: TokenStore, account: StoredAccount, auth: AccountAuth): Promise<AccountAuth> {
  const connector = getConnector(account.platform);
  if (!connector?.refresh) return auth;
  const expiring = auth.expiresAt ? auth.expiresAt.getTime() < Date.now() + 60_000 : false;
  if (!expiring) return auth;
  const ctx = buildContext(env, account.platform);
  const refreshed = await connector.refresh(ctx, auth);
  await updateStoredTokens(env, store, account.id, refreshed);
  return refreshed;
}

/** Publish content through the account's connector. */
export async function publishViaConnector(env: Env, store: TokenStore, account: StoredAccount, content: PostContent): Promise<PostResult> {
  const connector = getConnector(account.platform);
  if (!connector) throw new PostlayerError("NOT_FOUND", `no connector for ${account.platform}`, 404);
  const ctx = buildContext(env, account.platform);
  let auth = await authFromRow(env, store, account);
  auth = await ensureFresh(env, store, account, auth);
  return connector.post(ctx, auth, content);
}

/** Read per-post analytics through the account's connector. */
export async function analyticsViaConnector(
  env: Env,
  store: TokenStore,
  account: StoredAccount,
  platformPostId: string,
): Promise<NormalizedAnalytics> {
  const connector = getConnector(account.platform);
  if (!connector) throw new PostlayerError("NOT_FOUND", `no connector for ${account.platform}`, 404);
  const ctx = buildContext(env, account.platform);
  let auth = await authFromRow(env, store, account);
  auth = await ensureFresh(env, store, account, auth);
  const ref: PostRef = { platformPostId, platformAccountId: account.platformAccountId ?? undefined };
  return connector.getAnalytics(ctx, auth, ref);
}
