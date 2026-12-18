import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { type Logger, handle, noopTracing, recordingPlatform } from "@nullplatform/plugin";
import { type EntrypointRun, bridgeConfigOf } from "../src/bridge";
import { isBrowserActionPayload } from "../src/browserAction";
import { BROWSER_ACTIONS, EPHEMERAL_ACTIONS } from "../src/protocol";
import { createWorker } from "../src/plugin";
import { createS3, type ObjectStore, type Target } from "../src/s3";
import { createReplyKey } from "../src/seal";
import { browserSettingsOf } from "../src/settings";
import { APP_NRN, CLIENT, KEY_ID, ROLE_LINK_ID, SECRET, SESSION, SPEC_ID, baseLink, ephemeralSpecifications, notificationOf, recordingStore, roleLink, setup } from "./support";

// The link-action lifecycle of the S3 browser (browserAction.ts): which deliveries it leaves alone,
// how it claims, what it reports and what stays in clear on the action.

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

describe("which deliveries the worker runs", () => {
  test("without a link role account the worker leaves every one of the seven alone, and makes no call at all", async () => {
    for (const linkRole of [{}, { accountId: "" }, { accountId: "   " }, { partition: "aws" }]) {
      const env = setup(undefined, { allowWrites: true, linkRole });
      for (const slug of BROWSER_ACTIONS) {
        const ran = await env.run(slug, PARAMETERS[slug]);
        expect(ran.outcome).toMatchObject({ action_id: ran.id, status: "ignored", code: "LINK_ROLE_NOT_CONFIGURED" });
        expect(ran.action.status).toBe("pending");
      }
      expect(env.seen).toEqual([]);
      expect(env.asked).toEqual([]);
      expect(env.calls).toEqual([]);
    }
  });

  test("only a pending action runs: an approval still holding it, another run's, or an ended one is left alone", async () => {
    for (const status of ["pending_create", "in_progress", "success", "failed", "cancelled", "deleted", undefined]) {
      const env = setup();
      const ran = await env.run("list-objects", {}, { action: { status } });
      expect(ran.outcome).toMatchObject({ status: "ignored", code: "ACTION_NOT_PENDING" });
      expect(env.updates).toEqual([]);
      expect(env.seen).toEqual([`action ${ran.id}`]);
      expect(env.calls).toEqual([]);
    }
  });

  test("the action must be the link's, and of one of the link specification's seven S3 browser actions", async () => {
    const cases: Array<[string, Parameters<ReturnType<typeof setup>["run"]>[2]]> = [
      ["an action of another link (service-api reads an action by its id alone)", { action: { link_id: "lnk-2" } }],
      ["an action with no link", { action: { link_id: undefined } }],
      ["another custom action of the link", { action: { specification_id: SPEC_ID["rotate-key"] } }],
      ["an action specification the link's specification does not have", { action: { specification_id: "as-elsewhere" } }],
      // The notification's slug routes; the slug that counts is the stored specification's.
      ["a delete-object action notified as a read", { action: { specification_id: SPEC_ID["delete-object"] } }],
    ];
    for (const [name, options] of cases) {
      const env = setup({ "lnk-1": baseLink(), "lnk-2": baseLink({ id: "lnk-2" }) });
      const ran = await env.run("list-objects", {}, options);
      expect([name, ran.outcome.status]).toEqual([name, name.startsWith("a delete-object") ? "failed" : "ignored"]);
      expect(env.calls).toEqual([]);
    }
    // A link whose specification has none of them (or names none).
    for (const link of [baseLink({ specification_id: "ls-other" }), baseLink({ specification_id: undefined })]) {
      const env = setup({ "lnk-1": link });
      const ran = await env.run("list-objects");
      expect(ran.outcome.status).toBe("ignored");
      expect(env.updates).toEqual([]);
    }
  });

  test("a specification created since the cache was filled is found by a fresh read", async () => {
    const env = setup(undefined, { specifications: (fresh) => (fresh ? [{ id: SPEC_ID["list-objects"]!, slug: "list-objects" }] : []) });
    const ran = await env.run("list-objects");
    expect(ran.outcome.status).toBe("success");
    expect(env.seen.filter((entry) => entry.startsWith("specifications"))).toEqual(["specifications ls-connect", "specifications ls-connect fresh"]);
  });

  test("a notification with no valid action or link id is left alone without a call", async () => {
    const env = setup();
    for (const notification of [{ specification: { slug: "list-objects" } }, { id: "../x", specification: { slug: "list-objects" }, link: { id: "lnk-1" } }, { id: "act-1", specification: { slug: "list-objects" }, link: {} }, { id: "act-1", specification: { slug: "list-objects" }, link: { id: 7 } }]) {
      expect(await env.handler(notification)).toMatchObject({ status: "ignored", code: "BAD_REQUEST" });
    }
    expect(env.seen).toEqual([]);
  });

  test("a second delivery while the first runs is left alone without a call; a later one finds the action ended", async () => {
    const env = setup();
    const id = env.create("list-objects");
    const notification = notificationOf(id, "list-objects", "lnk-1", env.actions.get(id)!.parameters!);
    const [first, second] = await Promise.all([env.handler(notification), env.handler(notification)]);
    expect([first.status, second.status]).toEqual(["success", "ignored"]);
    expect(second.code).toBe("ALREADY_TAKEN");
    expect(await env.handler(notification)).toMatchObject({ status: "ignored", code: "ACTION_NOT_PENDING" });
    expect(env.calls).toHaveLength(1);
    // The notification service-api sends for the worker's own PATCH is one of those later ones.
    expect(env.updates.map((update) => update.report.status)).toEqual(["in_progress", "success"]);
  });

  test("a link that is not active is left alone", async () => {
    const env = setup({ "lnk-1": baseLink({ status: "deleting" }) });
    expect((await env.run("head-object", { key: "a.txt" })).outcome).toMatchObject({ status: "ignored", code: "LINK_NOT_READY" });
    expect(env.updates).toEqual([]);
  });

  test("a service-api read that fails leaves the action alone (a later notification can still run it)", async () => {
    for (const failing of ["action", "link", "specifications"]) {
      const env = setup(undefined, { failing: [failing] });
      const ran = await env.run("list-objects");
      expect(ran.outcome).toMatchObject({ status: "ignored", code: "PLATFORM" });
      expect(env.updates).toEqual([]);
      expect(env.calls).toEqual([]);
    }
  });
});

