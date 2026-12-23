import { describe, expect, test } from "bun:test";
import { CLOCK_SKEW_MS, EXECUTE_ACTION, EXECUTION_TIMEOUT_DEFAULT_MS, EXECUTION_TIMEOUT_MAX_MS, executionTimeoutOf, isSyncPayload, wireCode } from "../src/syncAction";
import { LINK_PERMISSION } from "../src/handler";
import { BROWSER_ACTIONS, SYNC_ACTIONS } from "../src/protocol";
import { StoreError } from "../src/s3";
import { createReplyKey, openSealed } from "../src/seal";
import { APP_NRN, CLIENT, KEY_ID, ROLE_LINK_ID, SECRET, SESSION, SPEC_ID, type SetupOptions, baseLink, syncSpecifications, notificationOf, openAnswer, recordingStore, roleLink, setup } from "./support";

// The S3 browser's reads as sync link actions (syncAction.ts): service-api moves the action to
// in_progress with the execute call's input, a reply key, in its results and delivers its identifiers
// synchronously; the worker reads the action back, runs it and answers on stdout, sealed to that key,
// without ever writing to the action.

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

/** The worker with this repository's specifications: the four reads sync. */
const syncSetup = (links?: Parameters<typeof setup>[0], options: SetupOptions = {}) => setup(links, { specifications: syncSpecifications, ...options });

describe("an execution the worker runs", () => {
  test("each of the four reads answers its data alone, sealed to the execute call's reply key, and never writes to the action", async () => {
    expect([...SYNC_ACTIONS].sort()).toEqual([...READS].sort());
    for (const slug of READS) {
      const env = syncSetup();
      const ran = await env.execute(slug, PARAMETERS[slug]);
      expect([slug, Object.keys(ran.answer)]).toEqual([slug, ["sealed"]]);
      expect(ran.opened?.ok).toBe(true);
      expect(env.calls.map((call) => call.op)).toEqual([OPERATION[slug]!]);
      expect(env.updates).toEqual([]);
      expect(env.actions.get(ran.id)!.status).toBe("in_progress");
      // The parameters hold no reply key; the results only the input service-api stored.
      expect(env.actions.get(ran.id)!.parameters).toEqual(PARAMETERS[slug]!);
      expect(env.actions.get(ran.id)!.results).toEqual({ execution_input: { reply_key: CLIENT.replyKey } });
      // The action is read first: the proof the delivery is genuine, before anything else.
      expect(env.seen[0]).toBe(`action ${ran.id}`);
      expect(env.asked).toEqual([`u-1 ${LINK_PERMISSION[slug]} ${APP_NRN}`]);
    }
  });

  test("the reads run through the link's own role, in a session named after the action", async () => {
    const env = syncSetup({ [ROLE_LINK_ID]: roleLink() });
    const ran = await env.execute("list-objects", { prefix: "docs/" }, { linkId: ROLE_LINK_ID });
    expect(ran.answer.error).toBeUndefined();
    expect(env.assumed).toHaveLength(1);
    expect(env.assumed[0]!.sessionName).toBe(`s3-browser-${ran.id}`);
    expect(env.calls[0]!.target).toMatchObject({ bucket: "link-bucket", region: "sa-east-1", credentials: { accessKeyId: SESSION.accessKeyId } });
  });

  test("the stored specification decides which read runs, never the delivery's slug", async () => {
    const env = syncSetup();
    const { id, payload } = env.startExecution("head-object", { key: "docs/a.txt" });
    const answer = await env.sync({ ...payload, specification: { id: SPEC_ID["list-objects"], slug: "list-objects" } });
    expect(openAnswer(id, answer).data).toMatchObject({ key: "docs/a.txt" });
    expect(env.calls.map((call) => call.op)).toEqual(["head"]);
  });

  test("a specification cached before it became sync is read again, fresh", async () => {
    const env = syncSetup(undefined, { specifications: (fresh) => (fresh ? syncSpecifications() : syncSpecifications().map((specification) => ({ ...specification, annotations: {} }))) });
    const ran = await env.execute("list-objects", { prefix: "docs/" });
    expect(ran.answer.error).toBeUndefined();
    expect(env.seen).toContain("specifications ls-connect fresh");
  });
});

