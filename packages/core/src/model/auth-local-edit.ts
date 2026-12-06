import { encodeAuthRecord, mutateAuthRecord } from "./auth-codec.js";
import type { AuthRecord, AuthSection } from "./auth-codec.js";

/** Canonical TOML preserves unknown values; original complete bytes are retained in private backup. */
export function encodeAuthMutation(
  original: Buffer,
  raw: AuthRecord,
  provider: string,
  section: AuthSection | undefined,
): Buffer {
  const next = mutateAuthRecord(raw, provider, section);
  if (next === raw) return Buffer.from(original);
  const before = encodeAuthRecord(raw);
  const after = encodeAuthRecord(next);
  try {
    return before.equals(after) ? Buffer.from(original) : Buffer.from(after);
  } finally {
    before.fill(0);
    after.fill(0);
  }
}
