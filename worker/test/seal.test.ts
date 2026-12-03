import { describe, expect, test } from "bun:test";
import { CommandError } from "../src/protocol";
import { SEALED_MAX_BYTES, type SealedPayload, checkReplyKey, createReplyKey, openSealed, seal } from "../src/seal";

// Sealed results v1, the vector every implementation (the explorers, the query browser's worker and
// this worker) must reproduce byte for byte: generated with node:crypto (design §4).
const VECTOR = {
  clientPrivateKey: Buffer.alloc(32, 0x11),
  workerPrivateKey: Buffer.alloc(32, 0x22),
  iv: Buffer.alloc(12, 0x33),
  actionId: "0b661fa7-b995-4010-9a60-5861ac957ba4",
  plaintext: '{"ok":true,"data":{"rows":[[1,"a"]],"columns":[{"name":"id","type":"int4"}]}}',
  replyKey: "e06Qm75__kTEZaIgA31gjuNYl9Me-XLwf3SJLLD3PxM",
  sealed: {
    v: 1,
    epk: "D6poTtKIZ7l_Smot7l34zpdOdrcBjj8iocTPJnhXDyA",
    iv: "MzMzMzMzMzMzMzMz",
    ct: "WkdIyOgeikrGciwTO0GSuE9HhANGSTSzONfMx050_kH1dROP5P15JLAD-2XqogLcArMphF7xbqFFG0Vf2PyisIKMIvUMuJrJsKw3-i0__W6Bxxilqum6UdGrvI9u",
  },
} as const;

const thrown = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("sealed results v1", () => {
  test("the shared test vector, byte for byte", () => {
    expect(createReplyKey(VECTOR.clientPrivateKey).replyKey).toBe(VECTOR.replyKey);
    const payload = JSON.parse(VECTOR.plaintext) as SealedPayload;
    // The plaintext is the payload's JSON text: the vector's own string.
    expect(JSON.stringify(payload)).toBe(VECTOR.plaintext);
    expect(seal(VECTOR.replyKey, VECTOR.actionId, payload, { workerPrivateKey: VECTOR.workerPrivateKey, iv: VECTOR.iv })).toEqual(VECTOR.sealed);
    expect(openSealed(VECTOR.sealed, VECTOR.clientPrivateKey, VECTOR.actionId)).toEqual(payload);
  });

  test("every call uses a new worker key and iv; nothing of the payload is readable in the envelope", () => {
    const payload: SealedPayload = { ok: true, data: { key: "docs/a.txt", url: "https://example.invalid/docs/a.txt?X-Amz-Signature=s" } };
    const first = seal(VECTOR.replyKey, VECTOR.actionId, payload);
    const second = seal(VECTOR.replyKey, VECTOR.actionId, payload);
    expect(first.v).toBe(1);
    expect(first.epk).not.toBe(second.epk);
    expect(first.iv).not.toBe(second.iv);
    expect(first.iv).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(first.epk).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.ct).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(openSealed(first, VECTOR.clientPrivateKey, VECTOR.actionId)).toEqual(payload);
    expect(JSON.stringify(first)).not.toContain("a.txt");
    expect(JSON.stringify(first)).not.toContain("Signature");
  });

  test("bound to the action and the key: another action id, another key or a changed byte does not open", () => {
    const sealed = seal(VECTOR.replyKey, VECTOR.actionId, { ok: true, data: 1 });
    expect(() => openSealed(sealed, VECTOR.clientPrivateKey, "another-action")).toThrow();
    expect(() => openSealed(sealed, Buffer.alloc(32, 0x44), VECTOR.actionId)).toThrow();
    const body = Buffer.from(sealed.ct, "base64url");
    body[0] = body[0]! ^ 1;
    expect(() => openSealed({ ...sealed, ct: body.toString("base64url") }, VECTOR.clientPrivateKey, VECTOR.actionId)).toThrow();
  });

  test("a reply key that is not 43 canonical base64url characters, or a low-order point, is a BAD_REQUEST", () => {
    const lastChar = VECTOR.replyKey.at(-1)!;
    // The same 32 bytes in a non-canonical spelling (the last character's two spare bits set).
    const nonCanonical = `${VECTOR.replyKey.slice(0, -1)}${lastChar === "M" ? "N" : "M"}`;
    for (const replyKey of ["", "short", `${VECTOR.replyKey}A`, VECTOR.replyKey.replace("_", "/"), VECTOR.replyKey.replace("e", "="), nonCanonical]) {
      expect(thrown(() => checkReplyKey(replyKey))).toMatchObject({ status: 400, code: "BAD_REQUEST" });
      expect(thrown(() => seal(replyKey, VECTOR.actionId, { ok: true, data: 1 }))).toBeInstanceOf(CommandError);
    }
    // The all-zero point and 1 (low-order points) give an all-zero shared secret.
    for (const point of [Buffer.alloc(32, 0), Buffer.concat([Buffer.from([1]), Buffer.alloc(31, 0)])]) {
      expect(thrown(() => checkReplyKey(point.toString("base64url")))).toMatchObject({ status: 400, code: "BAD_REQUEST" });
    }
    expect(thrown(() => checkReplyKey(VECTOR.replyKey))).toBeUndefined();
  });

  test("a plaintext over the cap is RESULT_TOO_LARGE, before anything is encrypted", () => {
    expect(SEALED_MAX_BYTES).toBe(524_288);
    const payload: SealedPayload = { ok: true, data: "x".repeat(100) };
    const size = Buffer.byteLength(JSON.stringify(payload));
    expect(thrown(() => seal(VECTOR.replyKey, VECTOR.actionId, payload, { maxBytes: size - 1 }))).toMatchObject({ status: 413, code: "RESULT_TOO_LARGE" });
    expect(openSealed(seal(VECTOR.replyKey, VECTOR.actionId, payload, { maxBytes: size }), VECTOR.clientPrivateKey, VECTOR.actionId)).toEqual(payload);
  });
});