describe("refusals any run would make: failed at once, the code only", () => {
  test("invalid parameters, or a reply key no result can be sealed to: BAD_REQUEST, no claim, nothing else asked", async () => {
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      ["list-objects", { prefix: "/abs" }, true],
      ["list-objects", { bucket: "other" }, true],
      ["head-object", {}, true],
      ["presign-download", { key: "a.txt", disposition: "download" }, true],
      ["list-objects", {}, false],
      ["list-objects", { reply_key: "too-short" }, false],
      // A low-order point: no result could be sealed to it.
      ["list-objects", { reply_key: Buffer.alloc(32, 0).toString("base64url") }, false],
      ["delete-object", { key: "a/" }, false],
    ];
    for (const [slug, parameters, replyKey] of cases) {
      const env = setup(undefined, { allowWrites: true });
      const ran = await env.run(slug, parameters, { replyKey });
      expect(ran.outcome).toMatchObject({ status: "failed", code: "BAD_REQUEST" });
      expect(ran.action).toMatchObject({ status: "failed", results: { error: { code: "BAD_REQUEST" } } });
      expect(Object.keys(ran.action.results!)).toEqual(["error"]);
      expect(env.updates).toHaveLength(1);
      expect(env.asked).toEqual([]);
      expect(env.assumed).toEqual([]);
      expect(env.calls).toEqual([]);
    }
  });

  test("an action that names no user who created it: LINK_ACCESS_DENIED, nothing asked", async () => {
    for (const created_by of [undefined, null, ""]) {
      const env = setup();
      const ran = await env.run("list-objects", {}, { action: { created_by } });
      expect(ran.outcome).toMatchObject({ status: "failed", code: "LINK_ACCESS_DENIED" });
      expect(ran.action.results).toEqual({ error: { code: "LINK_ACCESS_DENIED" } });
      expect(env.asked).toEqual([]);
    }
  });
});

describe("the claim, the run and the report", () => {
  test("a read: claimed in_progress with a token, then success with only the sealed result; the requester opens it", async () => {
    for (const slug of READS) {
      const env = setup(undefined, { allowWrites: true });
      const ran = await env.run(slug, PARAMETERS[slug]);
      expect(ran.outcome).toEqual({ action_id: ran.id, status: "success", message: expect.stringContaining("sealed to the requester") });
      const [claim, done] = env.updates.map((update) => update.report);
      expect(claim).toMatchObject({ status: "in_progress", results: { claim: expect.any(String) }, messages: [{ level: "info", message: `${slug} started` }] });
      expect(Object.keys(done!.results!)).toEqual(["sealed"]);
      expect(ran.action.results).toEqual({ claim: claim!.results!.claim, sealed: expect.objectContaining({ v: 1 }) });
      expect(ran.opened!.ok).toBe(true);
      // Nothing of the answer is readable on the action without the explorer's key (the parameters are, by design).
      const stored = JSON.stringify({ results: ran.action.results, messages: env.updates.map((update) => update.report.messages) });
      for (const answer of ["link-bucket", "a.txt", "match.txt", "example.invalid", "signed-policy"]) expect(stored).not.toContain(answer);
    }
  });

  test("a failure after the claim: the code in clear, the details sealed", async () => {
    const env = setup(undefined, { grants: () => false });
    const ran = await env.run("head-object", { key: "docs/a.txt" });
    expect(ran.outcome).toMatchObject({ status: "failed", code: "LINK_ACCESS_DENIED" });
    expect(ran.action).toMatchObject({ status: "failed", results: { error: { code: "LINK_ACCESS_DENIED" }, sealed: { v: 1 } } });
    expect(JSON.stringify(ran.action)).not.toContain("service:link:read");
    expect(ran.opened).toEqual({ ok: false, error: { status: 403, code: "LINK_ACCESS_DENIED", message: `user u-1 may not head-object on link lnk-1: it needs service:link:read on the link` } });
    expect(env.asked).toEqual([`u-1 service:link:read ${APP_NRN}`]);
    expect(env.calls).toEqual([]);
  });

  test("an upload on a read-only link is refused after the claim (WRITE_NOT_ALLOWED), before any role or S3 call", async () => {
    const env = setup({ "lnk-1": baseLink({ attributes: { access_level: "read" } }) }, { allowWrites: true });
    const ran = await env.run("presign-upload", { key: "a.txt", size: 1 });
    expect(ran.outcome).toMatchObject({ status: "failed", code: "WRITE_NOT_ALLOWED" });
    expect(ran.error).toMatchObject({ status: 403, code: "WRITE_NOT_ALLOWED" });
    expect(env.assumed).toEqual([]);
    expect(env.calls).toEqual([]);
  });

  test("the link's role is assumed for the action: session name s3-browser-<action id>, 900 s", async () => {
    const env = setup({ [ROLE_LINK_ID]: roleLink() });
    const id = "0b661fa7-b995-4010-9a60-5861ac957ba4";
    await env.run("list-objects", {}, { linkId: ROLE_LINK_ID, action: { id } });
    expect(env.assumed).toEqual([{ roleArn: expect.stringContaining(":role/np-s3-0a1b2c3d4e5f6789"), sessionName: `s3-browser-${id}`, durationSeconds: 900, region: "sa-east-1" }]);
  });

  test("presigned links and forms expire by the role session's end; downloads five minutes, views one", async () => {
    const asked: number[] = [];
    const presign = (async (_client: unknown, _command: unknown, options?: { expiresIn?: number }) => (asked.push(options?.expiresIn ?? 0), "https://example.invalid/signed")) as never;
    const presignPost = (async (_client: unknown, options: { Expires?: number }) => (asked.push(options.Expires ?? 0), { url: "https://b.s3.example.invalid/", fields: {} })) as never;
    const clientFactory = (() => ({ send: async () => ({}) })) as never;
    const store = createS3({ clientFactory, presign, presignPost });
    const ends = Date.now() + 900_000;
    const env = setup(undefined, { allowWrites: true, store, sts: async () => ({ ...SESSION, expiration: new Date(ends) }) });
    const download = await env.run("presign-download", { key: "a.txt" });
    const view = await env.run("presign-download", { key: "a.txt", disposition: "inline" });
    const upload = await env.run("presign-upload", { key: "new.txt", size: 1 });
    expect(asked).toEqual([300, 60, 300]);
    for (const ran of [download, view, upload]) expect(new Date(String(ran.data!.expires_at)).getTime()).toBeLessThanOrEqual(ends);

    const short = Date.now() + 30_000;
    const shortEnv = setup(undefined, { store: createS3({ clientFactory, presign, downloadTtlSeconds: 3600 }), sts: async () => ({ ...SESSION, expiration: new Date(short) }) });
    const capped = await shortEnv.run("presign-download", { key: "a.txt" });
    expect(asked.at(-1)).toBeLessThanOrEqual(30);
    expect(new Date(String(capped.data!.expires_at)).getTime()).toBeLessThanOrEqual(short + 1000);
  });

  test("when another run took the action meanwhile (its claim, or a cancel), this run's result is dropped: no final PATCH", async () => {
    for (const meanwhile of [{ claim: "another-run" }, { status: "cancelled" }]) {
      const env = setup(undefined, {
        onUpdate: (action, report) => {
          if (report.status !== "in_progress") return;
          if (meanwhile.claim) action.results = { ...action.results, claim: meanwhile.claim };
          if (meanwhile.status) action.status = meanwhile.status;
        },
      });
      const ran = await env.run("list-objects");
      expect(ran.outcome).toMatchObject({ status: "ignored", code: "CLAIM_LOST" });
      expect(env.updates.map((update) => update.report.status)).toEqual(["in_progress"]);
      expect(ran.action.results!.sealed).toBeUndefined();
    }
  });

  test("a claim that cannot be written leaves the action alone, before any check or S3 call", async () => {
    const env = setup(undefined, { rejectUpdate: (report) => report.status === "in_progress" });
    const ran = await env.run("list-objects");
    expect(ran.outcome).toMatchObject({ status: "ignored", code: "PLATFORM" });
    expect(env.asked).toEqual([]);
    expect(env.calls).toEqual([]);
  });

  test("RESULT_TOO_LARGE: an answer over the sealed cap fails with its code; the requester is not left polling", async () => {
    const env = setup(undefined, { sealMaxBytes: 160 });
    const ran = await env.run("list-objects");
    expect(ran.outcome).toMatchObject({ status: "failed", code: "RESULT_TOO_LARGE" });
    expect(ran.action.results!.error).toEqual({ code: "RESULT_TOO_LARGE" });
    expect(ran.error).toMatchObject({ code: "RESULT_TOO_LARGE" });
  });

  test("a result service-api refuses to store fails the action with REPORT_FAILED", async () => {
    const env = setup(undefined, { rejectUpdate: (report) => report.status === "success" });
    const ran = await env.run("list-objects");
    expect(ran.outcome).toMatchObject({ status: "failed", code: "REPORT_FAILED" });
    expect(ran.action).toMatchObject({ status: "failed", results: { error: { code: "REPORT_FAILED" } } });
  });

  test("messages are generic: no key, prefix, query, bucket, URL or user", async () => {
    const env = setup(undefined, { allowWrites: true });
    const texts: string[] = [];
    for (const slug of BROWSER_ACTIONS) {
      await env.run(slug, PARAMETERS[slug]);
    }
    for (const update of env.updates) for (const entry of update.report.messages ?? []) texts.push(entry.message);
    const all = texts.join("\n");
    for (const word of ["docs/", "report", "link-bucket", "https://", "u-1", "sa-east-1"]) expect(all).not.toContain(word);
  });
});

