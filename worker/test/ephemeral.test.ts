import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parametersDigest, replyKeyFingerprint } from "../src/digest";
import { CLOCK_SKEW_MS, EXECUTE_ACTION, EXECUTION_TIMEOUT_MAX_MS, executionTimeoutOf, isEphemeralPayload, wireCode } from "../src/ephemeral";
import { linkPermission } from "../src/handler";
import { BROWSER_ACTIONS, EPHEMERAL_ACTIONS } from "../src/protocol";
import { StoreError } from "../src/s3";
import { createReplyKey, openSealed } from "../src/seal";
import { DEFAULT_LINK_PERMISSIONS, browserSettingsOf } from "../src/settings";
import { APP_NRN, CLIENT, KEY_ID, ROLE_LINK_ID, SECRET, SESSION, SPEC_ID, type SetupOptions, baseLink, ephemeralSpecifications, executionOf, fingerprintOf, notificationOf, openAnswer, recordingStore, roleLink, setup } from "./support";

// The S3 browser's reads as ephemeral link actions (ephemeral.ts): the execute call carries a reply
// key, and service-api moves the action to in_progress with that key's fingerprint and delivers its
// identifiers and the key synchronously; the worker reads the action back, checks the key is the one
// bound to it, runs it and answers on stdout, sealed to that key, without ever writing to the action.

const READS = ["list-objects", "search-objects", "head-object", "presign-download"] as const;
const PARAMETERS: Record<string, Record<string, unknown>> = {
  "list-objects": { prefix: "docs/" },
  "search-objects": { prefix: "docs/", query: "report" },
  "head-object": { key: "docs/a.txt" },
  "presign-download": { key: "docs/a.txt" },
  "presign-upload": { key: "docs/new.txt", size: 3 },
  "delete-object": { key: "docs/a.txt" },
  "delete-folder": { prefix: "docs/" },
};
const OPERATION: Record<string, string> = { "list-objects": "list", "search-objects": "search", "head-object": "head", "presign-download": "presign" };
/** Another tab's key pair: never the one an answer is sealed to. */
const OTHER = createReplyKey(Buffer.alloc(32, 0x22));

/** The worker with this repository's specifications: the four reads ephemeral. */
const ephemeralSetup = (links?: Parameters<typeof setup>[0], options: SetupOptions = {}) => setup(links, { specifications: ephemeralSpecifications, ...options });

describe("an execution the worker runs", () => {
  test("each of the four reads answers ok with its data sealed to the execute call's reply key, and never writes to the action", async () => {
    expect([...EPHEMERAL_ACTIONS].sort()).toEqual([...READS].sort());
    for (const slug of READS) {
      const env = ephemeralSetup();
      const ran = await env.execute(slug, PARAMETERS[slug]);
      expect([slug, ran.answer.ok, ran.answer.code]).toEqual([slug, true, undefined]);
      expect(Object.keys(ran.answer).sort()).toEqual(["ok", "sealed"]);
      expect(ran.opened?.ok).toBe(true);
      expect(env.calls.map((call) => call.op)).toEqual([OPERATION[slug]!]);
      expect(env.updates).toEqual([]);
      expect(env.actions.get(ran.id)!.status).toBe("in_progress");
      // The parameters hold no reply key; the results only the fingerprint service-api stored.
      expect(env.actions.get(ran.id)!.parameters).toEqual(PARAMETERS[slug]!);
      expect(env.actions.get(ran.id)!.results).toEqual({ reply_key_sha256: fingerprintOf(CLIENT.replyKey) });
      // The action is read first: the proof the delivery is genuine, before anything else.
      expect(env.seen[0]).toBe(`action ${ran.id}`);
      expect(env.asked).toEqual([`u-1 ${linkPermission(slug, DEFAULT_LINK_PERMISSIONS)} ${APP_NRN}`]);
    }
  });

  test("the reads run through the link's own role, in a session named after the action", async () => {
    const env = ephemeralSetup({ [ROLE_LINK_ID]: roleLink() });
    const ran = await env.execute("list-objects", { prefix: "docs/" }, { linkId: ROLE_LINK_ID });
    expect(ran.answer.ok).toBe(true);
    expect(env.assumed).toHaveLength(1);
    expect(env.assumed[0]!.sessionName).toBe(`s3-browser-${ran.id}`);
    expect(env.calls[0]!.target).toMatchObject({ bucket: "link-bucket", region: "sa-east-1", credentials: { accessKeyId: SESSION.accessKeyId } });
  });

  test("the stored specification decides which read runs, never the delivery's slug", async () => {
    const env = ephemeralSetup();
    const { id, payload } = env.startExecution("head-object", { key: "docs/a.txt" });
    const answer = await env.ephemeral({ ...payload, specification: { id: SPEC_ID["list-objects"], slug: "list-objects" } });
    expect(openAnswer(id, answer).data).toMatchObject({ key: "docs/a.txt" });
    expect(env.calls.map((call) => call.op)).toEqual(["head"]);
  });

  test("a specification cached before it became ephemeral is read again, fresh", async () => {
    const env = ephemeralSetup(undefined, { specifications: (fresh) => (fresh ? ephemeralSpecifications() : ephemeralSpecifications().map((specification) => ({ ...specification, annotations: {} }))) });
    const ran = await env.execute("list-objects", { prefix: "docs/" });
    expect(ran.answer.ok).toBe(true);
    expect(env.seen).toContain("specifications ls-connect fresh");
  });
});

