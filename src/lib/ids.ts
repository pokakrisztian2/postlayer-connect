/** Prefixed random ids, e.g. id("acct") -> "acct_a1b2c3d4e5f6g7h8". */
export function id(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const body = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${body}`;
}