describe("delete-object", () => {
  const writer = (link = baseLink({ attributes: { access_level: "read-write", path_prefix: "uploads" } }), options: Parameters<typeof setup>[1] = {}) => setup({ "lnk-1": link }, { allowWrites: true, ...options });

  test("end to end: a settled claim, the write permission, the link's role, one S3 delete, the result in clear", async () => {
    const env = writer();
    const ran = await env.run("delete-object", { key: "uploads/a.txt" });
    expect(ran.outcome).toEqual({ action_id: ran.id, status: "success", message: "the delete was requested" });
    expect(ran.action.status).toBe("success");
    expect(ran.action.results).toEqual({ claim: expect.any(String), key: "uploads/a.txt", status: "deleted", message: expect.stringContaining("Delete requested") });
    expect(ran.action.results!.sealed).toBeUndefined();
    expect(env.asked).toEqual([`u-1 service:link:write ${APP_NRN}`]);
    expect(env.calls.map((call) => [call.op, call.arg, call.target.bucket, call.target.region])).toEqual([["delete", "uploads/a.txt", "link-bucket", "sa-east-1"]]);
    expect(env.calls[0]!.target.credentials).toMatchObject(SESSION);
    // Read pending right before the claim, then read back once it settled; then once more before the report.
    expect(env.seen.filter((entry) => entry.startsWith("action ") || entry.startsWith("update "))).toEqual([`action ${ran.id}`, `action ${ran.id}`, `update ${ran.id} in_progress`, `action ${ran.id}`, `action ${ran.id}`, `update ${ran.id} success`]);
    // Reported on the link's own route.
    expect(env.updates.every((update) => update.linkId === "lnk-1" && update.actionId === ran.id)).toBe(true);
  });

  test("a key that starts with a dash is one key", async () => {
    const env = writer();
    expect((await env.run("delete-object", { key: "uploads/-rf" })).outcome.status).toBe("success");
    expect(env.calls.map((call) => call.arg)).toEqual(["uploads/-rf"]);
  });

  test("the key: required, relative, not a folder, at most 1024 bytes; a dot-dot is a literal key", async () => {
    for (const key of ["", "/a", "uploads/dir/", "u".repeat(1025)]) {
      const env = writer(baseLink({ attributes: { access_level: "read-write" } }));
      const ran = await env.run("delete-object", { key });
      expect(ran.outcome).toMatchObject({ status: "failed", code: "BAD_REQUEST" });
      expect(env.calls).toEqual([]);
    }
    const env = writer(baseLink({ attributes: { access_level: "read-write" } }));
    expect((await env.run("delete-object", { key: "u".repeat(1024) })).outcome.status).toBe("success");
    expect((await env.run("delete-object", { key: "a/../b" })).outcome.status).toBe("success");
  });

  test("the path prefix: inside by its text; a sibling or another folder is OUTSIDE_PREFIX; no prefix is the whole bucket", async () => {
    for (const [key, code] of [["uploads/a.txt", undefined], ["uploads/../a.txt", undefined], ["uploads2/a.txt", "OUTSIDE_PREFIX"], ["other/a.txt", "OUTSIDE_PREFIX"]] as const) {
      const env = writer();
      const ran = await env.run("delete-object", { key });
      if (code) {
        expect(ran.outcome).toMatchObject({ status: "failed", code });
        expect(ran.action.results).toMatchObject({ key, status: "failed", error: { code }, message: "key is outside the link's path prefix uploads/" });
        expect(env.calls).toEqual([]);
      } else expect(ran.outcome.status).toBe("success");
    }
    expect((await writer(baseLink({ attributes: { access_level: "read-write" } })).run("delete-object", { key: "any/key" })).outcome.status).toBe("success");
  });

  test("the access level: read is WRITE_NOT_ALLOWED, write and read-write delete; writes off is WRITES_DISABLED", async () => {
    const read = writer(baseLink({ attributes: { access_level: "read", path_prefix: "uploads" } }));
    expect((await read.run("delete-object", { key: "uploads/a.txt" })).outcome).toMatchObject({ status: "failed", code: "WRITE_NOT_ALLOWED" });
    expect(read.calls).toEqual([]);
    for (const level of ["write", "read-write"]) expect((await writer(baseLink({ attributes: { access_level: level } })).run("delete-object", { key: "a" })).outcome.status).toBe("success");
    const off = setup({ "lnk-1": baseLink() });
    expect((await off.run("delete-object", { key: "a" })).outcome).toMatchObject({ status: "failed", code: "WRITES_DISABLED" });
    expect(off.calls).toEqual([]);
    // Without service:link:write (a reader), nothing is deleted.
    const reader = writer(baseLink(), { grants: (_user, action) => action === "service:link:read" });
    expect((await reader.run("delete-object", { key: "a" })).outcome).toMatchObject({ status: "failed", code: "LINK_ACCESS_DENIED" });
    expect(reader.calls).toEqual([]);
  });

  test("the link's status: active or updating delete; any other is left alone", async () => {
    for (const status of ["active", "updating"]) expect((await writer(baseLink({ status })).run("delete-object", { key: "a" })).outcome.status).toBe("success");
    for (const status of ["pending", "creating", "failed", "deleting", "deleted", "archived", "cancelled"]) {
      const env = writer(baseLink({ status }));
      expect((await env.run("delete-object", { key: "a" })).outcome).toMatchObject({ status: "ignored", code: "LINK_NOT_READY" });
      expect(env.updates).toEqual([]);
      expect(env.calls).toEqual([]);
    }
  });

  test("the action: only pending runs (no replay); one waiting for approval, of another link or of another specification is left alone", async () => {
    for (const status of ["pending_create", "in_progress", "success", "failed", "cancelled", "deleted"]) {
      const env = writer(baseLink());
      expect((await env.run("delete-object", { key: "a" }, { action: { status } })).outcome.status).toBe("ignored");
      expect(env.calls).toEqual([]);
    }
    for (const action of [{ link_id: "lnk-2" }, { specification_id: SPEC_ID["rotate-key"] }, { specification_id: SPEC_ID["list-objects"] }]) {
      const env = writer(baseLink());
      const ran = await env.run("delete-object", { key: "a" }, { action });
      expect(ran.outcome.status).not.toBe("success");
      expect(env.calls).toEqual([]);
    }
    // A link specification without delete-object.
    const env = writer(baseLink(), { specifications: () => [{ id: SPEC_ID["list-objects"]!, slug: "list-objects" }] });
    expect((await env.run("delete-object", { key: "a" })).outcome).toMatchObject({ status: "ignored", code: "NOT_A_BROWSER_ACTION" });
    expect(env.calls).toEqual([]);
  });

  test("the key is the stored action's: a notification that names another key or bucket changes nothing", async () => {
    const env = writer(baseLink());
    const id = env.create("delete-object", { key: "uploads/a.txt" });
    const notification = notificationOf(id, "delete-object", "lnk-1", { key: "uploads/other.sql" }, { service: { id: "svc-x", attributes: { bucket_name: "other-bucket", bucket_region: "us-east-1" } } });
    expect((await env.handler(notification)).status).toBe("success");
    expect(env.calls.map((call) => [call.arg, call.target.bucket, call.target.region])).toEqual([["uploads/a.txt", "link-bucket", "sa-east-1"]]);
  });

  test("a claim that does not hold after it settled: the delete never runs", async () => {
    const env = writer(baseLink(), {
      onUpdate: (action, report) => {
        if (report.status === "in_progress") action.results = { ...action.results, claim: "another-run" };
      },
    });
    const ran = await env.run("delete-object", { key: "a" });
    expect(ran.outcome).toMatchObject({ status: "ignored", code: "CLAIM_LOST" });
    expect(env.calls).toEqual([]);
    expect(env.updates.map((update) => update.report.status)).toEqual(["in_progress"]);
  });

  test("a failed read of the service fails the delete with its code; S3 is never called", async () => {
    const env = writer(baseLink(), { failing: ["service"] });
    const ran = await env.run("delete-object", { key: "a" });
    expect(ran.outcome).toMatchObject({ status: "failed", code: "PLATFORM" });
    expect(ran.action.results).toMatchObject({ key: "a", status: "failed", message: "the delete failed (PLATFORM)", error: { code: "PLATFORM" } });
    expect(env.calls).toEqual([]);
  });

  test("an S3 error keeps only its code: neither the role nor the session reach the action", async () => {
    // The real store, whose S3 client answers AccessDenied naming the link's role and quoting the session.
    const clientFactory = (() => ({ send: async () => Promise.reject(Object.assign(new Error(`User: arn:aws:sts::123456789012:assumed-role/np-s3-x/s3-browser-act denied (token ${SESSION.sessionToken})`), { name: "AccessDenied" })) })) as never;
    const env = writer(baseLink(), { store: createS3({ clientFactory }) });
    const ran = await env.run("delete-object", { key: "a" });
    expect(ran.outcome).toMatchObject({ status: "failed", code: "AccessDenied" });
    expect(ran.action.results).toMatchObject({ key: "a", status: "failed", message: "the delete failed (AccessDenied)", error: { code: "AccessDenied" } });
    const everything = `${JSON.stringify(ran.action)} ${JSON.stringify(env.updates)} ${env.logs.join("\n")}`;
    for (const value of ["assumed-role", "123456789012", SESSION.sessionToken]) expect(everything).not.toContain(value);
  });
});

