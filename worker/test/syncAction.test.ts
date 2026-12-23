import { describe, expect, test } from "bun:test";
import { ANSWER_MARGIN_MS, EXECUTE_ACTION, EXECUTION_TIMEOUT_DEFAULT_MS, EXECUTION_TIMEOUT_MAX_MS, executionTimeoutOf, isSyncPayload, wireCode } from "../src/syncAction";
import { LINK_PERMISSION } from "../src/handler";
import { PlatformError } from "../src/platform";
import { BROWSER_ACTIONS, SYNC_ACTIONS } from "../src/protocol";
import { StoreError } from "../src/s3";
import { createReplyKey, openSealed } from "../src/seal";
import { APP_NRN, CLIENT, KEY_ID, ROLE_LINK_ID, SECRET, SESSION, SPEC_ID, type SetupOptions, baseLink, syncSpecifications, notificationOf, openAnswer, recordingStore, roleLink, setup } from "./support";

// The S3 browser's reads as sync link actions (syncAction.ts): service-api reserves the run with the
// execute call's input, a reply key, in the action's results and delivers its identifiers synchronously;
// the worker reads the `pending` action back, claims it, runs it, ends it with its status alone and
// answers on stdout, sealed to that key.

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

/** The PATCHes of one run, as the worker sent them. */
const CLAIM = { status: "in_progress" };
const failedWith = (code: string) => ({ status: "failed", results: { error: { code } } });
const reports = (env: ReturnType<typeof setup>) => env.updates.map((update) => update.report as unknown);

/** The worker with this repository's specifications: the four reads sync. */
const syncSetup = (links?: Parameters<typeof setup>[0], options: SetupOptions = {}) => setup(links, { specifications: syncSpecifications, ...options });

