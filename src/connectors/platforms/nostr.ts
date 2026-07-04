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
import { htmlToText } from "../base.js";
import { UpstreamError } from "../../lib/errors.js";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha256";
import WebSocket from "ws";

/**
 * Nostr direct connector — key based (no app, no server to register). The user
 * supplies their private key (nsec bech32 or hex) and a relay list. We sign the
 * event ourselves (schnorr over secp256k1, @noble/curves) and publish to relays
 * over Cloudflare's outbound WebSocket.
 *
 * We store the raw private key encrypted at rest (like any other token). Nostr
 * has no native per-post analytics.
 */

const DEFAULT_RELAYS = ["wss://relay.damus.io", "wss://nos.lol", "wss://relay.primal.net"];

export const nostrConnector: SocialConnector = {
  platform: "nostr",
  requiresOwnAppReview: false,

  async connectUrl(): Promise<ConnectDescriptor> {
    return {
      kind: "credentials",
      note: "Paste your Nostr private key (nsec…). It is stored encrypted and used only to sign your posts.",
      fields: [
        { key: "privateKey", label: "Private key (nsec or hex)", type: "password" },
        { key: "relays", label: "Relays (comma separated)", type: "text", defaultValue: DEFAULT_RELAYS.join(", ") },
      ],
    };
  },

  async handleCallback(_ctx, params: CallbackParams): Promise<AccountAuth> {
    const fields = JSON.parse(params.code) as { privateKey: string; relays?: string };
    const privHex = normalizePrivKey(fields.privateKey);
    const pubHex = bytesToHex(schnorr.getPublicKey(hexToBytes(privHex)));
    const relays = (fields.relays ?? "")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean);
    return {
      accessToken: privHex, // the signing key (encrypted at rest)
      platformAccountId: pubHex,
      meta: { relays: relays.length ? relays : DEFAULT_RELAYS, npub: pubHex },
    };
  },

  async post(_ctx, auth, content: PostContent): Promise<PostResult> {
    const text = content.text || htmlToText(content.html ?? "");
    const privBytes = hexToBytes(auth.accessToken);
    const pubkey = auth.platformAccountId;
    const createdAt = Math.floor(Date.now() / 1000);
    const unsigned = { pubkey, created_at: createdAt, kind: 1, tags: [] as string[][], content: text };
    // Event id = sha256 of the canonical serialization (NIP-01).
    const serialized = JSON.stringify([0, pubkey, createdAt, 1, unsigned.tags, text]);
    const id = bytesToHex(sha256(new TextEncoder().encode(serialized)));
    const sig = bytesToHex(schnorr.sign(id, privBytes));
    const event = { ...unsigned, id, sig };

    const relays = (auth.meta?.relays as string[]) ?? DEFAULT_RELAYS;
    const accepted = await publishToRelays(relays, event);
    if (accepted.length === 0) throw new UpstreamError("nostr", `no relay accepted the event (tried ${relays.length})`, 502);
    return { platformPostId: id, url: `https://primal.net/e/${id}`, raw: { event, acceptedBy: accepted } };
  },

  async getAnalytics(_ctx, _auth, _ref: PostRef): Promise<NormalizedAnalytics> {
    // Nostr has no canonical analytics API; reactions live scattered across
    // relays. We honestly return an empty snapshot rather than inventing data.
    return { metrics: {}, raw: { note: "Nostr has no native per-post analytics." } };
  },
};

/** Publish an event to relays over a standard WebSocket (ws). Returns accepting relay urls. */
async function publishToRelays(relays: string[], event: unknown): Promise<string[]> {
  const results = await Promise.all(
    relays.map(
      (relay) =>
        new Promise<string | null>((resolve) => {
          let settled = false;
          const finish = (v: string | null, ws?: WebSocket) => {
            if (settled) return;
            settled = true;
            try { ws?.close(); } catch { /* noop */ }
            resolve(v);
          };
          let ws: WebSocket;
          try {
            ws = new WebSocket(relay);
          } catch {
            resolve(null);
            return;
          }
          const timer = setTimeout(() => finish(null, ws), 6000);
          ws.on("open", () => ws.send(JSON.stringify(["EVENT", event])));
          ws.on("message", (data: WebSocket.RawData) => {
            try {
              const msg = JSON.parse(data.toString());
              if (Array.isArray(msg) && msg[0] === "OK") {
                clearTimeout(timer);
                finish(msg[2] === true ? relay : null, ws);
              }
            } catch { /* ignore non-JSON frames */ }
          });
          ws.on("error", () => { clearTimeout(timer); finish(null, ws); });
        }),
    ),
  );
  return results.filter((r): r is string => Boolean(r));
}

// ---- key helpers ----
function normalizePrivKey(input: string): string {
  const s = input.trim();
  if (s.startsWith("nsec1")) return bytesToHex(bech32DecodeToBytes(s));
  if (/^[0-9a-fA-F]{64}$/.test(s)) return s.toLowerCase();
  throw new UpstreamError("nostr", "private key must be nsec… or 64-char hex", 400);
}

function bytesToHex(b: Uint8Array): string {
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// Minimal bech32 decode (BIP-173) → the raw data bytes of an nsec.
const BECH32_ALPHABET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function bech32DecodeToBytes(str: string): Uint8Array {
  const pos = str.lastIndexOf("1");
  const data = str.slice(pos + 1, str.length - 6); // drop the 6-char checksum
  const values: number[] = [];
  for (const ch of data) {
    const v = BECH32_ALPHABET.indexOf(ch);
    if (v === -1) throw new UpstreamError("nostr", "invalid nsec encoding", 400);
    values.push(v);
  }
  // Convert 5-bit groups → 8-bit bytes.
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const value of values) {
    acc = (acc << 5) | value;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}
