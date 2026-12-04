import { describe, expect, test } from "bun:test";
import { parametersDigest } from "../src/digest";
import { EXECUTE_ACTION, isEphemeralPayload, wireCode } from "../src/ephemeral";
import { LINK_PERMISSION } from "../src/handler";
import { BROWSER_ACTIONS, EPHEMERAL_ACTIONS } from "../src/protocol";
import { StoreError } from "../src/s3";
import { APP_NRN, CLIENT, KEY_ID, ROLE_LINK_ID, SECRET, SESSION, SPEC_ID, baseLink, openAnswer, recordingStore, roleLink, setup } from "./support";

// The S3 browser's reads as ephemeral link actions (ephemeral.ts): service-api records a running
// execution and delivers it synchronously; the worker verifies it against service-api, runs it and
// answers on stdout, sealed, without ever writing to the action.

const READS = ["list-objects", "search-objects", "head-object", "presign-download", "presign-upload"] as const;
const PARAMETERS: Record<string, Record<string, unknown>> = {
  "list-objects": { prefix: "docs/" },
  "search-objects": { prefix: "docs/", query: "report" },
  "head-object": { key: "docs/a.txt" },
  "presign-download": { key: "docs/a.txt" },
  "presign-upload": { key: "docs/new.txt", size: 3 },
  "delete-object": { key: "docs/a.txt" },
  "delete-folder": { prefix: "docs/" },
};
const OPERATION: Record<string, string> = { "list-objects": "list", "search-objects": "search", "head-object": "head", "presign-download": "presign", "presign-upload": "presignUpload" };

describe("an execution the worker runs", () => {
  test("each of the five reads answers ok with its data sealed to the execution's reply key, and never writes to the action", async () => {
    expect([...EPHEMERAL_ACTIONS].sort()).toEqual([...READS].sort());
    for (const slug of READS) {
      const env = setup(undefined, { allowWrites: true });
      const ran = await env.execute(slug, PARAMETERS[slug]);
      expect([slug, ran.answer.ok, ran.answer.code]).toEqual([slug, true, undefined]);
      expect(Object.keys(ran.answer).sort()).toEqual(["ok", "sealed"]);
      expect(ran.opened?.ok).toBe(true);
      expect(env.calls.map((call) => call.op).filter((op) => op !== "exists")).toEqual([OPERATION[slug]!]);
      expect(env.updates).toEqual([]);
      expect(env.actions.get(ran.id)!.status).toBe("pending");
      // The execution is read first: the proof the delivery is genuine, before anything else.
      expect(env.seen[0]).toBe(`execution ${ran.executionId}`);
      expect(env.asked).toEqual([`u-1 ${LINK_PERMISSION[slug]} ${APP_NRN}`]);
    }
  });

  test("the reads run through the link's own role, in a session named after the action", async () => {
    const env = setup({ [ROLE_LINK_ID]: roleLink() });
    const ran = await env.execute("list-objects", { prefix: "docs/" }, { linkId: ROLE_LINK_ID });
    expect(ran.answer.ok).toBe(true);
    expect(env.assumed).toHaveLength(1);
    expect(env.assumed[0]!.sessionName).toBe(`s3-browser-${ran.id}`);
    expect(env.calls[0]!.target).toMatchObject({ bucket: "link-bucket", region: "sa-east-1", credentials: { accessKeyId: SESSION.accessKeyId } });
  });

  test("the same permission runs several times: each execution is its own, and the action is left as it was", async () => {
    const env = setup();
    const first = env.startExecution("list-objects", { prefix: "docs/" });
    const firstAnswer = await env.ephemeral(first.payload);
    // service-api closed the first execution and records a second one of the same action.
    env.executions.get(first.executionId)!.status = "success";
    const second = env.startExecution("list-objects", { prefix: "docs/" }, { action: { id: first.id } });
    const secondAnswer = await env.ephemeral(second.payload);
    expect([firstAnswer.ok, secondAnswer.ok]).toEqual([true, true]);
    expect(env.calls).toHaveLength(2);
    expect(env.updates).toEqual([]);
    // A late redelivery of the first finds it closed.
    expect(await env.ephemeral(first.payload)).toMatchObject({ ok: false, code: "EXECUTION_NOT_RUNNING" });
  });

  test("an approved permission (pending_create, approval granted) runs: service-api already decided it holds", async () => {
    const env = setup();
    const ran = await env.execute("head-object", { key: "docs/a.txt" }, { action: { status: "pending_create" } });
    expect(ran.answer.ok).toBe(true);
  });

  test("the stored specification decides which read runs, never the delivery's slug", async () => {
    const env = setup();
    const { id, executionId, payload } = env.startExecution("head-object", { key: "docs/a.txt" });
    const answer = await env.ephemeral({ ...payload, specification: { id: SPEC_ID["list-objects"], slug: "list-objects" } });
    expect(openAnswer(id, executionId, answer).data).toMatchObject({ key: "docs/a.txt" });
    expect(env.calls.map((call) => call.op)).toEqual(["head"]);
  });
});