describe("delete-folder", () => {
  // A folder with its own marker and a subfolder, beside a sibling that only starts with the same text.
  const BUCKET = ["uploads/docs/", "uploads/docs/a.txt", "uploads/docs/2026/b.csv", "uploads/docs-old/c.txt", "uploads/other.txt"];
  const FOLDER = ["uploads/docs/", "uploads/docs/a.txt", "uploads/docs/2026/b.csv"];
  const writer = (link = baseLink({ attributes: { access_level: "read-write", path_prefix: "uploads" } }), options: Parameters<typeof setup>[1] = {}) => setup({ "lnk-1": link }, { allowWrites: true, existing: BUCKET, ...options });

  test("end to end: a settled claim, the write permission, the link's role, every key under the folder in one delete, the counts in clear", async () => {
    const env = writer();
    const ran = await env.run("delete-folder", { prefix: "uploads/docs/" });
    expect(ran.outcome).toEqual({ action_id: ran.id, status: "success", message: "the folder was deleted" });
    expect(ran.action.status).toBe("success");
    expect(ran.action.results).toEqual({ claim: expect.any(String), prefix: "uploads/docs/", status: "deleted", deleted: 3, failed: 0, message: expect.stringContaining("versioned") });
    expect(ran.action.results!.sealed).toBeUndefined();
    expect(env.asked).toEqual([`u-1 service:link:write ${APP_NRN}`]);
    // The folder's marker and its subfolders' keys, never the sibling; listed up to the cap, deleted in one request.
    expect(env.calls.map((call) => [call.op, call.arg, call.target.bucket, call.target.region])).toEqual([
      ["listKeys", ["uploads/docs/", 1000], "link-bucket", "sa-east-1"],
      ["deleteKeys", FOLDER, "link-bucket", "sa-east-1"],
    ]);
    for (const call of env.calls) expect(call.target.credentials).toMatchObject(SESSION);
    // Read pending right before the claim, then read back once it settled; then once more before the report.
    expect(env.seen.filter((entry) => entry.startsWith("action ") || entry.startsWith("update "))).toEqual([`action ${ran.id}`, `action ${ran.id}`, `update ${ran.id} in_progress`, `action ${ran.id}`, `action ${ran.id}`, `update ${ran.id} success`]);
    // Counts only: no key of the folder is on the action.
    for (const key of ["a.txt", "b.csv", "2026"]) expect(JSON.stringify(ran.action)).not.toContain(key);
  });

  test("more than 1,000 objects: TOO_MANY_OBJECTS, and nothing is deleted; exactly 1,000 are deleted in one request", async () => {
    const keys = (count: number) => Array.from({ length: count }, (_, index) => `big/${String(index).padStart(4, "0")}.txt`);
    const over = writer(baseLink(), { existing: keys(1001) });
    const ran = await over.run("delete-folder", { prefix: "big/" });
    expect(ran.outcome).toMatchObject({ status: "failed", code: "TOO_MANY_OBJECTS" });
    expect(ran.action.results).toEqual({ claim: expect.any(String), prefix: "big/", status: "failed", message: "the folder holds more than 1000 objects; delete its subfolders first", error: { code: "TOO_MANY_OBJECTS" } });
    expect(over.calls.map((call) => call.op)).toEqual(["listKeys"]);

    const full = writer(baseLink(), { existing: keys(1000) });
    const done = await full.run("delete-folder", { prefix: "big/" });
    expect(done.action.results).toMatchObject({ status: "deleted", deleted: 1000, failed: 0 });
    expect(full.calls.map((call) => (call.op === "deleteKeys" ? [call.op, (call.arg as string[]).length] : [call.op, call.arg]))).toEqual([["listKeys", ["big/", 1000]], ["deleteKeys", 1000]]);
  });

  test("the link's root is refused (ROOT_NOT_ALLOWED) and a folder outside it is OUTSIDE_PREFIX, before the role or S3", async () => {
    for (const [prefix, code, text] of [
      ["uploads/", "ROOT_NOT_ALLOWED", "prefix is the link's root uploads/: the S3 browser never deletes a link's whole folder"],
      ["uploads2/", "OUTSIDE_PREFIX", "prefix is outside the link's path prefix uploads/"],
      ["other/", "OUTSIDE_PREFIX", "prefix is outside the link's path prefix uploads/"],
    ] as const) {
      const env = writer();
      const ran = await env.run("delete-folder", { prefix });
      expect(ran.outcome).toMatchObject({ status: "failed", code });
      expect(ran.action.results).toEqual({ claim: expect.any(String), prefix, status: "failed", message: text, error: { code } });
      expect(env.assumed).toEqual([]);
      expect(env.calls).toEqual([]);
    }
    // Without a path prefix the link's root is the bucket's: every folder is under it.
    const whole = writer(baseLink(), { existing: ["docs/a.txt"] });
    expect((await whole.run("delete-folder", { prefix: "docs/" })).action.results).toMatchObject({ status: "deleted", deleted: 1 });
  });

  test("the parameters: one relative folder prefix ending in /, at most 1024 bytes; anything else is BAD_REQUEST before the claim", async () => {
    for (const parameters of [{}, { prefix: "" }, { prefix: "docs" }, { prefix: "/docs/" }, { prefix: "/" }, { prefix: `${"d".repeat(1024)}/` }, { prefix: "docs/", key: "docs/a.txt" }, { prefix: "docs/", reply_key: CLIENT.replyKey }]) {
      const env = writer(baseLink());
      const ran = await env.run("delete-folder", parameters);
      expect([parameters, ran.outcome.code]).toEqual([parameters, "BAD_REQUEST"]);
      expect(ran.action.results).toEqual({ error: { code: "BAD_REQUEST" } });
      expect(env.calls).toEqual([]);
    }
    const env = writer(baseLink());
    expect((await env.run("delete-folder", { prefix: `${"d".repeat(1023)}/` })).outcome.status).toBe("success");
  });

  test("a reader, a read-only link or writes off delete nothing", async () => {
    const reader = writer(baseLink(), { grants: (_user, action) => action === "service:link:read" });
    expect((await reader.run("delete-folder", { prefix: "uploads/docs/" })).outcome).toMatchObject({ status: "failed", code: "LINK_ACCESS_DENIED" });
    const read = writer(baseLink({ attributes: { access_level: "read" } }));
    expect((await read.run("delete-folder", { prefix: "uploads/docs/" })).outcome).toMatchObject({ status: "failed", code: "WRITE_NOT_ALLOWED" });
    const off = setup({ "lnk-1": baseLink() }, { existing: BUCKET });
    expect((await off.run("delete-folder", { prefix: "uploads/docs/" })).outcome).toMatchObject({ status: "failed", code: "WRITES_DISABLED" });
    for (const env of [reader, read, off]) expect(env.calls).toEqual([]);
  });

  test("keys S3 could not delete: the action fails with NOT_ALL_DELETED, the counts and S3's codes, and no key", async () => {
    const env = writer(undefined, { undeletable: { "uploads/docs/a.txt": "AccessDenied", "uploads/docs/2026/b.csv": "InternalError" } });
    const ran = await env.run("delete-folder", { prefix: "uploads/docs/" });
    expect(ran.outcome).toMatchObject({ status: "failed", code: "NOT_ALL_DELETED" });
    expect(ran.action.status).toBe("failed");
    expect(ran.action.results).toEqual({ claim: expect.any(String), prefix: "uploads/docs/", status: "failed", deleted: 1, failed: 2, message: expect.stringMatching(/^2 of 3 objects could not be deleted \(AccessDenied, InternalError\); 1 was deleted\./), error: { code: "NOT_ALL_DELETED" } });
    for (const key of ["a.txt", "b.csv"]) expect(JSON.stringify(ran.action)).not.toContain(key);
  });

  test("an empty folder: nothing to delete, a success without a delete request", async () => {
    const env = writer();
    const ran = await env.run("delete-folder", { prefix: "uploads/empty/" });
    expect(ran.action).toMatchObject({ status: "success", results: { prefix: "uploads/empty/", status: "deleted", deleted: 0, failed: 0 } });
    expect(env.calls.map((call) => call.op)).toEqual(["listKeys"]);
  });

  test("a claim that does not hold after it settled: nothing is listed or deleted", async () => {
    const env = writer(undefined, {
      onUpdate: (action, report) => {
        if (report.status === "in_progress") action.results = { ...action.results, claim: "another-run" };
      },
    });
    const ran = await env.run("delete-folder", { prefix: "uploads/docs/" });
    expect(ran.outcome).toMatchObject({ status: "ignored", code: "CLAIM_LOST" });
    expect(env.calls).toEqual([]);
  });

  test("a run whose action was cancelled or taken while it deleted does not report", async () => {
    const recording = recordingStore(BUCKET);
    // S3 deletes; meanwhile the action is cancelled.
    const store: ObjectStore = { ...recording.store, deleteKeys: async (target, keys) => (env.actions.forEach((action) => void (action.status = "cancelled")), recording.store.deleteKeys(target, keys)) };
    const env = writer(undefined, { store });
    const ran = await env.run("delete-folder", { prefix: "uploads/docs/" });
    expect(ran.outcome).toMatchObject({ status: "ignored", code: "CLAIM_LOST" });
    expect(env.updates.map((update) => update.report.status)).toEqual(["in_progress"]);
  });

  test("an S3 error, listing or deleting, keeps only its code: neither the role nor the session reach the action", async () => {
    const denied = () => Promise.reject(Object.assign(new Error(`User: arn:aws:sts::123456789012:assumed-role/np-s3-x/s3-browser-act denied (token ${SESSION.sessionToken})`), { name: "AccessDenied" }));
    for (const failing of [ListObjectsV2Command, DeleteObjectsCommand]) {
      const clientFactory = (() => ({ send: async (command: unknown) => (command instanceof failing ? denied() : { Contents: [{ Key: "uploads/docs/a.txt" }] }) })) as never;
      const env = writer(undefined, { store: createS3({ clientFactory }) });
      const ran = await env.run("delete-folder", { prefix: "uploads/docs/" });
      expect(ran.outcome).toMatchObject({ status: "failed", code: "AccessDenied" });
      expect(ran.action.results).toEqual({ claim: expect.any(String), prefix: "uploads/docs/", status: "failed", message: "the delete failed (AccessDenied)", error: { code: "AccessDenied" } });
      const everything = `${JSON.stringify(ran.action)} ${JSON.stringify(env.updates)} ${env.logs.join("\n")}`;
      for (const value of ["assumed-role", "123456789012", SESSION.sessionToken]) expect(everything).not.toContain(value);
    }
  });
});

