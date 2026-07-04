import { promises as fs } from "node:fs";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The local, file-based replacement for Postlayer's D1 database. There is no
 * server here, so connected-account tokens live in a single JSON file in the
 * data dir (default ~/.postlayer-connect/tokens.json). Token fields are
 * ENCRYPTED at rest (AES-256-GCM, see lib/crypto). This file only reads/writes
 * the JSON — encryption is applied by the account layer before values land here.
 *
 * We keep two collections, mirroring the original schema:
 *   accounts     — one row per connected social account (tokens encrypted)
 *   oauthStates  — short-lived pending OAuth handshakes (state + verifier)
 */

export interface StoredAccount {
  id: string;
  platform: string;
  platformAccountId: string;
  handle: string | null;
  picture: string | null;
  /** AES-GCM ciphertext of the access token. */
  accessTokenEnc: string;
  /** AES-GCM ciphertext of the refresh token, if any. */
  refreshTokenEnc: string | null;
  /** ISO timestamp string, or null. */
  tokenExpiresAt: string | null;
  /** JSON string of the per-platform meta map (may contain secrets -> not separately encrypted; treat the whole file as sensitive). */
  metaJson: string;
  createdAt: string;
}

export interface StoredOAuthState {
  id: string;
  platform: string;
  state: string;
  codeVerifier: string | null;
  redirectUri: string;
  /** epoch ms */
  expiresAt: number;
}

interface DiskShape {
  accounts: StoredAccount[];
  oauthStates: StoredOAuthState[];
}

const EMPTY: DiskShape = { accounts: [], oauthStates: [] };

export class TokenStore {
  readonly dir: string;
  private readonly file: string;
  private data: DiskShape;

  constructor(dir?: string) {
    this.dir = dir || process.env.POSTLAYER_DATA_DIR || join(homedir(), ".postlayer-connect");
    this.file = join(this.dir, "tokens.json");
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.data = this.load();
  }

  private load(): DiskShape {
    try {
      if (!existsSync(this.file)) return { accounts: [], oauthStates: [] };
      const raw = readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<DiskShape>;
      return { accounts: parsed.accounts ?? [], oauthStates: parsed.oauthStates ?? [] };
    } catch {
      return { accounts: [], oauthStates: [] };
    }
  }

  private async flush(): Promise<void> {
    await fs.writeFile(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    try { chmodSync(this.file, 0o600); } catch { /* best effort */ }
  }

  // ---- accounts ----
  listAccounts(): StoredAccount[] {
    return [...this.data.accounts];
  }

  getAccount(accountId: string): StoredAccount | undefined {
    return this.data.accounts.find((a) => a.id === accountId);
  }

  findAccount(platform: string, platformAccountId: string): StoredAccount | undefined {
    return this.data.accounts.find((a) => a.platform === platform && a.platformAccountId === platformAccountId);
  }

  accountsForPlatform(platform: string): StoredAccount[] {
    return this.data.accounts.filter((a) => a.platform === platform);
  }

  async upsertAccount(row: StoredAccount): Promise<void> {
    const idx = this.data.accounts.findIndex((a) => a.id === row.id);
    if (idx >= 0) this.data.accounts[idx] = row;
    else this.data.accounts.push(row);
    await this.flush();
  }

  async patchAccount(accountId: string, patch: Partial<StoredAccount>): Promise<void> {
    const acc = this.getAccount(accountId);
    if (!acc) return;
    Object.assign(acc, patch);
    await this.flush();
  }

  async removeAccount(accountId: string): Promise<boolean> {
    const before = this.data.accounts.length;
    this.data.accounts = this.data.accounts.filter((a) => a.id !== accountId);
    if (this.data.accounts.length === before) return false;
    await this.flush();
    return true;
  }

  // ---- oauth states ----
  async saveOAuthState(st: StoredOAuthState): Promise<void> {
    // prune expired while we're here
    const now = Date.now();
    this.data.oauthStates = this.data.oauthStates.filter((s) => s.expiresAt > now);
    this.data.oauthStates.push(st);
    await this.flush();
  }

  getOAuthState(state: string): StoredOAuthState | undefined {
    return this.data.oauthStates.find((s) => s.state === state);
  }

  async deleteOAuthState(id: string): Promise<void> {
    this.data.oauthStates = this.data.oauthStates.filter((s) => s.id !== id);
    await this.flush();
  }
}

/**
 * Resolve the at-rest encryption passphrase. Prefer POSTLAYER_ENC_KEY. If unset,
 * generate a random key ONCE and persist it (0600) in the data dir, so tokens
 * are still encrypted out of the box. Setting POSTLAYER_ENC_KEY explicitly is
 * recommended (documented in the README / .env.example).
 */
export function resolveEncKey(explicit: string | undefined, dir: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const keyFile = join(dir, "enc.key");
  if (existsSync(keyFile)) return readFileSync(keyFile, "utf8").trim();
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = Buffer.from(bytes).toString("base64");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, key, { mode: 0o600 });
  try { chmodSync(keyFile, 0o600); } catch { /* best effort */ }
  return key;
}