describe("refusals: the answer says why, sealed; no S3 call", () => {
  const refused = async (env: ReturnType<typeof setup>, slug: string, options: Parameters<ReturnType<typeof setup>["execute"]>[2], parameters = PARAMETERS[slug]) => {
    const ran = await env.execute(slug, parameters, options);
    expect(ran.answer.ok).toBe(false);
    expect(env.calls).toEqual([]);
    expect(env.updates).toEqual([]);
    return ran;
  };

  test("an execution that is not running: closed, or never recorded", async () => {
    for (const status of ["success", "failed", undefined]) {
      const env = setup();
      const ran = await refused(env, "list-objects", { execution: { status } });
      expect(ran.answer.code).toBe("EXECUTION_NOT_RUNNING");
      expect(ran.error).toMatchObject({ status: 409, code: "EXECUTION_NOT_RUNNING" });
      expect(env.seen).toEqual([`execution ${ran.executionId}`]);
    }
    const env = setup();
    const { id, payload } = env.startExecution("list-objects", {});
    const answer = await env.ephemeral({ ...payload, execution: { ...(payload.execution as object), id: "exe-forged" } });
    expect(openAnswer(id, "exe-forged", answer).answer.code).toBe("NOT_FOUND");
  });

  test("an execution of another action, or by another user than the one who created the action", async () => {
    const cases: Array<[string, Parameters<ReturnType<typeof setup>["execute"]>[2]]> = [
      ["EXECUTION_MISMATCH", { delivered: { executed_by: "u-2" } }],
      ["LINK_ACCESS_DENIED", { execution: { executed_by: null } }],
      ["LINK_ACCESS_DENIED", { execution: { executed_by: "" } }],
      ["NOT_ACTION_CREATOR", { execution: { executed_by: "u-2" }, delivered: { executed_by: "u-2" } }],
      ["NOT_ACTION_CREATOR", { action: { created_by: null } }],
    ];
    for (const [code, options] of cases) {
      const env = setup();
      expect([code, (await refused(env, "list-objects", options)).answer.code]).toEqual([code, code]);
    }
    // service-api's execution names another action (it 404s, but the worker does not count on it).
    const env = setup();
    const { id, executionId, payload } = env.startExecution("list-objects", {});
    const fake = env.platform.getLinkActionExecution;
    env.platform.getLinkActionExecution = async (...args) => ({ ...(await fake(...args)), action_id: "act-other" });
    expect(openAnswer(id, executionId, await env.ephemeral(payload)).answer.code).toBe("EXECUTION_MISMATCH");
  });

  test("parameters other than the ones service-api recorded never run", async () => {
    for (const [name, options] of [
      ["another key", { notification: { parameters: { key: "secret/other.txt" } } }],
      ["an extra field", { notification: { parameters: { key: "docs/a.txt", reply_key: CLIENT.replyKey } } }],
      ["no parameters", { notification: { parameters: undefined } }],
      ["no digest recorded", { execution: { parameters_digest: null } }],
    ] as const) {
      const env = setup();
      const ran = await refused(env, "head-object", options as Parameters<ReturnType<typeof setup>["execute"]>[2]);
      expect([name, ran.answer.code]).toEqual([name, "PARAMETERS_MISMATCH"]);
      // Refused before the action, the link or authz were read.
      expect(env.seen).toEqual([`execution ${ran.executionId}`]);
    }
  });

  test("the action must be this link's, ephemeral, and one of the five reads of the link's specification", async () => {
    const cases: Array<[string, string, Parameters<ReturnType<typeof setup>["execute"]>[2]]> = [
      ["NOT_A_BROWSER_ACTION", "list-objects", { action: { link_id: "lnk-2" } }],
      ["ACTION_NOT_EPHEMERAL", "list-objects", { action: { execution_mode: "durable" } }],
      ["ACTION_NOT_EPHEMERAL", "list-objects", { action: { execution_mode: undefined } }],
      ["NOT_A_BROWSER_ACTION", "delete-object", {}],
      ["NOT_A_BROWSER_ACTION", "delete-folder", {}],
      ["NOT_A_BROWSER_ACTION", "rotate-key", {}],
      ["NOT_A_BROWSER_ACTION", "list-objects", { action: { specification_id: "as-elsewhere" } }],
    ];
    for (const [code, slug, options] of cases) {
      const env = setup(undefined, { allowWrites: true });
      expect([code, slug, (await refused(env, slug, options, PARAMETERS[slug] ?? {})).answer.code]).toEqual([code, slug, code]);
    }
  });

  test("a link that is not open, or names no specification", async () => {
    for (const link of [baseLink({ status: "deleting" }), baseLink({ specification_id: undefined })]) {
      const env = setup({ "lnk-1": link });
      expect((await refused(env, "list-objects", {})).answer.code).toBe("LINK_NOT_READY");
    }
  });

  test("the reply key comes with the execution, never in the parameters, and must be usable", async () => {
    const env = setup();
    const inParameters = await refused(env, "list-objects", {}, { prefix: "docs/", reply_key: CLIENT.replyKey });
    expect(inParameters.answer.code).toBe("BAD_REQUEST");
    expect(inParameters.error?.message).toContain("reply_key");
    // No key, or not a usable one: refused with the code alone, nothing to seal to.
    for (const reply_key of [undefined, "short", "A".repeat(43)]) {
      const env = setup();
      const ran = await refused(env, "list-objects", { delivered: { reply_key } });
      expect(ran.answer).toEqual({ ok: false, code: "BAD_REQUEST" });
    }
  });

  test("the user who created the action must hold the link permission the read needs", async () => {
    const env = setup(undefined, { allowWrites: true, grants: () => false });
    for (const slug of READS) {
      const ran = await refused(env, slug, {});
      expect([slug, ran.answer.code, ran.error?.message]).toEqual([slug, "LINK_ACCESS_DENIED", expect.stringContaining(LINK_PERMISSION[slug]!)]);
    }
  });

  test("presign-upload only on a worker that allows writes", async () => {
    const env = setup();
    expect((await refused(env, "presign-upload", {})).answer.code).toBe("WRITES_DISABLED");
  });

  test("a worker without a link role account answers without a single call", async () => {
    for (const linkRole of [{}, { accountId: "" }]) {
      const env = setup(undefined, { linkRole });
      const ran = await refused(env, "list-objects", {});
      expect(ran.answer.code).toBe("LINK_ROLE_NOT_CONFIGURED");
      expect(ran.error?.code).toBe("LINK_ROLE_NOT_CONFIGURED");
      expect(env.seen).toEqual([]);
    }
  });

  test("a delivery with no valid action, link or execution id is refused without a call", async () => {
    const env = setup();
    const { payload } = env.startExecution("list-objects", {});
    for (const broken of [{ id: "../x" }, { link: { id: 7 } }, { link: undefined }, { execution: { reply_key: CLIENT.replyKey } }, { execution: "exe-1" }]) {
      expect((await env.ephemeral({ ...payload, ...broken })).code).toBe("BAD_REQUEST");
    }
    expect(env.seen).toEqual([]);
  });

  test("a second delivery of the same execution while the first runs is refused", async () => {
    const env = setup();
    const { payload } = env.startExecution("list-objects", {});
    const [first, second] = await Promise.all([env.ephemeral(payload), env.ephemeral(payload)]);
    expect([first.ok, second.ok, second.code]).toEqual([true, false, "ALREADY_TAKEN"]);
    expect(env.calls).toHaveLength(1);
  });
});