describe("the answer is sealed to the reply key stored on the action", () => {
  test("it opens with the private half of the key the execute call carried, and with no other", async () => {
    for (const keyPair of [CLIENT, OTHER]) {
      const env = syncSetup();
      const ran = await env.execute("list-objects", { prefix: "docs/" }, { keyPair });
      expect(ran.answer.error).toBeUndefined();
      expect(ran.opened).toMatchObject({ ok: true, data: { prefix: "docs/" } });
      const other = keyPair === CLIENT ? OTHER : CLIENT;
      expect(() => openSealed(ran.answer.sealed!, other.privateKey, ran.id)).toThrow();
    }
  });

  test("so is a failure's: its details open only with that key", async () => {
    const env = syncSetup(undefined, { grants: () => false });
    const ran = await env.execute("list-objects", { prefix: "docs/" }, { keyPair: OTHER });
    expect(ran.answer.error?.code).toBe("LINK_ACCESS_DENIED");
    expect(ran.error?.code).toBe("LINK_ACCESS_DENIED");
    expect(() => openSealed(ran.answer.sealed!, CLIENT.privateKey, ran.id)).toThrow();
  });

  test("a key anywhere in the delivery is never used", async () => {
    const env = syncSetup();
    const ran = await env.execute("list-objects", { prefix: "docs/" }, { notification: { reply_key: OTHER.replyKey, parameters: { prefix: "docs/", reply_key: OTHER.replyKey }, execution_input: { reply_key: OTHER.replyKey }, results: { execution_input: { reply_key: OTHER.replyKey } } } });
    expect(ran.answer.error).toBeUndefined();
    expect(() => openSealed(ran.answer.sealed!, OTHER.privateKey, ran.id)).toThrow();
  });

  test("a reply key among the stored parameters is refused: a sync read's parameters hold none", async () => {
    const env = syncSetup();
    const ran = await env.execute("list-objects", { prefix: "docs/", reply_key: OTHER.replyKey });
    expect(ran.answer.error?.code).toBe("BAD_REQUEST");
    expect(ran.error?.message).toContain("reply_key");
    expect(env.calls).toEqual([]);
    expect(env.asked).toEqual([]);
  });

  test("the seal is bound to the action id: it does not open as another action's answer", async () => {
    const env = syncSetup();
    const ran = await env.execute("head-object", { key: "docs/a.txt" });
    expect(() => openSealed(ran.answer.sealed!, CLIENT.privateKey, "act-other")).toThrow();
  });
});