describe("any action at most once", () => {
  const DELETES = { "delete-object": { key: "uploads/a.txt" }, "delete-folder": { prefix: "uploads/docs/" } } as const;
  const EXISTING = ["uploads/a.txt", "uploads/docs/b.txt"];
  const writer = (options: Parameters<typeof setup>[1] = {}) => setup({ "lnk-1": baseLink({ attributes: { access_level: "read-write", path_prefix: "uploads" } }) }, { allowWrites: true, existing: EXISTING, ...options });

  test("a delete that ran, set back to pending (its claim nulled or not): left alone with ACTION_ALREADY_RUN, as it is, deleted once", async () => {
    for (const [slug, parameters] of Object.entries(DELETES)) {
      for (const rearm of [{}, { claim: null }]) {
        const env = writer();
        const ran = await env.run(slug, parameters);
        expect(ran.outcome.status).toBe("success");
        const deletes = env.calls.length;
        const stored = env.actions.get(ran.id)!;
        const rearmed = { ...stored, status: "pending", results: { ...stored.results, ...rearm } };
        env.actions.set(ran.id, rearmed);
        expect(await env.handler(notificationOf(ran.id, slug, "lnk-1", parameters))).toMatchObject({ status: "ignored", code: "ACTION_ALREADY_RUN" });
        expect(env.actions.get(ran.id)).toEqual(rearmed);
        expect(env.calls.length).toBe(deletes);
      }
    }
  });

  test("a read that ran, set back to pending with another reply key: left alone, nothing sealed to the new key", async () => {
    const env = setup(undefined, { allowWrites: true });
    const ran = await env.run("list-objects", { prefix: "docs/" });
    expect(ran.outcome.status).toBe("success");
    const stored = env.actions.get(ran.id)!;
    const sealed = stored.results!.sealed;
    const other = createReplyKey(Buffer.alloc(32, 0x22)).replyKey;
    env.actions.set(ran.id, { ...stored, status: "pending", parameters: { ...stored.parameters, reply_key: other } });
    expect(await env.handler(notificationOf(ran.id, "list-objects", "lnk-1", {}))).toMatchObject({ status: "ignored", code: "ACTION_ALREADY_RUN" });
    expect(env.actions.get(ran.id)!.status).toBe("pending");
    expect(env.actions.get(ran.id)!.results!.sealed).toEqual(sealed);
    expect(env.asked).toHaveLength(1);
    expect(env.calls.filter((call) => call.op === "list")).toHaveLength(1);
  });

  test("a refused action, set back to pending with fixed parameters: left alone as it is, never run", async () => {
    const env = writer();
    const ran = await env.run("delete-object", { key: "" });
    expect(ran.outcome).toMatchObject({ status: "failed", code: "BAD_REQUEST" });
    const rearmed = { ...env.actions.get(ran.id)!, status: "pending", parameters: { key: "uploads/a.txt" } };
    env.actions.set(ran.id, rearmed);
    expect(await env.handler(notificationOf(ran.id, "delete-object", "lnk-1", { key: "uploads/a.txt" }))).toMatchObject({ status: "ignored", code: "ACTION_ALREADY_RUN" });
    expect(env.actions.get(ran.id)).toEqual(rearmed);
    expect(env.calls).toEqual([]);
  });
});

