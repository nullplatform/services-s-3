/**
 * The digest service-api sends with an ephemeral execution (`parameters_digest`): sha256, in hex, of
 * the canonical JSON of the action's parameters, keys sorted at every depth. service-api computes it
 * with `safe-stable-stringify`; the same library here keeps the two byte for byte. The worker
 * computes it over the parameters exactly as `GET /link/{id}/action/{id}` returns them. Absent
 * parameters digest as `{}`, as there.
 */
import { createHash } from "node:crypto";
import stringify from "safe-stable-stringify";

export function parametersDigest(parameters: unknown): string {
  return createHash("sha256")
    .update(stringify(parameters ?? {}) ?? "")
    .digest("hex");
}

/**
 * The fingerprint service-api stores on an ephemeral action when it moves it to `in_progress`
 * (`results.reply_key_sha256`): sha256, in lowercase hex, of the UTF-8 text of the `reply_key` the
 * execute call carried, exactly as received (the 43 characters, not the 32 bytes they decode to).
 */
export function replyKeyFingerprint(replyKey: string): string {
  return createHash("sha256").update(replyKey, "utf8").digest("hex");
}