describe("refusals: the code alone before the action is verified; no S3 call, no write", () => {
  const refused = async (env: ReturnType<typeof setup>, slug: string, options: Parameters<ReturnType<typeof setup>["execute"]>[2], parameters = PARAMETERS[slug]) => {
    const ran = await env.execute(slug, parameters, options);
    expect(ran.answer.error).toBeDefined();
    expect(env.calls).toEqual([]);
    expect(env.updates).toEqual([]);
    return ran;
  };

  test("an action that is not in_progress: not executed yet, waiting for an approval, or ended", async () => {
    for (const status of ["pending", "pending_create", "success", "failed", "cancelled", undefined]) {
      const env = syncSetup();
      const ran = await refused(env, "list-objects", { action: { status } });
      expect([status, ran.answer]).toEqual([status, { error: { code: "ACTION_NOT_IN_PROGRESS" } }]);
      expect(env.seen).toEqual([`action ${ran.id}`]);
    }
    const env = syncSetup();
    const answer = await env.sync({ ...env.startExecution("list-objects", {}).payload, id: "act-unknown" });
    expect(answer).toEqual({ error: { code: "NOT_FOUND" } });
  });

  test("an action created by another user than the one the execution was asked for", async () => {
    const cases: Array<[string, Parameters<ReturnType<typeof setup>["execute"]>[2]]> = [
      ["NOT_ACTION_CREATOR", { notification: { requested_by: "u-2" } }],
      ["NOT_ACTION_CREATOR", { action: { created_by: "u-2" } }],
      ["LINK_ACCESS_DENIED", { action: { created_by: null } }],
      ["LINK_ACCESS_DENIED", { action: { created_by: "" } }],
    ];
    for (const [code, options] of cases) {
      const env = syncSetup();
      expect([code, (await refused(env, "list-objects", options)).answer]).toEqual([code, { error: { code } }]);
    }
  });

  test("parameters in the delivery are never used: the action's own run", async () => {
    const env = syncSetup();
    const ran = await env.execute("head-object", { key: "docs/a.txt" }, { notification: { parameters: { key: "docs/b.txt" } } });
    expect(ran.data).toMatchObject({ key: "docs/a.txt" });
    expect(env.calls.map((call) => call.arg)).toEqual(["docs/a.txt"]);
  });

  test("the action must be this link's, of a sync specification with persist_result false, and one of the four reads of the link's specification", async () => {
    const durable = () => syncSpecifications().map((specification) => ({ ...specification, annotations: {} }));
    const everyAnnotated = () => syncSpecifications().map((specification) => ({ ...specification, annotations: { execution: "sync", persist_result: false, timeout_ms: 20000 } }));
    const annotated = (annotations: Record<string, unknown>) => () => syncSpecifications().map((specification) => ({ ...specification, annotations }));
    const cases: Array<[string, string, Parameters<ReturnType<typeof setup>["execute"]>[2], SetupOptions?]> = [
      ["NOT_A_BROWSER_ACTION", "list-objects", { action: { link_id: "lnk-2" } }],
      ["ACTION_NOT_SYNC", "list-objects", {}, { specifications: durable }],
      ["ACTION_NOT_SYNC", "list-objects", {}, { specifications: annotated({ execution: "async", persist_result: false }) }],
      ["ACTION_NOT_SYNC", "list-objects", {}, { specifications: annotated({ execution: "sync", timeout_ms: 20000 }) }],
      ["ACTION_NOT_SYNC", "list-objects", {}, { specifications: annotated({ execution: "sync", persist_result: true, timeout_ms: 20000 }) }],
      ["ACTION_NOT_SYNC", "list-objects", {}, { specifications: annotated({ execution: "sync", persist_result: "false", timeout_ms: 20000 }) }],
      ["NOT_A_BROWSER_ACTION", "presign-upload", {}, { specifications: everyAnnotated, allowWrites: true }],
      ["NOT_A_BROWSER_ACTION", "delete-object", {}, { specifications: everyAnnotated, allowWrites: true }],
      ["NOT_A_BROWSER_ACTION", "delete-folder", {}, { specifications: everyAnnotated, allowWrites: true }],
      ["NOT_A_BROWSER_ACTION", "rotate-key", {}, { specifications: everyAnnotated }],
      ["NOT_A_BROWSER_ACTION", "list-objects", { action: { specification_id: "as-elsewhere" } }],
    ];
    for (const [code, slug, options, setupOptions] of cases) {
      const env = syncSetup(undefined, setupOptions);
      expect([code, slug, (await refused(env, slug, options, PARAMETERS[slug] ?? {})).answer]).toEqual([code, slug, { error: { code } }]);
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
      const env = syncSetup(undefined, { now: () => T });
      const ran = await env.execute("list-objects", { prefix: "docs/" }, { action: { updated_at: updated_at as string } });
      expect([name, ran.answer.error?.code]).toEqual([name, runs ? undefined : "ACTION_EXPIRED"]);
      if (!runs) expect([name, env.calls, ran.answer.sealed]).toEqual([name, [], undefined]);
    }
    // A specification without a timeout is held to service-api's default wait.
    for (const [ms, runs] of [[EXECUTION_TIMEOUT_DEFAULT_MS + CLOCK_SKEW_MS, true], [EXECUTION_TIMEOUT_DEFAULT_MS + CLOCK_SKEW_MS + 1, false]] as const) {
      const env = syncSetup(undefined, { now: () => T, specifications: () => syncSpecifications().map((specification) => ({ ...specification, annotations: specification.annotations?.execution ? { execution: "sync", persist_result: false } : {} })) });
      expect([ms, !(await env.execute("list-objects", {}, { action: { updated_at: at(ms) } })).answer.error]).toEqual([ms, runs]);
    }
  });

  test("a link that is not open, or names no specification", async () => {
    for (const link of [baseLink({ status: "deleting" }), baseLink({ specification_id: undefined })]) {
      const env = syncSetup({ "lnk-1": link });
      expect((await refused(env, "list-objects", {})).answer).toEqual({ error: { code: "LINK_NOT_READY" } });
    }
  });

  test("an action without a well-formed reply key in its execution input: BAD_REQUEST, the code alone, before the link, authz or S3", async () => {
    const input = (reply_key: unknown) => ({ execution_input: { reply_key } });
    const stored: Array<Record<string, unknown> | null> = [null, {}, { execution_input: null }, { execution_input: CLIENT.replyKey }, { execution_input: {} }, { reply_key: CLIENT.replyKey }, input(""), input("short"), input(`${CLIENT.replyKey}=`), input(CLIENT.replyKey.replace(/.$/, "/")), input(7)];
    for (const results of stored) {
      const env = syncSetup();
      // A key in the delivery does not stand in for the stored one.
      const ran = await refused(env, "list-objects", { action: { results }, notification: { reply_key: CLIENT.replyKey } });
      expect([results, ran.answer]).toEqual([results, { error: { code: "BAD_REQUEST" } }]);
      expect([results, env.seen, env.asked, env.assumed]).toEqual([results, [`action ${ran.id}`], [], []]);
    }
  });

  test("a reply key of the right form that no answer can be sealed to: BAD_REQUEST, the code alone", async () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // The last character of 32 bytes in base64url carries 4 bits and two zero bits: the next character sets one of those.
    const nonCanonical = `${CLIENT.replyKey.slice(0, -1)}${alphabet[alphabet.indexOf(CLIENT.replyKey.at(-1)!) + 1]}`;
    // A low-order point, and a spelling that is not the canonical one of its 32 bytes.
    for (const replyKey of ["A".repeat(43), nonCanonical]) {
      const env = syncSetup();
      const ran = await refused(env, "list-objects", { keyPair: { privateKey: CLIENT.privateKey, replyKey } });
      expect([replyKey, ran.answer]).toEqual([replyKey, { error: { code: "BAD_REQUEST" } }]);
      expect(env.asked).toEqual([]);
    }
  });

  test("invalid parameters, once the action is verified: BAD_REQUEST, the details sealed", async () => {
    const env = syncSetup();
    const ran = await refused(env, "list-objects", {}, { prefix: "/bad" });
    expect(ran.answer.error?.code).toBe("BAD_REQUEST");
    expect(ran.error?.message).toContain("prefix");
  });

  test("the user who created the action must hold the link permission the read needs", async () => {
    const env = syncSetup(undefined, { grants: () => false });
    for (const slug of READS) {
      const ran = await refused(env, slug, {});
      expect([slug, ran.answer.error?.code, ran.error?.message]).toEqual([slug, "LINK_ACCESS_DENIED", expect.stringContaining(LINK_PERMISSION[slug]!)]);
    }
  });

  test("a worker without a link role account answers without a single call", async () => {
    for (const linkRole of [{}, { accountId: "" }]) {
      const env = syncSetup(undefined, { linkRole });
      const ran = await refused(env, "list-objects", {});
      expect(ran.answer).toEqual({ error: { code: "LINK_ROLE_NOT_CONFIGURED" } });
      expect(env.seen).toEqual([]);
    }
  });

  test("a delivery with no valid action id, link id or requester is refused without a call", async () => {
    const env = syncSetup();
    const { payload } = env.startExecution("list-objects", {});
    for (const broken of [{ id: "../x" }, { id: undefined }, { link: { id: 7 } }, { link: undefined }, { requested_by: undefined }, { requested_by: "" }, { requested_by: 7 }]) {
      expect([broken, await env.sync({ ...payload, ...broken })]).toEqual([broken, { error: { code: "BAD_REQUEST" } }]);
    }
    expect(env.seen).toEqual([]);
  });

  test("a second delivery of the same action while the first runs is refused", async () => {
    const env = syncSetup();
    const { payload } = env.startExecution("list-objects", {});
    const [first, second] = await Promise.all([env.sync(payload), env.sync(payload)]);
    expect([first.error, second]).toEqual([undefined, { error: { code: "ALREADY_TAKEN" } }]);
    expect(env.calls).toHaveLength(1);
  });

  test("a delivery that comes after service-api ended the action is refused", async () => {
    const env = syncSetup();
    const { id, payload } = env.startExecution("list-objects", {});
    expect((await env.sync(payload)).error).toBeUndefined();
    env.actions.set(id, { ...env.actions.get(id)!, status: "success" });
    expect(await env.sync(payload)).toEqual({ error: { code: "ACTION_NOT_IN_PROGRESS" } });
    expect(env.calls).toHaveLength(1);
    expect(env.updates).toEqual([]);
  });
});