describe("no key or session leaves the worker", () => {
  const output: string[] = [];
  const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info, out: process.stdout.write, err: process.stderr.write };
  beforeEach(() => {
    output.length = 0;
    const capture = (...args: unknown[]) => void output.push(args.map(String).join(" "));
    console.log = capture;
    console.error = capture;
    console.warn = capture;
    console.info = capture;
    process.stdout.write = ((chunk: unknown) => (output.push(String(chunk)), true)) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => (output.push(String(chunk)), true)) as typeof process.stderr.write;
  });
  afterEach(() => {
    console.log = originals.log;
    console.error = originals.error;
    console.warn = originals.warn;
    console.info = originals.info;
    process.stdout.write = originals.out;
    process.stderr.write = originals.err;
  });

  test("no key string in any stored action, sealed result, message, outcome or log", async () => {
    // A store whose S3 errors quote the credentials it was given, as a careless SDK message could.
    const quoted = (target: Target) => `key ${target.credentials?.accessKeyId} secret ${target.credentials?.secretAccessKey} token ${target.credentials?.sessionToken}`;
    const failing = (op: string) => async (target: Target) => {
      throw Object.assign(new Error(`${op} failed: ${quoted(target)}`), { name: "SignatureDoesNotMatch" });
    };
    const throwing: ObjectStore = { list: failing("list"), search: failing("search"), head: failing("head"), presign: failing("presign"), exists: failing("exists"), presignUpload: failing("presignUpload"), delete: failing("delete"), listKeys: failing("listKeys"), deleteKeys: failing("deleteKeys") };
    const unexpected: ObjectStore = { ...throwing, list: async (target) => Promise.reject(new TypeError(`boom ${quoted(target)}`)) };
    const links = {
      "lnk-1": baseLink(),
      "lnk-read": baseLink({ id: "lnk-read", attributes: { access_level: "read" } }),
      "lnk-off": baseLink({ id: "lnk-off", status: "inactive" }),
      "lnk-prefix": baseLink({ id: "lnk-prefix", attributes: { path_prefix: "p/" } }),
      "lnk-db": baseLink({ id: "lnk-db", service_id: "svc-db" }),
      "lnk-pending": baseLink({ id: "lnk-pending", service_id: "svc-pending" }),
      [ROLE_LINK_ID]: roleLink(),
      // The application's key, as it would be if the read ever included secrets: it must go nowhere.
      "lnk-keyed": baseLink({ id: "lnk-keyed", attributes: { aws_secret_access_key: SECRET } }),
      "lnk-norole": baseLink({ id: "lnk-norole", attributes: { role_arn: undefined, aws_secret_access_key: SECRET } }),
    };
    const seenText: string[] = [];
    const statuses = new Set<string>();
    for (const store of [undefined, throwing, unexpected]) {
      for (const allowWrites of [true, false]) {
        const env = setup(links, { allowWrites, store });
        for (const linkId of [...Object.keys(links), "lnk-missing"]) {
          for (const [slug, input] of [
            ["list-objects", {}],
            ["list-objects", { prefix: "x/" }],
            ["head-object", { key: "a.txt" }],
            ["presign-download", { key: "a.txt" }],
            ["presign-download", { key: "a.txt", disposition: "inline" }],
            ["presign-upload", { key: "a.txt", size: 1 }],
            ["delete-object", { key: "a.txt" }],
            ["delete-folder", { prefix: "x/" }],
          ] as const) {
            const ran = await env.run(slug, input, { linkId });
            statuses.add(`${ran.outcome.status}${ran.error && (ran.error.status ?? 0) >= 500 ? "-5xx" : ""}`);
            seenText.push(JSON.stringify(ran.action), JSON.stringify(ran.opened ?? null), JSON.stringify(ran.outcome));
          }
        }
        seenText.push(...env.logs, ...env.warnings, JSON.stringify(env.updates));
      }
    }
    // The run covered successes, refusals, worker failures and deliveries left alone.
    expect([...statuses].sort()).toEqual(expect.arrayContaining(["failed", "failed-5xx", "ignored", "success"]));
    const everything = [...output, ...seenText].join("\n");
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(KEY_ID);
    for (const value of Object.values(SESSION)) expect(everything).not.toContain(value);
  });

  test("the worker's log names actions, slugs and codes, never a parameter or a result", async () => {
    const env = setup(undefined, { allowWrites: true, grants: (_user, action) => action === "service:link:read" });
    for (const slug of BROWSER_ACTIONS) await env.run(slug, { ...PARAMETERS[slug] });
    await env.run("list-objects", { prefix: "/bad" });
    const log = env.logs.join("\n");
    expect(log).toContain("[s3-browser]");
    for (const word of ["docs/", "report", "a.txt", "new.txt", "link-bucket", "/bad", CLIENT.replyKey, "https://"]) expect(log).not.toContain(word);
  });
});