describe("an execution the worker runs", () => {
  test("each of the four reads answers its data alone, sealed to the execute call's reply key, and ends the action with its status alone", async () => {
    expect([...SYNC_ACTIONS].sort()).toEqual([...READS].sort());
    for (const slug of READS) {
      const env = syncSetup();
      const ran = await env.execute(slug, PARAMETERS[slug]);
      expect([slug, Object.keys(ran.answer)]).toEqual([slug, ["sealed"]]);
      expect(ran.opened?.ok).toBe(true);
      expect(env.calls.map((call) => call.op)).toEqual([OPERATION[slug]!]);
      expect(reports(env)).toEqual([CLAIM, { status: "success" }]);
      expect(env.actions.get(ran.id)).toMatchObject({ status: "success", parameters: PARAMETERS[slug]!, results: {} });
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

  test("a reply key among the action's parameters is refused: a sync read's parameters hold none", async () => {
    const env = syncSetup();
    const ran = await env.execute("list-objects", { prefix: "docs/", reply_key: OTHER.replyKey });
    expect(ran.answer.error?.code).toBe("BAD_REQUEST");
    expect(ran.error?.message).toContain("reply_key");
    expect(env.calls).toEqual([]);
  });

  test("the seal is bound to the action id: it does not open as another action's answer", async () => {
    const env = syncSetup();
    const ran = await env.execute("head-object", { key: "docs/a.txt" });
    expect(() => openSealed(ran.answer.sealed!, CLIENT.privateKey, "act-other")).toThrow();
  });
});

describe("refusals before the claim: no S3 call, no write, the action stays as it was", () => {
  const refused = async (env: ReturnType<typeof setup>, slug: string, options: Parameters<ReturnType<typeof setup>["execute"]>[2], parameters = PARAMETERS[slug]) => {
    const ran = await env.execute(slug, parameters, options);
    expect(ran.answer.error).toBeDefined();
    expect(env.calls).toEqual([]);
    expect(env.assumed).toEqual([]);
    expect(reports(env)).toEqual([]);
    return ran;
  };

  test("an action that is not pending: waiting for an approval, taken by another run, or ended", async () => {
    for (const status of ["in_progress", "pending_create", "success", "failed", "cancelled", undefined]) {
      const env = syncSetup();
      const ran = await refused(env, "list-objects", { action: { status } });
      expect([status, ran.answer]).toEqual([status, { error: { code: "ACTION_NOT_PENDING" } }]);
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

  test("a link that is not open, or names no specification", async () => {
    for (const link of [baseLink({ status: "deleting" }), baseLink({ specification_id: undefined })]) {
      const env = syncSetup({ "lnk-1": link });
      expect((await refused(env, "list-objects", {})).answer).toEqual({ error: { code: "LINK_NOT_READY" } });
    }
  });

  test("a link whose role or bucket is not ready, or a check that cannot be made: the details sealed, and the action runs once it is", async () => {
    const cases: Array<[string, Parameters<typeof baseLink>[0], SetupOptions?]> = [
      ["LINK_ROLE_MISSING", { attributes: { role_arn: undefined } }],
      ["LINK_ROLE_MISMATCH", { attributes: { role_arn: "arn:aws:iam::123456789012:role/other" } }],
      ["LINK_ROLE_NOT_CONFIGURED", {}, { linkRole: { accountId: "12" } }],
      ["LINK_NOT_READY", { service_id: undefined }],
      ["NO_BUCKET", { service_id: "svc-pending" }],
      ["NO_BUCKET_REGION", { service_id: "svc-regionless" }],
      ["PLATFORM", {}, { failing: ["service"] }],
      ["PERMISSION_CHECK_FAILED", {}, { grants: () => Promise.reject(new PlatformError("/authz answered HTTP 503")) }],
    ];
    for (const [code, link, options] of cases) {
      const links = { "lnk-1": baseLink(link) };
      const env = syncSetup(links, options);
      const { id, payload } = env.startExecution("list-objects", { prefix: "docs/" });
      const stored = structuredClone(env.actions.get(id)!);
      const answer = await env.sync(payload);
      expect([code, answer.error]).toEqual([code, { code }]);
      expect(openAnswer(id, answer).error?.code).toBe(code);
      expect([code, env.actions.get(id), reports(env), env.assumed, env.calls]).toEqual([code, stored, [], [], []]);
      if (options) continue;
      links["lnk-1"] = baseLink();
      expect([code, (await env.sync(payload)).error]).toEqual([code, undefined]);
    }
  });

  test("checks that outlast the wait for the answer: ACTION_EXPIRED, not claimed", async () => {
    for (const [timeout, annotations] of [[20_000, { timeout_ms: 20_000 }], [EXECUTION_TIMEOUT_DEFAULT_MS, {}]] as const) {
      for (const [ms, runs] of [[timeout - ANSWER_MARGIN_MS - 1, true], [timeout - ANSWER_MARGIN_MS, false]] as const) {
        let clock = Date.parse("2026-06-01T12:00:00.000Z");
        const env = syncSetup(undefined, {
          now: () => clock,
          specifications: () => syncSpecifications().map((specification) => ({ ...specification, annotations: { execution: "sync", persist_result: false, ...annotations } })),
          grants: () => {
            clock += ms;
            return true;
          },
        });
        const ran = await env.execute("list-objects", {});
        expect([ms, ran.answer.error, reports(env).length]).toEqual([ms, runs ? undefined : { code: "ACTION_EXPIRED" }, runs ? 2 : 0]);
      }
    }
  });

  test("no reply key an answer can be sealed to in the execution input: BAD_REQUEST, the code alone, before the link, authz or S3", async () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // The last character of 32 bytes in base64url carries 4 bits and two zero bits: the next character sets one of those.
    const nonCanonical = `${CLIENT.replyKey.slice(0, -1)}${alphabet[alphabet.indexOf(CLIENT.replyKey.at(-1)!) + 1]}`;
    const inputs: unknown[] = [undefined, null, CLIENT.replyKey, {}, ...["", "short", `${CLIENT.replyKey}=`, CLIENT.replyKey.replace(/.$/, "/"), 7, "A".repeat(43), nonCanonical].map((reply_key) => ({ reply_key }))];
    for (const execution_input of inputs) {
      const results = { execution_input, execution_expires_at: new Date(Date.now() + 20_000).toISOString() };
      // A key in the delivery does not stand in for the stored one.
      const env = syncSetup();
      const ran = await refused(env, "list-objects", { action: { results }, notification: { reply_key: CLIENT.replyKey } });
      expect([execution_input, ran.answer]).toEqual([execution_input, { error: { code: "BAD_REQUEST" } }]);
      expect([env.seen, env.asked, env.actions.get(ran.id)!.status]).toEqual([[`action ${ran.id}`], [], "pending"]);
    }
  });

  test("a delivery that is not of the action's reservation, or names none: ACTION_EXPIRED, the code alone", async () => {
    const input = { execution_input: { reply_key: CLIENT.replyKey } };
    const at = new Date(Date.now() + 20_000).toISOString();
    const cases: Array<[unknown, Record<string, unknown> | null]> = [
      [new Date(Date.now() - 1).toISOString(), { ...input, execution_expires_at: at }],
      [at.replace("Z", "+00:00"), { ...input, execution_expires_at: at }],
      [undefined, { ...input, execution_expires_at: at }],
      [undefined, input],
      ["", { ...input, execution_expires_at: "" }],
      [at, input],
      [at, {}],
      [at, null],
    ];
    for (const [execution_expires_at, results] of cases) {
      const env = syncSetup();
      const ran = await refused(env, "list-objects", { action: { results }, notification: { execution_expires_at } });
      expect([execution_expires_at, results, ran.answer]).toEqual([execution_expires_at, results, { error: { code: "ACTION_EXPIRED" } }]);
      expect([env.seen, env.actions.get(ran.id)!.status]).toEqual([[`action ${ran.id}`], "pending"]);
    }
  });

  test("an old delivery that arrives during a second execute never claims, and the second one succeeds, whichever comes first", async () => {
    for (const oldFirst of [true, false]) {
      let clock = Date.now();
      const env = syncSetup(undefined, { now: () => clock });
      const old = env.startExecution("list-objects", { prefix: "docs/" });
      clock += 21_000;
      const second = env.startExecution("list-objects", { prefix: "docs/" }, { action: { id: old.id }, keyPair: OTHER });
      // Both in this worker at once: neither keeps the other out.
      const answers = await Promise.all((oldFirst ? [old, second] : [second, old]).map(({ payload }) => env.sync(payload)));
      const [late, current] = oldFirst ? answers : [answers[1], answers[0]];
      expect([oldFirst, late]).toEqual([oldFirst, { error: { code: "ACTION_EXPIRED" } }]);
      expect(openAnswer(old.id, current!, OTHER.privateKey).data).toMatchObject({ prefix: "docs/" });
      expect([env.calls.length, reports(env), env.actions.get(old.id)!.status]).toEqual([1, [CLAIM, { status: "success" }], "success"]);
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

  test("a delivery that comes after the action ended is refused", async () => {
    const env = syncSetup();
    const { id, payload } = env.startExecution("list-objects", {});
    expect((await env.sync(payload)).error).toBeUndefined();
    expect(env.actions.get(id)!.status).toBe("success");
    expect(await env.sync(payload)).toEqual({ error: { code: "ACTION_NOT_PENDING" } });
    expect(env.calls).toHaveLength(1);
    expect(reports(env)).toEqual([CLAIM, { status: "success" }]);
  });

  test("a service-api read that fails answers PLATFORM, the code alone", async () => {
    for (const failing of ["action", "link", "specifications"]) {
      expect([failing, (await refused(syncSetup(undefined, { failing: [failing] }), "list-objects", {})).answer]).toEqual([failing, { error: { code: "PLATFORM" } }]);
    }
  });
});

describe("the claim", () => {
  test("claimed after every check and before STS and S3; closed before the answer", async () => {
    const order: string[] = [];
    const { store } = recordingStore();
    const list = store.list;
    store.list = (...args) => (order.push("run"), list(...args));
    const env = syncSetup(undefined, {
      store,
      grants: () => (order.push("authz"), true),
      sts: async () => (order.push("sts"), SESSION),
      platform: (fake) => ({
        getService: (id) => (order.push("service"), fake.getService(id)),
        claimSyncAction: (...args) => (order.push("claim"), fake.claimSyncAction(...args)),
        updateLinkAction: async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          await fake.updateLinkAction(...args);
          order.push("close");
        },
      }),
    });
    const { payload } = env.startExecution("list-objects", {});
    const answer = await env.sync(payload).then((value) => (order.push("answer"), value));
    expect(answer.error).toBeUndefined();
    expect(order).toEqual(["authz", "service", "claim", "sts", "run", "close", "answer"]);
  });

  test("refused with a 409 (another run has it, or the reservation expired): nothing runs, the code alone", async () => {
    const results = { execution_input: { reply_key: CLIENT.replyKey }, execution_expires_at: new Date(Date.now() - 1).toISOString() };
    const late = syncSetup();
    const ran = await late.execute("list-objects", { prefix: "docs/" }, { action: { results } });
    expect(ran.answer).toEqual({ error: { code: "CLAIM_LOST" } });
    expect([late.assumed, late.calls, reports(late), late.actions.get(ran.id)!.status]).toEqual([[], [], [], "pending"]);
    // Taken between this run's read and its claim: the run that has it is left alone.
    const env = syncSetup(undefined, { grants: () => (env.actions.set("act-taken", { ...env.actions.get("act-taken")!, status: "in_progress" }), true) });
    expect((await env.execute("list-objects", {}, { action: { id: "act-taken" } })).answer).toEqual({ error: { code: "CLAIM_LOST" } });
    expect([env.calls, reports(env), env.actions.get("act-taken")!.status]).toEqual([[], [], "in_progress"]);
  });

  test("refused in any other way (a 4xx) runs nothing either, and is not tried again", async () => {
    let claims = 0;
    for (const [error, code] of [[new PlatformError("PATCH answered HTTP 400", 400), "PLATFORM"], [new PlatformError("not allowed", 403, "FORBIDDEN"), "FORBIDDEN"]] as const) {
      const env = syncSetup(undefined, { platform: () => ({ claimSyncAction: async () => (claims++, Promise.reject(error)) }) });
      const ran = await env.execute("list-objects", {});
      expect(ran.answer).toEqual({ error: { code } });
      expect([env.assumed, env.calls, reports(env), env.seen.filter((entry) => entry === `action ${ran.id}`).length]).toEqual([[], [], [], 1]);
    }
    expect(claims).toBe(2);
  });

  test("the parameters and the reply key are the ones the claim answers, never the ones read before it or delivered", async () => {
    // Another execute of the same action replaced the reservation between the read and the claim.
    const env = syncSetup(undefined, {
      platform: (fake) => ({ claimSyncAction: async (...args) => ({ ...(await fake.claimSyncAction(...args)), parameters: { key: "docs/claimed.txt" }, results: { execution_input: { reply_key: OTHER.replyKey } } }) }),
    });
    const { id, payload } = env.startExecution("head-object", { key: "docs/read.txt" });
    const answer = await env.sync({ ...payload, parameters: { key: "docs/delivered.txt" } });
    expect(openAnswer(id, answer, OTHER.privateKey).data).toMatchObject({ key: "docs/claimed.txt" });
    expect(env.calls.map((call) => call.arg)).toEqual(["docs/claimed.txt"]);
  });
});

describe("a claim without a clear answer", () => {
  const never = () => new Promise<never>(() => {});
  const UNCLEAR: Array<[string, () => Promise<never>]> = [
    ["a 5xx", () => Promise.reject(new PlatformError("PATCH answered HTTP 502"))],
    ["a cut connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["no answer at all", never],
  ];

  test("stored: found in_progress with the delivery's reservation, it runs once with what that row holds", async () => {
    for (const [name, answer] of UNCLEAR) {
      let claims = 0;
      const env = syncSetup(undefined, {
        callTimeoutMs: 20,
        platform: (fake) => ({
          claimSyncAction: async (...args) => {
            claims++;
            const claimed = await fake.claimSyncAction(...args);
            env.actions.set(claimed.id, { ...claimed, parameters: { key: "docs/claimed.txt" } });
            return answer();
          },
        }),
      });
      const ran = await env.execute("head-object", { key: "docs/read.txt" });
      expect([name, ran.data?.key, claims]).toEqual([name, "docs/claimed.txt", 1]);
      expect([env.calls.length, reports(env), env.actions.get(ran.id)!.status]).toEqual([1, [CLAIM, { status: "success" }], "success"]);
    }
  });

  test("not stored: found pending with the same reservation, it is claimed again", async () => {
    for (const [name, answer] of UNCLEAR) {
      let claims = 0;
      const env = syncSetup(undefined, { callTimeoutMs: 20, platform: (fake) => ({ claimSyncAction: (...args) => (++claims <= 2 ? answer() : fake.claimSyncAction(...args)) }) });
      const ran = await env.execute("list-objects", {});
      expect([name, ran.answer.error, claims, env.calls.length]).toEqual([name, undefined, 3, 1]);
      expect(reports(env)).toEqual([CLAIM, { status: "success" }]);
    }
  });

  test("stored only after the read: the second claim's 409 is this run's own claim", async () => {
    let claims = 0;
    const env = syncSetup(undefined, {
      callTimeoutMs: 20,
      platform: (fake) => ({
        claimSyncAction: async (...args) => {
          if (++claims === 1) return never();
          // The first claim lands now, right before this one.
          await fake.claimSyncAction(...args);
          return fake.claimSyncAction(...args);
        },
      }),
    });
    const ran = await env.execute("list-objects", {});
    expect([ran.answer.error, claims, env.calls.length, reports(env)]).toEqual([undefined, 2, 1, [CLAIM, { status: "success" }]]);
  });

  test("the action is another run's, ended, or expired: CLAIM_LOST, nothing runs", async () => {
    const other = { execution_input: { reply_key: OTHER.replyKey }, execution_expires_at: "2026-01-01T00:00:00.000Z" };
    for (const found of [{ status: "in_progress", results: other }, { status: "pending", results: other }, { status: "pending", results: {} }, { status: "success", results: {} }, { status: "cancelled" }]) {
      let claims = 0;
      const env = syncSetup(undefined, {
        platform: () => ({
          claimSyncAction: async (_linkId, actionId) => {
            claims++;
            env.actions.set(actionId, { ...env.actions.get(actionId)!, ...found });
            throw new TypeError("fetch failed");
          },
        }),
      });
      const ran = await env.execute("list-objects", {});
      expect([found, ran.answer, claims]).toEqual([found, { error: { code: "CLAIM_LOST" } }, 1]);
      expect([env.assumed, env.calls, reports(env)]).toEqual([[], [], []]);
    }
    // Still pending with its reservation, which service-api says is over.
    let claims = 0;
    const env = syncSetup(undefined, { platform: () => ({ claimSyncAction: () => Promise.reject(++claims === 1 ? new TypeError("fetch failed") : new PlatformError("PATCH answered HTTP 409", 409)) }) });
    expect([(await env.execute("list-objects", {})).answer, claims, env.calls]).toEqual([{ error: { code: "CLAIM_LOST" } }, 2, []]);
  });

  /** The worker with a claim that is stored and unanswered, and reads of the action after it that fail until `up` ms went by. */
  const unread = (up: number, error: Error = new PlatformError("GET answered HTTP 503")) => {
    let claimedAt = Number.NaN;
    const env = syncSetup(undefined, {
      platform: (fake) => ({
        claimSyncAction: async (...args) => {
          await fake.claimSyncAction(...args);
          claimedAt = env.clock();
          throw new TypeError("fetch failed");
        },
        getLinkAction: async (...args) => {
          if (env.clock() < claimedAt + up) throw error;
          return fake.getLinkAction(...args);
        },
      }),
    });
    return env;
  };

  test("the read that fails is tried again in the time left", async () => {
    const env = unread(3_000);
    const ran = await env.execute("list-objects", {});
    expect([ran.answer.error, env.calls.length, reports(env)]).toEqual([undefined, 1, [CLAIM, { status: "success" }]]);
  });

  test("the action cannot be read: nothing runs, the read's code alone, in time", async () => {
    const down = unread(Infinity);
    const started = down.clock();
    expect((await down.execute("list-objects", {})).answer).toEqual({ error: { code: "PLATFORM" } });
    expect([down.calls, down.assumed, down.slept.length > 10, down.clock() - started <= 20_000 - ANSWER_MARGIN_MS]).toEqual([[], [], true, true]);
    // A 4xx is not tried again.
    const refused = unread(Infinity, new PlatformError("not visible", 403, "FORBIDDEN"));
    expect([(await refused.execute("list-objects", {})).answer, refused.calls, refused.slept]).toEqual([{ error: { code: "FORBIDDEN" } }, [], []]);
  });
});

describe("refusals that no retry changes: claimed, and closed failed with the code alone; no STS or S3 call", () => {
  const closed = async (env: ReturnType<typeof setup>, code: string, slug: string, parameters = PARAMETERS[slug], options: Parameters<ReturnType<typeof setup>["execute"]>[2] = {}) => {
    const ran = await env.execute(slug, parameters, options);
    expect(ran.answer.error).toEqual({ code });
    expect([env.assumed, env.calls, reports(env)]).toEqual([[], [], [CLAIM, failedWith(code)]]);
    expect(env.actions.get(ran.id)).toMatchObject({ status: "failed", results: { error: { code } } });
    return ran;
  };

  test("the user who created the action does not hold the link permission the read needs", async () => {
    for (const slug of READS) {
      const ran = await closed(syncSetup(undefined, { grants: () => false }), "LINK_ACCESS_DENIED", slug);
      expect(ran.error?.message).toContain(LINK_PERMISSION[slug]);
    }
  });

  test("invalid parameters, or a key outside the link's path prefix: the details sealed", async () => {
    expect((await closed(syncSetup(), "BAD_REQUEST", "list-objects", { prefix: "/bad" })).error?.message).toContain("prefix");
    const env = syncSetup({ "lnk-1": baseLink({ attributes: { path_prefix: "team/" } }) });
    expect((await closed(env, "OUTSIDE_PREFIX", "head-object")).error?.message).toContain("team/");
  });

  test("a link of a service that is not an S3 bucket", async () => {
    await closed(syncSetup({ "lnk-1": baseLink({ service_id: "svc-db" }) }), "NOT_A_BUCKET", "list-objects");
  });

  test("a claim that answers no usable reply key: BAD_REQUEST, the code alone", async () => {
    const env = syncSetup(undefined, { platform: (fake) => ({ claimSyncAction: async (...args) => ({ id: (await fake.claimSyncAction(...args)).id }) }) });
    expect((await closed(env, "BAD_REQUEST", "list-objects")).answer.sealed).toBeUndefined();
  });
});

describe("the close", () => {
  /** The worker with a close that fails as `outcomes` says, one per try; it works after them. */
  const closing = (outcomes: Array<Error | "hang">, options: SetupOptions = {}) => {
    const tries: unknown[] = [];
    const env = syncSetup(undefined, {
      ...options,
      platform: (fake) => ({
        updateLinkAction: async (linkId, actionId, report) => {
          tries.push(report);
          const outcome = outcomes[tries.length - 1];
          if (outcome === "hang") return new Promise<void>(() => {});
          if (outcome) throw outcome;
          return fake.updateLinkAction(linkId, actionId, report);
        },
      }),
    });
    return { env, tries };
  };

  test("that fails in transport, or does not answer, is tried again; the read runs once", async () => {
    for (const outcome of [new TypeError("fetch failed"), new PlatformError("PATCH answered HTTP 503"), "hang"] as const) {
      const { env, tries } = closing([outcome], { callTimeoutMs: 20 });
      const ran = await env.execute("list-objects", { prefix: "docs/" });
      expect(ran.opened).toMatchObject({ ok: true, data: { prefix: "docs/" } });
      expect(tries).toEqual([{ status: "success" }, { status: "success" }]);
      expect([env.calls.length, env.actions.get(ran.id)!.status]).toEqual([1, "success"]);
      expect(env.logs.join("\n")).not.toContain("could not be closed");
    }
  });

  test("with service-api down for 3 s, the action ends once it is back; the read runs once", async () => {
    let upAt = Infinity;
    const env = syncSetup(undefined, {
      platform: (fake) => ({
        updateLinkAction: async (...args) => {
          if (upAt === Infinity) upAt = env.clock() + 3_000;
          if (env.clock() < upAt) throw new TypeError("fetch failed");
          return fake.updateLinkAction(...args);
        },
      }),
    });
    const ran = await env.execute("list-objects", {});
    expect(ran.opened?.ok).toBe(true);
    expect([env.calls.length, env.actions.get(ran.id)!.status]).toEqual([1, "success"]);
    expect(env.slept).toEqual([250, 500, 1000, 1000, 1000]);
  });

  test("with service-api down past the whole budget, the answer still goes out in time, and it is logged", async () => {
    // Failing at once, or never answering: each of those tries takes 5 s of the clock.
    for (const hangs of [false, true]) {
      let clock = Date.now();
      const started = clock;
      const env = syncSetup(undefined, { now: () => clock, callTimeoutMs: 5, platform: () => ({ updateLinkAction: () => (hangs ? ((clock += 5_000), new Promise<never>(() => {})) : Promise.reject(new PlatformError("PATCH answered HTTP 503"))) }) });
      const ran = await env.execute("list-objects", { prefix: "docs/" });
      expect(ran.opened?.ok).toBe(true);
      expect([env.calls.length, env.actions.get(ran.id)!.status]).toEqual([1, "in_progress"]);
      expect(env.logs.at(-1)).toContain(`${ran.id} could not be closed: PLATFORM (${hangs ? 504 : 502})`);
      expect(env.slept.length).toBeGreaterThan(hangs ? 1 : 10);
      if (!hangs) expect(env.clock() - started).toBeLessThanOrEqual(20_000 - ANSWER_MARGIN_MS);
    }
  });

  test("one try takes only the time left to answer", async () => {
    let clock = Date.now();
    const { store } = recordingStore();
    const list = store.list;
    store.list = (...args) => ((clock += 20_000 - ANSWER_MARGIN_MS - 30), list(...args));
    const env = syncSetup(undefined, { store, now: () => clock, platform: () => ({ updateLinkAction: () => new Promise<never>(() => {}) }) });
    const started = performance.now();
    expect((await env.execute("list-objects", {})).opened?.ok).toBe(true);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("refused with a 4xx is not tried again, and the answer still goes out", async () => {
    for (const status of [400, 409]) {
      const { env, tries } = closing([new PlatformError(`PATCH answered HTTP ${status}`, status)]);
      const ran = await env.execute("list-objects", { prefix: "docs/" });
      expect(ran.opened?.ok).toBe(true);
      expect([tries.length, env.calls.length]).toEqual([1, 1]);
      expect(env.logs.at(-1)).toContain(`could not be closed: PLATFORM (${status})`);
    }
  });

  test("of a run that outlasted the wait is still sent, once", async () => {
    for (const outcomes of [[], [new TypeError("fetch failed")]]) {
      let clock = Date.now();
      const { store } = recordingStore();
      const list = store.list;
      store.list = (...args) => ((clock += 60_000), list(...args));
      const { env, tries } = closing(outcomes, { store, now: () => clock });
      const ran = await env.execute("list-objects", {});
      expect(ran.opened?.ok).toBe(true);
      expect([tries.length, env.actions.get(ran.id)!.status]).toEqual([1, outcomes.length ? "in_progress" : "success"]);
    }
  });
});

describe("failures of the run: closed failed with the code alone, the details sealed in the answer", () => {
  test("an S3 error: its name, in upper snake case, in clear; the details sealed", async () => {
    const { store } = recordingStore();
    store.head = async () => {
      throw new StoreError("NoSuchKey: The specified key does not exist.", 404, "NoSuchKey");
    };
    const env = syncSetup(undefined, { store });
    const ran = await env.execute("head-object", { key: "docs/a.txt" });
    expect(ran.answer.error?.code).toBe("NO_SUCH_KEY");
    expect(ran.error).toEqual({ status: 404, code: "NoSuchKey", message: "NoSuchKey: The specified key does not exist." });
    expect(reports(env)).toEqual([CLAIM, failedWith("NO_SUCH_KEY")]);
  });

  test("a result too large to seal answers RESULT_TOO_LARGE", async () => {
    const env = syncSetup(undefined, { sealMaxBytes: 64 });
    const ran = await env.execute("list-objects", { prefix: "docs/" });
    expect(ran.answer).toMatchObject({ error: { code: "RESULT_TOO_LARGE" } });
    expect(reports(env)).toEqual([CLAIM, failedWith("RESULT_TOO_LARGE")]);
  });

  test("an STS failure leaves no credential in the answer", async () => {
    const env = syncSetup({ [ROLE_LINK_ID]: roleLink() }, { sts: async () => Promise.reject(Object.assign(new Error(`denied for ${SESSION.secretAccessKey}`), { name: "AccessDenied" })) });
    const ran = await env.execute("list-objects", {}, { linkId: ROLE_LINK_ID });
    expect(ran.answer.error?.code).toBe("LINK_ROLE_DENIED");
    expect(JSON.stringify(ran)).not.toContain(SESSION.secretAccessKey);
    expect(reports(env)).toEqual([CLAIM, failedWith("LINK_ROLE_DENIED")]);
  });
});

describe("what leaves the worker", () => {
  test("the log names ids, slugs and codes, and the PATCHes statuses and codes: never a parameter, the reply key or the answer; no credential anywhere", async () => {
    const env = syncSetup();
    const answers: string[] = [];
    for (const slug of READS) answers.push(JSON.stringify(await env.execute(slug, PARAMETERS[slug])));
    answers.push(JSON.stringify(await env.execute("list-objects", { prefix: "/bad" })));
    answers.push(JSON.stringify(await env.execute("list-objects", { prefix: "docs/" }, { action: { status: "success" } })));
    answers.push(JSON.stringify(await env.execute("list-objects", { prefix: "docs/" }, { notification: { reply_key: OTHER.replyKey } })));
    const log = env.logs.join("\n");
    const patched = JSON.stringify(reports(env));
    expect(patched).not.toContain("sealed");
    expect(log).toContain("[s3-browser]");
    for (const word of ["docs/", "report", "a.txt", "link-bucket", "/bad", CLIENT.replyKey, OTHER.replyKey, "https://"]) expect(log + patched).not.toContain(word);
    for (const text of [log, patched, ...answers]) for (const value of [SECRET, KEY_ID, ...Object.values(SESSION)]) expect(text).not.toContain(value);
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