describe("failures after the checks", () => {
  test("an S3 error: its name, in service-api's form, in clear; the details sealed", async () => {
    const { store } = recordingStore();
    store.head = async () => {
      throw new StoreError("NoSuchKey: The specified key does not exist.", 404, "NoSuchKey");
    };
    const env = setup(undefined, { store });
    const ran = await env.execute("head-object", { key: "docs/a.txt" });
    expect(ran.answer.code).toBe("NO_SUCH_KEY");
    expect(ran.error).toEqual({ status: 404, code: "NoSuchKey", message: "NoSuchKey: The specified key does not exist." });
    expect(env.updates).toEqual([]);
  });

  test("a result too large to seal answers RESULT_TOO_LARGE", async () => {
    const env = setup(undefined, { sealMaxBytes: 64 });
    const ran = await env.execute("list-objects", { prefix: "docs/" });
    expect(ran.answer).toMatchObject({ ok: false, code: "RESULT_TOO_LARGE" });
  });

  test("a service-api read that fails answers PLATFORM, without running anything", async () => {
    for (const failing of ["execution", "action", "link", "specifications"]) {
      const env = setup(undefined, { failing: [failing] });
      const ran = await env.execute("list-objects", {});
      expect([failing, ran.answer.code]).toEqual([failing, "PLATFORM"]);
      expect(env.calls).toEqual([]);
    }
  });

  test("an STS failure leaves no credential in the answer", async () => {
    const env = setup({ [ROLE_LINK_ID]: roleLink() }, { sts: async () => Promise.reject(Object.assign(new Error(`denied for ${SESSION.secretAccessKey}`), { name: "AccessDenied" })) });
    const ran = await env.execute("list-objects", {}, { linkId: ROLE_LINK_ID });
    expect(ran.answer.code).toBe("LINK_ROLE_DENIED");
    expect(JSON.stringify(ran)).not.toContain(SESSION.secretAccessKey);
  });
});