describe("routing: bash never sees the seven", () => {
  test("the seven slugs are the browser route's, configured or not; bash never runs for them", async () => {
    for (const linkRole of [{ accountId: "123456789012" }, {}]) {
      // Durable specifications for the seven first, then this repository's: the four reads ephemeral.
      let ephemeral = false;
      const env = setup(undefined, { linkRole, allowWrites: true, specifications: () => ephemeralSpecifications().map((specification) => (ephemeral ? specification : { ...specification, annotations: {} })) });
      const spawned: string[][] = [];
      const worker = createWorker({
        package: { name: "aws-s3-bucket", version: "1.2.3" },
        sources: ["service"],
        commandTypes: ["action"],
        browser: env.handler,
        ephemeral: env.ephemeral,
        bridge: { ...bridgeConfigOf({ NP_SCOPE_ENTRYPOINT: "/app/entrypoint" }), spawn: async (argv): Promise<EntrypointRun> => (spawned.push(argv), { exitCode: 0, stdout: "", stderr: "" }), mirror: { stdout: () => {}, stderr: () => {} } },
      });
      const log: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
      for (const slug of BROWSER_ACTIONS) {
        const id = env.create(slug, PARAMETERS[slug]);
        const document = { notification: notificationOf(id, slug, "lnk-1", env.actions.get(id)!.parameters!) };
        const { success, output } = await handle(worker, JSON.stringify(document), { log, fetch: recordingPlatform().fetch, tracing: noopTracing });
        expect(success).toBe(true);
        expect(JSON.parse(JSON.parse(output).data.stdout)).toMatchObject({ action_id: id, status: linkRole.accountId ? "success" : "ignored" });
        // Even without an id or a link, the slug alone keeps it away from bash.
        await handle(worker, JSON.stringify({ notification: { specification: { slug } } }), { log, fetch: recordingPlatform().fetch, tracing: noopTracing });
      }
      // An ephemeral execution of any slug, the deletes and unknown ones included, is the ephemeral route's.
      ephemeral = true;
      for (const slug of [...BROWSER_ACTIONS, "rotate-key", "anything"]) {
        const { payload } = env.startExecution(slug, PARAMETERS[slug] ?? {});
        const { success, output } = await handle(worker, JSON.stringify({ notification: payload }), { log, fetch: recordingPlatform().fetch, tracing: noopTracing });
        expect(success).toBe(true);
        // The ephemeral route's answer: a read runs (on a configured worker), anything else is refused.
        const answer = JSON.parse(JSON.parse(output).data.stdout);
        expect([slug, answer.ok]).toEqual([slug, Boolean(linkRole.accountId) && EPHEMERAL_ACTIONS.has(slug as never)]);
      }
      expect(spawned).toEqual([]);
    }
    expect(isBrowserActionPayload({ specification: { slug: "create-s3-bucket-link" } })).toBe(false);
    expect(isBrowserActionPayload({ slug: "list-objects", specification: { slug: "connect" } })).toBe(false);
  });
});