describe("failures after the checks", () => {
  test("an S3 error: its name, in upper snake case, in clear; the details sealed", async () => {
    const { store } = recordingStore();
    store.head = async () => {
      throw new StoreError("NoSuchKey: The specified key does not exist.", 404, "NoSuchKey");
    };
    const env = syncSetup(undefined, { store });
    const ran = await env.execute("head-object", { key: "docs/a.txt" });
    expect(ran.answer.error?.code).toBe("NO_SUCH_KEY");
    expect(ran.error).toEqual({ status: 404, code: "NoSuchKey", message: "NoSuchKey: The specified key does not exist." });
    expect(env.updates).toEqual([]);
  });

  test("a result too large to seal answers RESULT_TOO_LARGE", async () => {
    const env = syncSetup(undefined, { sealMaxBytes: 64 });
    const ran = await env.execute("list-objects", { prefix: "docs/" });
    expect(ran.answer).toMatchObject({ error: { code: "RESULT_TOO_LARGE" } });
  });

  test("a service-api read that fails answers PLATFORM, without running anything", async () => {
    for (const failing of ["action", "link", "specifications"]) {
      const env = syncSetup(undefined, { failing: [failing] });
      const ran = await env.execute("list-objects", {});
      expect([failing, ran.answer]).toEqual([failing, { error: { code: "PLATFORM" } }]);
      expect(env.calls).toEqual([]);
    }
  });

  test("an STS failure leaves no credential in the answer", async () => {
    const env = syncSetup({ [ROLE_LINK_ID]: roleLink() }, { sts: async () => Promise.reject(Object.assign(new Error(`denied for ${SESSION.secretAccessKey}`), { name: "AccessDenied" })) });
    const ran = await env.execute("list-objects", {}, { linkId: ROLE_LINK_ID });
    expect(ran.answer.error?.code).toBe("LINK_ROLE_DENIED");
    expect(JSON.stringify(ran)).not.toContain(SESSION.secretAccessKey);
  });
});