describe("the answer is sealed to the reply key bound to the action", () => {
  test("it opens with the private half of the key the execute call carried, and with no other", async () => {
    for (const keyPair of [CLIENT, OTHER]) {
      const env = ephemeralSetup();
      const ran = await env.execute("list-objects", { prefix: "docs/" }, { keyPair });
      expect(ran.answer.ok).toBe(true);
      expect(ran.opened).toMatchObject({ ok: true, data: { prefix: "docs/" } });
      const other = keyPair === CLIENT ? OTHER : CLIENT;
      expect(() => openSealed(ran.answer.sealed!, other.privateKey, ran.id)).toThrow();
    }
  });

  test("so is a failure's: its details open only with that key", async () => {
    const env = ephemeralSetup(undefined, { grants: () => false });
    const ran = await env.execute("list-objects", { prefix: "docs/" }, { keyPair: OTHER });
    expect(ran.answer.code).toBe("LINK_ACCESS_DENIED");
    expect(ran.error?.code).toBe("LINK_ACCESS_DENIED");
    expect(() => openSealed(ran.answer.sealed!, CLIENT.privateKey, ran.id)).toThrow();
  });

  test("a key anywhere else in the delivery is never used", async () => {
    const env = ephemeralSetup();
    const ran = await env.execute("list-objects", { prefix: "docs/" }, { notification: { parameters: { prefix: "docs/", reply_key: OTHER.replyKey }, execution: { reply_key: OTHER.replyKey } } });
    expect(ran.answer.ok).toBe(true);
    expect(() => openSealed(ran.answer.sealed!, OTHER.privateKey, ran.id)).toThrow();
  });

  test("a reply key among the stored parameters is refused: an ephemeral read's parameters hold none", async () => {
    const env = ephemeralSetup();
    const ran = await env.execute("list-objects", { prefix: "docs/", reply_key: OTHER.replyKey });
    expect(ran.answer.code).toBe("BAD_REQUEST");
    expect(ran.error?.message).toContain("reply_key");
    expect(env.calls).toEqual([]);
    expect(env.asked).toEqual([]);
  });

  test("the seal is bound to the action id: it does not open as another action's answer", async () => {
    const env = ephemeralSetup();
    const ran = await env.execute("head-object", { key: "docs/a.txt" });
    expect(() => openSealed(ran.answer.sealed!, CLIENT.privateKey, "act-other")).toThrow();
  });
});