describe("the permission each action needs of its creator", () => {
  const WRITE_SLUGS = new Set(["presign-upload", "delete-object", "delete-folder"]);
  const writable = (options: Parameters<typeof setup>[1] = {}) => setup({ "lnk-1": baseLink({ attributes: { access_level: "read-write" } }) }, { allowWrites: true, existing: ["docs/a.txt"], ...options });

  test("unset: service:link:read for the four reads, service:link:write for the upload and both deletes", async () => {
    for (const slug of BROWSER_ACTIONS) {
      const env = writable({ permissions: browserSettingsOf({}).permissions });
      const ran = await env.run(slug, PARAMETERS[slug]);
      expect([slug, ran.outcome.status]).toEqual([slug, "success"]);
      expect(env.asked).toEqual([`u-1 ${WRITE_SLUGS.has(slug) ? "service:link:write" : "service:link:read"} ${APP_NRN}`]);
    }
  });

  test("set through S3_BROWSER_PERMISSION_*: the reads ask the read one, the upload the write one, the deletes the delete one", async () => {
    const { permissions } = browserSettingsOf({ S3_BROWSER_PERMISSION_READ: "example:objects:read", S3_BROWSER_PERMISSION_WRITE: "example:objects:write", S3_BROWSER_PERMISSION_DELETE: "example:objects:delete" });
    const needs: Record<string, string> = {
      "list-objects": "example:objects:read",
      "search-objects": "example:objects:read",
      "head-object": "example:objects:read",
      "presign-download": "example:objects:read",
      "presign-upload": "example:objects:write",
      "delete-object": "example:objects:delete",
      "delete-folder": "example:objects:delete",
    };
    for (const slug of BROWSER_ACTIONS) {
      const env = writable({ permissions });
      const ran = await env.run(slug, PARAMETERS[slug]);
      expect([slug, ran.outcome.status]).toEqual([slug, "success"]);
      expect(env.asked).toEqual([`u-1 ${needs[slug]} ${APP_NRN}`]);
      // A user who holds only the link permissions is refused: they are no longer the ones checked.
      const linkOnly = writable({ permissions, grants: (_user, action) => action.startsWith("service:link:") });
      const refused = await linkOnly.run(slug, PARAMETERS[slug]);
      expect([slug, refused.outcome]).toEqual([slug, expect.objectContaining({ status: "failed", code: "LINK_ACCESS_DENIED" })]);
      expect(refused.error?.message).toContain(`it needs ${needs[slug]} on the link`);
      expect(linkOnly.calls).toEqual([]);
    }
  });
});