describe("what leaves the worker", () => {
  test("the log names ids, slugs and codes, never a parameter, the reply key or the answer; no credential anywhere", async () => {
    const env = setup(undefined, { allowWrites: true });
    const answers: string[] = [];
    for (const slug of READS) answers.push(JSON.stringify(await env.execute(slug, PARAMETERS[slug])));
    answers.push(JSON.stringify(await env.execute("list-objects", { prefix: "/bad" })));
    answers.push(JSON.stringify(await env.execute("list-objects", { prefix: "docs/" }, { notification: { parameters: { prefix: "other/" } } })));
    const log = env.logs.join("\n");
    expect(log).toContain("[s3-browser]");
    for (const word of ["docs/", "other/", "report", "a.txt", "new.txt", "link-bucket", "/bad", CLIENT.replyKey, "https://"]) expect(log).not.toContain(word);
    for (const text of [log, ...answers]) for (const value of [SECRET, KEY_ID, ...Object.values(SESSION)]) expect(text).not.toContain(value);
  });

  test("a durable delivery of an ephemeral action is left alone: it runs only through an execution", async () => {
    const env = setup();
    const { id } = env.startExecution("list-objects", { prefix: "docs/" });
    const outcome = await env.handler({ id, action: "service:action:create", specification: { id: SPEC_ID["list-objects"], slug: "list-objects" }, link: { id: "lnk-1" }, parameters: { prefix: "docs/", reply_key: CLIENT.replyKey } });
    expect(outcome).toMatchObject({ status: "ignored", code: "ACTION_IS_EPHEMERAL" });
    expect(env.updates).toEqual([]);
    expect(env.calls).toEqual([]);
  });
});

describe("the pieces", () => {
  test("the digest is service-api's, byte for byte (vectors from main-service-api src/lib/parametersDigest.js)", () => {
    expect(parametersDigest({ sql: "select 1 -- ñ", limit: 200, nested: { b: 1, a: [2, { d: 1, c: " " }] } })).toBe("bfc6b87eb1112fbf78549d2b0dc5cb018be589e7af6a7a90d3b2b17f97af8b32");
    expect(parametersDigest(undefined)).toBe("44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
    expect(parametersDigest(null)).toBe(parametersDigest({}));
    expect(parametersDigest({ prefix: "docs/" })).toBe("af01a8a47caac3fd5f01545d1de4ed3e041257192cf0c45d6f6bd86b77c6b8c4");
    // Key order does not matter, at any depth.
    expect(parametersDigest({ b: { y: 1, x: 2 }, a: 1 })).toBe(parametersDigest({ a: 1, b: { x: 2, y: 1 } }));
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

  test("which payloads are executions", () => {
    expect(isEphemeralPayload({ action: EXECUTE_ACTION })).toBe(true);
    for (const action of ["service:action:create", "service:action:update", undefined]) expect(isEphemeralPayload({ action, specification: { slug: "list-objects" } })).toBe(false);
    expect(BROWSER_ACTIONS.filter((slug) => !EPHEMERAL_ACTIONS.has(slug))).toEqual(["delete-object", "delete-folder"]);
  });
});