describe("refusals: the code alone before the action is verified; no S3 call, no write", () => {
  const refused = async (env: ReturnType<typeof setup>, slug: string, options: Parameters<ReturnType<typeof setup>["execute"]>[2], parameters = PARAMETERS[slug]) => {
    const ran = await env.execute(slug, parameters, options);
    expect(ran.answer.ok).toBe(false);
    expect(env.calls).toEqual([]);
    expect(env.updates).toEqual([]);
    return ran;
  };

  test("an action that is not in_progress: not executed yet, waiting for an approval, or ended", async () => {
    for (const status of ["pending", "pending_create", "success", "failed", "cancelled", undefined]) {
      const env = ephemeralSetup();
      const ran = await refused(env, "list-objects", { action: { status } });
      expect([status, ran.answer]).toEqual([status, { ok: false, code: "ACTION_NOT_IN_PROGRESS" }]);
      expect(env.seen).toEqual([`action ${ran.id}`]);
    }
    const env = ephemeralSetup();
    const answer = await env.ephemeral({ ...env.startExecution("list-objects", {}).payload, id: "act-unknown" });
    expect(answer).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  test("an action created by another user than the one the execution was asked for", async () => {
    const cases: Array<[string, Parameters<ReturnType<typeof setup>["execute"]>[2]]> = [
      ["NOT_ACTION_CREATOR", { notification: { requested_by: "u-2" } }],
      ["NOT_ACTION_CREATOR", { action: { created_by: "u-2" } }],
      ["LINK_ACCESS_DENIED", { action: { created_by: null } }],
      ["LINK_ACCESS_DENIED", { action: { created_by: "" } }],
    ];
    for (const [code, options] of cases) {
      const env = ephemeralSetup();
      expect([code, (await refused(env, "list-objects", options)).answer]).toEqual([code, { ok: false, code }]);
    }
  });

  test("parameters other than the ones the execution was started for never run", async () => {
    for (const [name, options] of [
      ["the stored parameters changed", { action: { parameters: { key: "docs/b.txt" } } }],
      ["another digest", { notification: { parameters_digest: parametersDigest({ key: "docs/b.txt" }) } }],
      ["parameters in the delivery", { notification: { parameters: { key: "docs/b.txt" }, parameters_digest: parametersDigest({ key: "docs/b.txt" }) } }],
    ] as const) {
      const env = ephemeralSetup();
      const ran = await refused(env, "head-object", options as Parameters<ReturnType<typeof setup>["execute"]>[2]);
      expect([name, ran.answer]).toEqual([name, { ok: false, code: "PARAMETERS_MISMATCH" }]);
      // Refused before the link or authz were read.
      expect(env.seen).toEqual([`action ${ran.id}`]);
    }
  });

  test("the action must be this link's, of an ephemeral specification, and one of the four reads of the link's specification", async () => {
    const durable = () => ephemeralSpecifications().map((specification) => ({ ...specification, annotations: {} }));
    const everyAnnotated = () => ephemeralSpecifications().map((specification) => ({ ...specification, annotations: { execution: "ephemeral", timeout_ms: 20000 } }));
    const cases: Array<[string, string, Parameters<ReturnType<typeof setup>["execute"]>[2], SetupOptions?]> = [
      ["NOT_A_BROWSER_ACTION", "list-objects", { action: { link_id: "lnk-2" } }],
      ["ACTION_NOT_EPHEMERAL", "list-objects", {}, { specifications: durable }],
      ["NOT_A_BROWSER_ACTION", "presign-upload", {}, { specifications: everyAnnotated, allowWrites: true }],
      ["NOT_A_BROWSER_ACTION", "delete-object", {}, { specifications: everyAnnotated, allowWrites: true }],
      ["NOT_A_BROWSER_ACTION", "delete-folder", {}, { specifications: everyAnnotated, allowWrites: true }],
      ["NOT_A_BROWSER_ACTION", "rotate-key", {}, { specifications: everyAnnotated }],
      ["NOT_A_BROWSER_ACTION", "list-objects", { action: { specification_id: "as-elsewhere" } }],
    ];
    for (const [code, slug, options, setupOptions] of cases) {
      const env = ephemeralSetup(undefined, setupOptions);
      expect([code, slug, (await refused(env, slug, options, PARAMETERS[slug] ?? {})).answer]).toEqual([code, slug, { ok: false, code }]);
    }
  });

  test("an action that moved to in_progress longer ago than its specification's timeout, plus the clock margin", async () => {
    const T = Date.parse("2026-06-01T12:00:00.000Z");
    const at = (ms: number) => new Date(T - ms).toISOString();
    const timeout = 20000;
    const cases: Array<[string, unknown, boolean]> = [
      ["just now", at(0), true],
      ["at the edge", at(timeout + CLOCK_SKEW_MS), true],
      ["past the edge", at(timeout + CLOCK_SKEW_MS + 1), false],
      ["an hour ago", at(3_600_000), false],
      ["ahead, within the margin", at(-CLOCK_SKEW_MS), true],
      ["ahead, past the margin", at(-CLOCK_SKEW_MS - 1), false],
      ["a date with no time", "2026-06-01", false],
      ["no time at all", undefined, false],
      ["not a time", "soon", false],
    ];
    for (const [name, updated_at, runs] of cases) {
      const env = ephemeralSetup(undefined, { now: () => T });
      const ran = await env.execute("list-objects", { prefix: "docs/" }, { action: { updated_at: updated_at as string } });
      expect([name, ran.answer.ok, ran.answer.code]).toEqual([name, runs, runs ? undefined : "ACTION_EXPIRED"]);
      if (!runs) expect([name, env.calls, ran.answer.sealed]).toEqual([name, [], undefined]);
    }
    // A specification without a timeout is held to the longest service-api waits.
    for (const [ms, runs] of [[EXECUTION_TIMEOUT_MAX_MS + CLOCK_SKEW_MS, true], [EXECUTION_TIMEOUT_MAX_MS + CLOCK_SKEW_MS + 1, false]] as const) {
      const env = ephemeralSetup(undefined, { now: () => T, specifications: () => ephemeralSpecifications().map((specification) => ({ ...specification, annotations: specification.annotations?.execution ? { execution: "ephemeral" } : {} })) });
      expect([ms, (await env.execute("list-objects", {}, { action: { updated_at: at(ms) } })).answer.ok]).toEqual([ms, runs]);
    }
  });

  test("a link that is not open, or names no specification", async () => {
    for (const link of [baseLink({ status: "deleting" }), baseLink({ specification_id: undefined })]) {
      const env = ephemeralSetup({ "lnk-1": link });
      expect((await refused(env, "list-objects", {})).answer).toEqual({ ok: false, code: "LINK_NOT_READY" });
    }
  });

  test("a reply key other than the one bound to the action: REPLY_KEY_MISMATCH, the code alone, before the link, authz or S3", async () => {
    const bytes = Buffer.from(CLIENT.replyKey, "base64url");
    const cases: Array<[string, Parameters<ReturnType<typeof setup>["execute"]>[2]]> = [
      ["the delivery carries another key", { notification: { reply_key: OTHER.replyKey } }],
      ["the action is bound to another key", { action: { results: { reply_key_sha256: fingerprintOf(OTHER.replyKey) } } }],
      ["results without a fingerprint", { action: { results: {} } }],
      ["no results at all", { action: { results: null } }],
      ["a fingerprint in upper case", { action: { results: { reply_key_sha256: fingerprintOf(CLIENT.replyKey).toUpperCase() } } }],
      ["the sha256 of the key's bytes, not of its text", { action: { results: { reply_key_sha256: createHash("sha256").update(bytes).digest("hex") } } }],
      ["the key itself instead of its fingerprint", { action: { results: { reply_key_sha256: CLIENT.replyKey } } }],
      ["a fingerprint that is not a string", { action: { results: { reply_key_sha256: 7 } } }],
    ];
    for (const [name, options] of cases) {
      const env = ephemeralSetup();
      const ran = await refused(env, "list-objects", options);
      expect([name, ran.answer]).toEqual([name, { ok: false, code: "REPLY_KEY_MISMATCH" }]);
      expect([name, env.seen, env.asked, env.assumed]).toEqual([name, [`action ${ran.id}`], [], []]);
    }
  });

  test("a reply key of the right form that no answer can be sealed to: BAD_REQUEST, the code alone", async () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // The last character of 32 bytes in base64url carries 4 bits and two zero bits: the next character sets one of those.
    const nonCanonical = `${CLIENT.replyKey.slice(0, -1)}${alphabet[alphabet.indexOf(CLIENT.replyKey.at(-1)!) + 1]}`;
    // A low-order point, and a spelling that is not the canonical one of its 32 bytes.
    for (const replyKey of ["A".repeat(43), nonCanonical]) {
      const env = ephemeralSetup();
      const ran = await refused(env, "list-objects", { keyPair: { privateKey: CLIENT.privateKey, replyKey } });
      expect([replyKey, ran.answer]).toEqual([replyKey, { ok: false, code: "BAD_REQUEST" }]);
      expect(env.asked).toEqual([]);
    }
  });

  test("invalid parameters, once the action is verified: BAD_REQUEST, the details sealed", async () => {
    const env = ephemeralSetup();
    const ran = await refused(env, "list-objects", {}, { prefix: "/bad" });
    expect(ran.answer.code).toBe("BAD_REQUEST");
    expect(ran.error?.message).toContain("prefix");
  });

  test("the user who created the action must hold the link permission the read needs", async () => {
    const env = ephemeralSetup(undefined, { grants: () => false });
    for (const slug of READS) {
      const ran = await refused(env, slug, {});
      expect([slug, ran.answer.code, ran.error?.message]).toEqual([slug, "LINK_ACCESS_DENIED", expect.stringContaining(linkPermission(slug, DEFAULT_LINK_PERMISSIONS))]);
    }
  });

  test("the read permission is the configured one (S3_BROWSER_PERMISSION_READ): a user who holds only service:link:read is refused", async () => {
    const { permissions } = browserSettingsOf({ S3_BROWSER_PERMISSION_READ: "example:objects:read" });
    for (const slug of READS) {
      const env = ephemeralSetup(undefined, { permissions });
      const ran = await env.execute(slug, PARAMETERS[slug]);
      expect([slug, ran.answer.ok]).toEqual([slug, true]);
      expect(env.asked).toEqual([`u-1 example:objects:read ${APP_NRN}`]);
      const linkOnly = ephemeralSetup(undefined, { permissions, grants: (_user, action) => action === "service:link:read" });
      const denied = await refused(linkOnly, slug, {});
      expect([slug, denied.answer.code, denied.error?.message]).toEqual([slug, "LINK_ACCESS_DENIED", expect.stringContaining("it needs example:objects:read on the link")]);
    }
  });

  test("a worker without a link role account answers without a single call", async () => {
    for (const linkRole of [{}, { accountId: "" }]) {
      const env = ephemeralSetup(undefined, { linkRole });
      const ran = await refused(env, "list-objects", {});
      expect(ran.answer).toEqual({ ok: false, code: "LINK_ROLE_NOT_CONFIGURED" });
      expect(env.seen).toEqual([]);
    }
  });

  test("a delivery with no valid action id, link id, requester, parameters digest or reply key is refused without a call", async () => {
    const env = ephemeralSetup();
    const { payload } = env.startExecution("list-objects", {});
    for (const broken of [{ id: "../x" }, { id: undefined }, { link: { id: 7 } }, { link: undefined }, { requested_by: undefined }, { requested_by: "" }, { requested_by: 7 }, { parameters_digest: undefined }, { parameters_digest: "abc" }, { parameters_digest: "A".repeat(64) }, { reply_key: undefined }, { reply_key: "" }, { reply_key: "short" }, { reply_key: `${CLIENT.replyKey}=` }, { reply_key: CLIENT.replyKey.replace(/.$/, "/") }, { reply_key: 7 }]) {
      expect([broken, await env.ephemeral({ ...payload, ...broken })]).toEqual([broken, { ok: false, code: "BAD_REQUEST" }]);
    }
    expect(env.seen).toEqual([]);
  });

  test("a second delivery of the same action while the first runs is refused", async () => {
    const env = ephemeralSetup();
    const { payload } = env.startExecution("list-objects", {});
    const [first, second] = await Promise.all([env.ephemeral(payload), env.ephemeral(payload)]);
    expect([first.ok, second]).toEqual([true, { ok: false, code: "ALREADY_TAKEN" }]);
    expect(env.calls).toHaveLength(1);
  });

  test("a second execute: refused once the action is no longer in_progress, and with another key while it still is", async () => {
    const env = ephemeralSetup();
    const { id, payload } = env.startExecution("list-objects", {});
    expect((await env.ephemeral(payload)).ok).toBe(true);
    // Another tab's key for the same action: service-api kept the first execute's fingerprint.
    const again = executionOf(id, "list-objects", "lnk-1", {}, { reply_key: OTHER.replyKey });
    expect(await env.ephemeral(again)).toEqual({ ok: false, code: "REPLY_KEY_MISMATCH" });
    // service-api ended the action from the first answer.
    env.actions.set(id, { ...env.actions.get(id)!, status: "success" });
    for (const delivery of [payload, again]) expect(await env.ephemeral(delivery)).toEqual({ ok: false, code: "ACTION_NOT_IN_PROGRESS" });
    expect(env.calls).toHaveLength(1);
    expect(env.updates).toEqual([]);
  });
});

describe("failures after the checks", () => {
  test("an S3 error: its name, in service-api's form, in clear; the details sealed", async () => {
    const { store } = recordingStore();
    store.head = async () => {
      throw new StoreError("NoSuchKey: The specified key does not exist.", 404, "NoSuchKey");
    };
    const env = ephemeralSetup(undefined, { store });
    const ran = await env.execute("head-object", { key: "docs/a.txt" });
    expect(ran.answer.code).toBe("NO_SUCH_KEY");
    expect(ran.error).toEqual({ status: 404, code: "NoSuchKey", message: "NoSuchKey: The specified key does not exist." });
    expect(env.updates).toEqual([]);
  });

  test("a result too large to seal answers RESULT_TOO_LARGE", async () => {
    const env = ephemeralSetup(undefined, { sealMaxBytes: 64 });
    const ran = await env.execute("list-objects", { prefix: "docs/" });
    expect(ran.answer).toMatchObject({ ok: false, code: "RESULT_TOO_LARGE" });
  });

  test("a service-api read that fails answers PLATFORM, without running anything", async () => {
    for (const failing of ["action", "link", "specifications"]) {
      const env = ephemeralSetup(undefined, { failing: [failing] });
      const ran = await env.execute("list-objects", {});
      expect([failing, ran.answer]).toEqual([failing, { ok: false, code: "PLATFORM" }]);
      expect(env.calls).toEqual([]);
    }
  });

  test("an STS failure leaves no credential in the answer", async () => {
    const env = ephemeralSetup({ [ROLE_LINK_ID]: roleLink() }, { sts: async () => Promise.reject(Object.assign(new Error(`denied for ${SESSION.secretAccessKey}`), { name: "AccessDenied" })) });
    const ran = await env.execute("list-objects", {}, { linkId: ROLE_LINK_ID });
    expect(ran.answer.code).toBe("LINK_ROLE_DENIED");
    expect(JSON.stringify(ran)).not.toContain(SESSION.secretAccessKey);
  });
});

describe("what leaves the worker", () => {
  test("the log names ids, slugs and codes, never a parameter, the reply key or the answer; no credential anywhere", async () => {
    const env = ephemeralSetup();
    const answers: string[] = [];
    for (const slug of READS) answers.push(JSON.stringify(await env.execute(slug, PARAMETERS[slug])));
    answers.push(JSON.stringify(await env.execute("list-objects", { prefix: "/bad" })));
    answers.push(JSON.stringify(await env.execute("list-objects", { prefix: "docs/" }, { action: { parameters: { prefix: "other/" } } })));
    answers.push(JSON.stringify(await env.execute("list-objects", { prefix: "docs/" }, { notification: { reply_key: OTHER.replyKey } })));
    const log = env.logs.join("\n");
    expect(log).toContain("[s3-browser]");
    for (const word of ["docs/", "other/", "report", "a.txt", "link-bucket", "/bad", CLIENT.replyKey, OTHER.replyKey, fingerprintOf(CLIENT.replyKey), "https://"]) expect(log).not.toContain(word);
    for (const text of [log, ...answers]) for (const value of [SECRET, KEY_ID, ...Object.values(SESSION)]) expect(text).not.toContain(value);
  });

  test("a durable delivery of an ephemeral action is left alone: it runs only through its execute call, and is never written", async () => {
    const env = ephemeralSetup();
    const id = env.create("list-objects", { prefix: "docs/" });
    const outcome = await env.handler(notificationOf(id, "list-objects", "lnk-1", {}));
    expect(outcome).toMatchObject({ status: "ignored", code: "ACTION_IS_EPHEMERAL" });
    expect(env.actions.get(id)!.status).toBe("pending");
    expect(env.updates).toEqual([]);
    expect(env.calls).toEqual([]);
  });

  test("a read whose specification is not ephemeral stays durable: sealed to the reply key among its parameters", async () => {
    const env = setup();
    const id = env.create("list-objects", { prefix: "docs/", reply_key: OTHER.replyKey }, { replyKey: false });
    expect(await env.handler(notificationOf(id, "list-objects", "lnk-1", {}))).toMatchObject({ status: "success" });
    const sealed = env.actions.get(id)!.results!.sealed as Parameters<typeof openSealed>[0];
    expect(openSealed(sealed, OTHER.privateKey, id)).toMatchObject({ ok: true, data: { prefix: "docs/" } });
    expect(() => openSealed(sealed, CLIENT.privateKey, id)).toThrow();
  });

  test("presign-upload stays durable: the durable route runs it, and the ephemeral route refuses it", async () => {
    const env = ephemeralSetup(undefined, { allowWrites: true });
    const ran = await env.run("presign-upload", PARAMETERS["presign-upload"]);
    expect(ran.outcome.status).toBe("success");
    const executed = await env.execute("presign-upload", PARAMETERS["presign-upload"]);
    expect(executed.answer).toEqual({ ok: false, code: "NOT_A_BROWSER_ACTION" });
  });
});

describe("the pieces", () => {
  test("the digest matches service-api's, byte for byte", () => {
    expect(parametersDigest({ sql: "select 1 -- ñ", limit: 200, nested: { b: 1, a: [2, { d: 1, c: "\u2028" }] } })).toBe("bfc6b87eb1112fbf78549d2b0dc5cb018be589e7af6a7a90d3b2b17f97af8b32");
    expect(parametersDigest(undefined)).toBe("44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
    expect(parametersDigest(null)).toBe(parametersDigest({}));
    expect(parametersDigest({ prefix: "docs/" })).toBe("af01a8a47caac3fd5f01545d1de4ed3e041257192cf0c45d6f6bd86b77c6b8c4");
    // Key order does not matter, at any depth.
    expect(parametersDigest({ b: { y: 1, x: 2 }, a: 1 })).toBe(parametersDigest({ a: 1, b: { x: 2, y: 1 } }));
  });

  test("the reply key's fingerprint: sha256 of its text as received, not of the bytes it decodes to", () => {
    const replyKey = "e06Qm75__kTEZaIgA31gjuNYl9Me-XLwf3SJLLD3PxM";
    expect(replyKeyFingerprint(replyKey)).toBe("68f5107599af0a2b77c91b3a36db3a55af80fd5e08944aa7857d0acb2f0c4f87");
    expect(replyKeyFingerprint(replyKey)).not.toBe("d19bf3f082782c87b783fe7134698aeff6e66d9f86afaf7cf9e9b8bf40bab3ff");
    expect(replyKeyFingerprint(CLIENT.replyKey)).toBe(fingerprintOf(CLIENT.replyKey));
  });

  test("wire codes: the worker's own as they are; AWS names in upper snake case; anything else WORKER", () => {
    expect(wireCode("LINK_ACCESS_DENIED")).toBe("LINK_ACCESS_DENIED");
    expect(wireCode("S3")).toBe("S3");
    expect(wireCode("NoSuchKey")).toBe("NO_SUCH_KEY");
    expect(wireCode("AccessDenied")).toBe("ACCESS_DENIED");
    expect(wireCode("CredentialsProviderError")).toBe("CREDENTIALS_PROVIDER_ERROR");
    expect(wireCode("SlowDown")).toBe("SLOW_DOWN");
    expect(wireCode("XAmzContentSHA256Mismatch")).toBe("X_AMZ_CONTENT_SHA256_MISMATCH");
    expect(wireCode("Error.Name")).toBe("ERROR_NAME");
    expect(wireCode("A".repeat(80))).toHaveLength(64);
    for (const code of ["", "123", "--"]) expect(wireCode(code)).toBe("WORKER");
  });

  test("an execution's timeout: the specification's, within service-api's limit", () => {
    expect(executionTimeoutOf({ id: "s", annotations: { execution: "ephemeral", timeout_ms: 20000 } })).toBe(20000);
    for (const annotations of [{ execution: "ephemeral" }, { timeout_ms: 0 }, { timeout_ms: 30000 }, { timeout_ms: 1.5 }, { timeout_ms: "20000" }, null, undefined]) {
      expect([annotations, executionTimeoutOf({ id: "s", annotations })]).toEqual([annotations, EXECUTION_TIMEOUT_MAX_MS]);
    }
  });

  test("which payloads are executions", () => {
    expect(isEphemeralPayload({ action: EXECUTE_ACTION })).toBe(true);
    for (const action of ["service:action:create", "service:action:update", undefined]) expect(isEphemeralPayload({ action, specification: { slug: "list-objects" } })).toBe(false);
    expect(BROWSER_ACTIONS.filter((slug) => !EPHEMERAL_ACTIONS.has(slug))).toEqual(["presign-upload", "delete-object", "delete-folder"]);
  });
});