describe("what leaves the worker", () => {
  test("the log names ids, slugs and codes, never a parameter, the reply key or the answer; no credential anywhere", async () => {
    const env = syncSetup();
    const answers: string[] = [];
    for (const slug of READS) answers.push(JSON.stringify(await env.execute(slug, PARAMETERS[slug])));
    answers.push(JSON.stringify(await env.execute("list-objects", { prefix: "/bad" })));
    answers.push(JSON.stringify(await env.execute("list-objects", { prefix: "docs/" }, { action: { status: "pending" } })));
    answers.push(JSON.stringify(await env.execute("list-objects", { prefix: "docs/" }, { notification: { reply_key: OTHER.replyKey } })));
    const log = env.logs.join("\n");
    expect(log).toContain("[s3-browser]");
    for (const word of ["docs/", "report", "a.txt", "link-bucket", "/bad", CLIENT.replyKey, OTHER.replyKey, "https://"]) expect(log).not.toContain(word);
    for (const text of [log, ...answers]) for (const value of [SECRET, KEY_ID, ...Object.values(SESSION)]) expect(text).not.toContain(value);
  });

  test("a durable delivery of a sync action is left alone: it runs only through its execute call, and is never written", async () => {
    const env = syncSetup();
    const id = env.create("list-objects", { prefix: "docs/" });
    const outcome = await env.handler(notificationOf(id, "list-objects", "lnk-1", {}));
    expect(outcome).toMatchObject({ status: "ignored", code: "ACTION_IS_SYNC" });
    expect(env.actions.get(id)!.status).toBe("pending");
    expect(env.updates).toEqual([]);
    expect(env.calls).toEqual([]);
  });

  test("a read whose specification is not sync stays durable: sealed to the reply key among its parameters", async () => {
    const env = setup();
    const id = env.create("list-objects", { prefix: "docs/", reply_key: OTHER.replyKey }, { replyKey: false });
    expect(await env.handler(notificationOf(id, "list-objects", "lnk-1", {}))).toMatchObject({ status: "success" });
    const sealed = env.actions.get(id)!.results!.sealed as Parameters<typeof openSealed>[0];
    expect(openSealed(sealed, OTHER.privateKey, id)).toMatchObject({ ok: true, data: { prefix: "docs/" } });
    expect(() => openSealed(sealed, CLIENT.privateKey, id)).toThrow();
  });

  test("presign-upload stays async: the durable route runs it, and the sync route refuses it", async () => {
    const env = syncSetup(undefined, { allowWrites: true });
    const ran = await env.run("presign-upload", PARAMETERS["presign-upload"]);
    expect(ran.outcome.status).toBe("success");
    const executed = await env.execute("presign-upload", PARAMETERS["presign-upload"]);
    expect(executed.answer).toEqual({ error: { code: "NOT_A_BROWSER_ACTION" } });
  });
});

describe("the pieces", () => {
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

  test("an execution's timeout: the specification's, up to service-api's limit, or its 15 s default", () => {
    expect(executionTimeoutOf({ id: "s", annotations: { execution: "sync", persist_result: false, timeout_ms: 20000 } })).toBe(20000);
    expect(executionTimeoutOf({ id: "s", annotations: { timeout_ms: EXECUTION_TIMEOUT_MAX_MS } })).toBe(22000);
    for (const annotations of [{ execution: "sync" }, { timeout_ms: 0 }, { timeout_ms: 22001 }, { timeout_ms: 1.5 }, { timeout_ms: "20000" }, null, undefined]) {
      expect([annotations, executionTimeoutOf({ id: "s", annotations })]).toEqual([annotations, 15000]);
    }
  });

  test("which payloads are executions", () => {
    expect(isSyncPayload({ action: EXECUTE_ACTION })).toBe(true);
    for (const action of ["service:action:create", "service:action:update", undefined]) expect(isSyncPayload({ action, specification: { slug: "list-objects" } })).toBe(false);
    expect(BROWSER_ACTIONS.filter((slug) => !SYNC_ACTIONS.has(slug))).toEqual(["presign-upload", "delete-object", "delete-folder"]);
  });
});
