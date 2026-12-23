import { describe, expect, test } from "bun:test";
import { normalisePathPrefix } from "../src/handler";
import { type Link, PlatformError, createPlatform } from "../src/platform";
import { CommandError, parseParameters } from "../src/protocol";
import { linkRoleArn, linkRoleName, roleSessionName } from "../src/role";
import { createS3, type ObjectStore } from "../src/s3";
import { APP_NRN, CLIENT, KEY_ID, ROLE_ACCOUNT, ROLE_ARN, ROLE_LINK_ID, SECRET, SESSION, baseLink, roleLink, setup } from "./support";

// The S3 browser's checks, run as link actions: the parameters of each action, then everything the
// worker checks about the link, its user, its service and its role before S3 is opened.

describe("parameters (protocol.ts)", () => {
  const read = (slug: Parameters<typeof parseParameters>[0], parameters: Record<string, unknown> = {}) => parseParameters(slug, { ...parameters, reply_key: CLIENT.replyKey });

  test("presign-upload takes a key, the file's size and an optional media type", () => {
    expect(read("presign-upload", { key: "docs/a.csv", size: 12, content_type: "text/csv" })).toMatchObject({ action: "presign-upload", key: "docs/a.csv", size: 12, content_type: "text/csv", reply_key: CLIENT.replyKey });
    expect(read("presign-upload", { key: "a", size: 0, content_type: "" }).content_type).toBeUndefined();
    for (const input of [{ key: "a" }, { key: "a", size: -1 }, { key: "a", size: 1.5 }, { key: "a", size: "1" }, { key: "a", size: 1, content_type: "text" }, { key: "a", size: 1, content_type: "text/plain; charset=utf-8" }, { key: "a", size: 1, bucket: "b" }]) {
      expect(() => read("presign-upload", input)).toThrow(CommandError);
    }
    // S3 would replace ${filename} with the name of the file sent: the key signed would not be the key written.
    expect(() => read("presign-upload", { key: "docs/${filename}", size: 1 })).toThrow(/filename/);
  });

  test("search-objects takes a folder, the text to look for and where to go on", () => {
    expect(read("search-objects", { prefix: "docs/", query: "Report" })).toMatchObject({ action: "search-objects", prefix: "docs/", query: "Report", limit: 200 });
    expect(read("search-objects", { prefix: "docs/", query: "a", token: "docs/2026/a.csv", limit: 50 })).toMatchObject({ token: "docs/2026/a.csv", limit: 50 });
    for (const input of [{}, { query: "" }, { query: "   " }, { query: 7 }, { query: "x".repeat(129) }]) {
      expect(() => read("search-objects", input)).toThrow(/query is required/);
    }
    // Where to go on is a key of the folder searched.
    expect(() => read("search-objects", { prefix: "docs/", query: "a", token: "other/a.csv" })).toThrow(/token/);
    expect(() => read("search-objects", { query: "a", key: "a" })).toThrow(/unexpected parameter/);
    expect(() => read("list-objects", { query: "a" })).toThrow(/unexpected parameter/);
  });

  test("only the declared parameters; keys and prefixes relative, keys never a folder", () => {
    expect(read("list-objects", { prefix: "docs/" })).toMatchObject({ action: "list-objects", prefix: "docs/", limit: 200 });
    expect(() => read("list-objects", { bucket: "other" })).toThrow(/unexpected parameter/);
    // The link is the action's own: a link_id parameter is not a thing any more.
    expect(() => read("list-objects", { link_id: "lnk-2" })).toThrow(/unexpected parameter/);
    expect(() => read("head-object", { key: "a", prefix: "x/" })).toThrow(/unexpected parameter/);
    expect(() => read("head-object", { key: "/etc/passwd" })).toThrow(/key is required/);
    expect(() => read("list-objects", { prefix: "/abs" })).toThrow(/prefix/);
    for (const limit of [0, 1001, 1.5, "x"]) expect(() => read("list-objects", { limit })).toThrow(/limit/);
    expect(() => parseParameters("list-objects", [])).toThrow(/object/);
  });

  test("presign-download: disposition is attachment by default, or inline, and nothing else", () => {
    expect(read("presign-download", { key: "a.txt" }).disposition).toBe("attachment");
    expect(read("presign-download", { key: "a.txt", disposition: "attachment" }).disposition).toBe("attachment");
    expect(read("presign-download", { key: "a.txt", disposition: "inline" }).disposition).toBe("inline");
    for (const bad of ["download", "Inline", "", null, 7, true]) expect(() => read("presign-download", { key: "a.txt", disposition: bad })).toThrow(/disposition/);
  });

  test("every durable read needs a reply key of 43 base64url characters; delete-object takes none", () => {
    for (const slug of ["list-objects", "search-objects", "head-object", "presign-download", "presign-upload"] as const) {
      const fields = { "list-objects": {}, "search-objects": { query: "a" }, "head-object": { key: "a.txt" }, "presign-download": { key: "a.txt" }, "presign-upload": { key: "a.txt", size: 1 } }[slug];
      expect(() => parseParameters(slug, fields)).toThrow(/reply_key is required/);
      expect(() => parseParameters(slug, { ...fields, reply_key: "short" })).toThrow(/reply_key is required/);
      expect(parseParameters(slug, { ...fields, reply_key: CLIENT.replyKey }).reply_key).toBe(CLIENT.replyKey);
    }
    expect(parseParameters("delete-object", { key: "a.txt" })).toMatchObject({ action: "delete-object", key: "a.txt" });
    expect(parseParameters("delete-object", { key: "a.txt" }).reply_key).toBeUndefined();
    expect(() => parseParameters("delete-object", { key: "a.txt", reply_key: CLIENT.replyKey })).toThrow(/unexpected parameter/);
  });

  test("a sync read takes no reply key among its parameters: its execute call carries it", () => {
    for (const slug of ["list-objects", "search-objects", "head-object", "presign-download"] as const) {
      const fields = { "list-objects": {}, "search-objects": { query: "a" }, "head-object": { key: "a.txt" }, "presign-download": { key: "a.txt" } }[slug];
      expect(parseParameters(slug, fields, { sync: true })).toMatchObject({ action: slug });
      expect(parseParameters(slug, fields, { sync: true }).reply_key).toBeUndefined();
      expect(() => parseParameters(slug, { ...fields, reply_key: CLIENT.replyKey }, { sync: true })).toThrow(/unexpected parameter/);
    }
  });

  test("delete-folder takes one folder: a relative prefix ending in /, of at most 1024 bytes, and no reply key", () => {
    expect(parseParameters("delete-folder", { prefix: "docs/2026/" })).toMatchObject({ action: "delete-folder", prefix: "docs/2026/" });
    expect(parseParameters("delete-folder", { prefix: "docs/" }).key).toBeUndefined();
    expect(parseParameters("delete-folder", { prefix: `${"é".repeat(511)}/` }).prefix).toHaveLength(512);
    // Never the link's root by omission: an absent prefix is not "the whole link".
    for (const prefix of [undefined, null, "", "docs", "/docs/", "/", 7, `${"é".repeat(512)}/`]) {
      expect(() => parseParameters("delete-folder", { prefix })).toThrow(/prefix/);
    }
    expect(() => parseParameters("delete-folder", { prefix: "docs/", key: "docs/a.txt" })).toThrow(/unexpected parameter/);
    expect(() => parseParameters("delete-folder", { prefix: "docs/", reply_key: CLIENT.replyKey })).toThrow(/unexpected parameter/);
  });

  test("keys: required, relative, not a folder, at most 1024 bytes of UTF-8 (S3's limit)", () => {
    const head = (key: unknown) => read("head-object", { key });
    expect(head("a/b.txt").key).toBe("a/b.txt");
    expect(head("k".repeat(1024)).key).toHaveLength(1024);
    // 512 two-byte characters are 1024 bytes; one more character is over.
    expect(head("é".repeat(512)).key).toHaveLength(512);
    for (const key of ["", "/a", "a/", "k".repeat(1025), "é".repeat(513), 7, null]) expect(() => head(key)).toThrow(/key is required/);
    // A dot-dot is a literal key to S3: inside the prefix by its text, as the link's IAM policy reads it.
    expect(head("a/../b").key).toBe("a/../b");
  });
});

describe("the link's checks, before S3 is opened", () => {
  test("lists the link's bucket with a session of the link's role; bucket and region from the service", async () => {
    const { run, calls } = setup();
    const ran = await run("list-objects", { prefix: "docs/" });
    expect(ran.outcome.status).toBe("success");
    expect(ran.data).toMatchObject({ bucket: "link-bucket", region: "sa-east-1", prefix: "docs/" });
    expect(calls.at(-1)).toMatchObject({ op: "list", target: { bucket: "link-bucket", region: "sa-east-1", credentials: SESSION }, arg: "docs/" });
  });

  test("the action, the link, its action specifications and its service are read; nothing else", async () => {
    const { run, seen } = setup();
    const ran = await run("list-objects");
    expect(seen).toEqual([`action ${ran.id}`, "link lnk-1", "specifications ls-connect", `update ${ran.id} in_progress`, "service svc-bucket", `action ${ran.id}`, `update ${ran.id} success`]);
  });

  test("LINK_NOT_READY: a link that is not active (or updating) is left alone; one with no service fails", async () => {
    for (const status of ["pending", "creating", "failed", "deleting", "deleted", "archived", "cancelled", undefined]) {
      const { run, calls, updates } = setup({ "lnk-1": baseLink({ status }) });
      const ran = await run("list-objects");
      expect(ran.outcome).toMatchObject({ status: "ignored", code: "LINK_NOT_READY" });
      expect(updates).toEqual([]);
      expect(calls).toHaveLength(0);
    }
    // While an action of the link runs, service-api may hold the link in `updating`.
    expect((await setup({ "lnk-1": baseLink({ status: "updating" }) }).run("list-objects")).outcome.status).toBe("success");
    const noService = setup({ "lnk-1": baseLink({ service_id: undefined }) });
    const ran = await noService.run("list-objects");
    expect(ran.error).toMatchObject({ status: 409, code: "LINK_NOT_READY" });
    expect(noService.calls).toHaveLength(0);
  });

  test("there is no per-link switch: a stored browser_enabled, whatever its value, is ignored", async () => {
    for (const value of [false, undefined, null, "true", 1]) {
      const { run, calls } = setup({ "lnk-1": baseLink({ attributes: { browser_enabled: value } }) });
      expect((await run("list-objects")).error).toBeUndefined();
      expect(calls.length).toBeGreaterThan(0);
    }
  });

  test("the user who created the action needs the link's read permission, asked at the link's own NRN", async () => {
    const scopeNrn = `${APP_NRN}:scope=9`;
    const { run, asked } = setup({ "lnk-1": baseLink(), "lnk-2": baseLink({ id: "lnk-2", entity_nrn: scopeNrn }) });
    for (const [slug, input] of [["list-objects", {}], ["search-objects", { query: "a" }], ["head-object", { key: "a.txt" }], ["presign-download", { key: "a.txt" }], ["presign-download", { key: "a.txt", disposition: "inline" }]] as const) {
      expect((await run(slug, input)).error).toBeUndefined();
    }
    await run("list-objects", {}, { linkId: "lnk-2" });
    // Once per action, for the user service-api recorded, not one the notification names.
    expect(asked).toEqual([...Array(5).fill(`u-1 service:link:read ${APP_NRN}`), `u-1 service:link:read ${scopeNrn}`]);
    const other = setup();
    await other.run("list-objects", {}, { action: { created_by: "u-7" }, notification: { created_by: "u-other", user: { id: "u-other" } } });
    expect(other.asked).toEqual([`u-7 service:link:read ${APP_NRN}`]);
  });

  test("LINK_ACCESS_DENIED: without the permission S3 is never opened and no role is assumed", async () => {
    const { run, calls, assumed, asked } = setup(undefined, { grants: () => false });
    const ran = await run("list-objects");
    expect(ran.outcome).toMatchObject({ status: "failed", code: "LINK_ACCESS_DENIED" });
    expect(ran.error).toMatchObject({ status: 403, code: "LINK_ACCESS_DENIED" });
    expect(ran.error!.message).toContain("service:link:read");
    expect(calls).toHaveLength(0);
    expect(assumed).toHaveLength(0);
    expect(asked).toEqual([`u-1 service:link:read ${APP_NRN}`]);
    // A link with no NRN to ask at is refused the same way.
    const noNrn = setup({ "lnk-1": baseLink({ entity_nrn: undefined }) });
    expect((await noNrn.run("list-objects")).error).toMatchObject({ code: "LINK_ACCESS_DENIED" });
    expect(noNrn.asked).toEqual([]);
  });

  test("presign-upload: a form for one file of one size at one key, with the link's role session", async () => {
    const { run, calls, asked } = setup({ "lnk-1": baseLink({ attributes: { path_prefix: "uploads" } }) }, { allowWrites: true });
    const ran = await run("presign-upload", { key: "uploads/report.csv", size: 2048, content_type: "text/csv" });
    expect(ran.data).toEqual({ key: "uploads/report.csv", url: "https://link-bucket.s3.example.invalid/", fields: [{ name: "key", value: "uploads/report.csv" }, { name: "Policy", value: "signed-policy" }], expires_at: "2026-01-01T00:05:00.000Z" });
    // An upload changes the link's bucket: the permission that changes the link, and the key checked free first.
    expect(asked).toEqual([`u-1 service:link:write ${APP_NRN}`]);
    expect(calls.map((call) => [call.op, call.arg])).toEqual([
      ["exists", "uploads/report.csv"],
      ["presignUpload", ["uploads/report.csv", 2048, "text/csv"]],
    ]);
    expect(calls[1]!.target).toMatchObject({ bucket: "link-bucket", region: "sa-east-1", credentials: SESSION });
    // The content type is optional; a zero-byte file is a file.
    expect((await run("presign-upload", { key: "uploads/empty", size: 0 })).error).toBeUndefined();
    expect(calls.at(-1)).toMatchObject({ op: "presignUpload", arg: ["uploads/empty", 0, undefined] });
  });

  test("presign-upload is refused: writes off, a read link, outside the prefix, without the permission", async () => {
    const upload = (env: ReturnType<typeof setup>, input: Record<string, unknown> = {}) => env.run("presign-upload", { key: "a.txt", size: 1, ...input });
    const off = setup();
    expect((await upload(off)).error).toMatchObject({ status: 405, code: "WRITES_DISABLED" });
    const readOnly = setup({ "lnk-1": baseLink({ attributes: { access_level: "read" } }) }, { allowWrites: true });
    expect((await upload(readOnly)).error).toMatchObject({ status: 403, code: "WRITE_NOT_ALLOWED" });
    const prefixed = setup({ "lnk-1": baseLink({ attributes: { path_prefix: "uploads/" } }) }, { allowWrites: true });
    expect((await upload(prefixed, { key: "other/a.txt" })).error).toMatchObject({ status: 403, code: "OUTSIDE_PREFIX" });
    const reader = setup(undefined, { allowWrites: true, grants: (_user, action) => action === "service:link:read" });
    expect((await upload(reader)).error).toMatchObject({ status: 403, code: "LINK_ACCESS_DENIED" });
    for (const refused of [off, readOnly, prefixed, reader]) {
      expect(refused.calls).toHaveLength(0);
      expect(refused.assumed).toHaveLength(0);
    }
    // WRITES_DISABLED before anyone's permission is asked.
    expect(off.asked).toEqual([]);
    // A write-only link uploads: it needs no read.
    expect((await upload(setup({ "lnk-1": baseLink({ attributes: { access_level: "write" } }) }, { allowWrites: true }))).error).toBeUndefined();
  });

  test("presign-upload: UPLOAD_TOO_LARGE before the permission is asked; OBJECT_EXISTS instead of replacing a file", async () => {
    const small = setup(undefined, { allowWrites: true, uploadMaxBytes: 10 });
    expect((await small.run("presign-upload", { key: "a.txt", size: 11 })).error).toMatchObject({ status: 413, code: "UPLOAD_TOO_LARGE" });
    expect(small.asked).toEqual([]);
    expect((await small.run("presign-upload", { key: "a.txt", size: 10 })).error).toBeUndefined();
    // The default ceiling is 100 MiB.
    const byDefault = setup(undefined, { allowWrites: true });
    expect((await byDefault.run("presign-upload", { key: "a.txt", size: 104_857_600 })).error).toBeUndefined();
    expect((await byDefault.run("presign-upload", { key: "b.txt", size: 104_857_601 })).error!.code).toBe("UPLOAD_TOO_LARGE");
    const taken = setup(undefined, { allowWrites: true, existing: ["docs/a.txt"] });
    expect((await taken.run("presign-upload", { key: "docs/a.txt", size: 1 })).error).toMatchObject({ status: 409, code: "OBJECT_EXISTS" });
    expect(taken.calls.map((call) => call.op)).toEqual(["exists"]);
  });

  test("a permission check that cannot be made fails the action and opens nothing", async () => {
    const { run, calls, assumed } = setup(undefined, {
      grants: () => {
        throw new PlatformError("/authz answered HTTP 503");
      },
    });
    const ran = await run("list-objects");
    expect(ran.outcome).toMatchObject({ status: "failed", code: "PERMISSION_CHECK_FAILED" });
    expect(ran.error).toMatchObject({ status: 502, code: "PERMISSION_CHECK_FAILED" });
    expect(calls).toHaveLength(0);
    expect(assumed).toHaveLength(0);
  });

  test("LINK_ROLE_MISSING: the link records no role; nothing is assumed and the application's keys are not used", async () => {
    for (const role_arn of [undefined, null, ""]) {
      const { run, calls, assumed } = setup({ "lnk-1": baseLink({ attributes: { role_arn, iam_role_name: undefined, aws_secret_access_key: SECRET } }) });
      const ran = await run("list-objects");
      expect(ran.error).toMatchObject({ status: 409, code: "LINK_ROLE_MISSING" });
      expect(ran.error!.message).toContain("not configured for link lnk-1");
      expect(ran.error!.message).toContain("next update");
      expect(calls).toHaveLength(0);
      expect(assumed).toHaveLength(0);
      expect(JSON.stringify(ran.action)).not.toContain(SECRET);
    }
  });

  test("NOT_A_BUCKET and NO_BUCKET come from the link's service", async () => {
    expect((await setup({ "lnk-1": baseLink({ service_id: "svc-db" }) }).run("list-objects")).error).toMatchObject({ status: 400, code: "NOT_A_BUCKET" });
    expect((await setup({ "lnk-1": baseLink({ service_id: "svc-pending" }) }).run("list-objects")).error).toMatchObject({ status: 409, code: "NO_BUCKET" });
  });

  test("NO_BUCKET_REGION: a bucket whose service has no region is refused before any role or S3 call, never browsed in the worker's own region", async () => {
    const { run, calls, assumed } = setup({ "lnk-1": baseLink({ service_id: "svc-regionless" }) }, { allowWrites: true });
    for (const action of ["list-objects", "presign-download", "presign-upload"] as const) {
      const ran = await run(action, action === "list-objects" ? {} : action === "presign-upload" ? { key: "a.txt", size: 1 } : { key: "a.txt" });
      expect(ran.error, action).toMatchObject({ status: 409, code: "NO_BUCKET_REGION" });
    }
    expect(calls).toHaveLength(0);
    expect(assumed).toHaveLength(0);
  });

  test("the bucket never comes from the notification: its service, bucket and region are not read", async () => {
    const { run, calls } = setup();
    const notification = { service: { id: "svc-other", attributes: { bucket_name: "other-bucket", bucket_region: "us-east-1" } }, link: { id: "lnk-1", attributes: { path_prefix: "", access_level: "read-write" } } };
    const ran = await run("list-objects", {}, { notification });
    expect(ran.data).toMatchObject({ bucket: "link-bucket", region: "sa-east-1" });
    expect(calls.at(-1)!.target).toMatchObject({ bucket: "link-bucket", region: "sa-east-1" });
    // Nor the parameters: they are the stored action's.
    const other = setup();
    const id = other.create("list-objects", { prefix: "docs/" });
    const outcome = await other.handler({ id, specification: { slug: "list-objects" }, link: { id: "lnk-1" }, parameters: { prefix: "other/", reply_key: CLIENT.replyKey } });
    expect(outcome.status).toBe("success");
    expect(other.calls.at(-1)!.arg).toBe("docs/");
  });

  test("path_prefix: an empty list prefix lists at it; anything outside is OUTSIDE_PREFIX", async () => {
    const { run, calls } = setup({ "lnk-1": baseLink({ attributes: { path_prefix: "uploads" } }) });
    expect((await run("list-objects")).data!.prefix).toBe("uploads/");
    expect(calls.at(-1)?.arg).toBe("uploads/");
    expect((await run("list-objects", { prefix: "uploads/2026/" })).data!.prefix).toBe("uploads/2026/");
    // A search with no folder searches the link's own, and never above it.
    expect((await run("search-objects", { query: "a" })).data!.prefix).toBe("uploads/");
    expect(calls.at(-1)).toMatchObject({ op: "search", arg: ["uploads/", "a", undefined, 200] });
    expect((await run("presign-download", { key: "uploads/a.txt" })).data).toMatchObject({ key: "uploads/a.txt" });
    const before = calls.length;
    for (const [slug, input] of [
      ["list-objects", { prefix: "upload" }],
      ["list-objects", { prefix: "uploads" }],
      ["list-objects", { prefix: "other/" }],
      // A sibling that only starts with the same text, as the link's IAM policy reads it too (permissions/locals.tf).
      ["list-objects", { prefix: "uploads-b/" }],
      ["search-objects", { prefix: "other/", query: "a" }],
      ["search-objects", { prefix: "upload", query: "a" }],
      ["head-object", { key: "other/a.txt" }],
      ["presign-download", { key: "uploadsX/a.txt", disposition: "inline" }],
      ["presign-download", { key: "a.txt" }],
    ] as const) {
      expect((await run(slug, input)).error).toMatchObject({ status: 403, code: "OUTSIDE_PREFIX" });
    }
    expect(calls.length).toBe(before);
  });

  test("normalisePathPrefix", () => {
    expect(normalisePathPrefix("")).toBe("");
    expect(normalisePathPrefix(undefined)).toBe("");
    expect(normalisePathPrefix("a")).toBe("a/");
    expect(normalisePathPrefix("a/")).toBe("a/");
  });

  test("WRITE_NOT_ALLOWED on a read link; read-write and write may upload; reads are fine on a read link", async () => {
    const readOnly = setup({ "lnk-1": baseLink({ attributes: { access_level: "read" } }) }, { allowWrites: true });
    expect((await readOnly.run("presign-upload", { key: "a.txt", size: 1 })).error).toMatchObject({ status: 403, code: "WRITE_NOT_ALLOWED" });
    expect(readOnly.calls).toHaveLength(0);
    const missing = setup({ "lnk-1": baseLink({ attributes: { access_level: undefined } }) }, { allowWrites: true });
    expect((await missing.run("presign-upload", { key: "a.txt", size: 1 })).error).toMatchObject({ code: "WRITE_NOT_ALLOWED" });
    for (const level of ["write", "read-write"]) {
      expect((await setup({ "lnk-1": baseLink({ attributes: { access_level: level } }) }, { allowWrites: true }).run("presign-upload", { key: "a.txt", size: 1 })).data!.key).toBe("a.txt");
    }
    expect((await readOnly.run("head-object", { key: "a.txt" })).data!.key).toBe("a.txt");
  });

  test("search-objects searches the folder with the link's session, from where the last call stopped", async () => {
    const { run, calls } = setup();
    const found = await run("search-objects", { prefix: "docs/", query: "Match", token: "docs/a/b.txt", limit: 20 });
    expect(found.data).toMatchObject({ prefix: "docs/", query: "Match", objects: [{ key: "docs/deep/match.txt", name: "match.txt" }], scanned: 3, next_token: null, truncated: false });
    expect(calls.at(-1)).toMatchObject({ op: "search", target: { bucket: "link-bucket" }, arg: ["docs/", "Match", "docs/a/b.txt", 20] });
  });

  test("presign-download passes the disposition to the store: attachment unless inline is asked for", async () => {
    const { run, calls } = setup();
    await run("presign-download", { key: "a.txt" });
    expect(calls.at(-1)).toMatchObject({ op: "presign", arg: ["a.txt", "attachment"] });
    await run("presign-download", { key: "a.txt", disposition: "inline" });
    expect(calls.at(-1)).toMatchObject({ op: "presign", arg: ["a.txt", "inline"] });
    const bad = await run("presign-download", { key: "a.txt", disposition: "download" });
    expect(bad.outcome).toMatchObject({ status: "failed", code: "BAD_REQUEST" });
    expect(bad.action.results).toEqual({ error: { code: "BAD_REQUEST" } });
  });
});

describe("the link's role", () => {
  const roleSetup = (links: Record<string, Link> = { [ROLE_LINK_ID]: roleLink() }, options: Parameters<typeof setup>[1] = {}) => setup(links, options);

  test("opens S3 with a session of the role rebuilt from the link id, named after the action; no secret is read", async () => {
    const { run, seen, calls, assumed } = roleSetup();
    const ran = await run("list-objects", { prefix: "docs/" }, { linkId: ROLE_LINK_ID });
    expect(ran.data).toMatchObject({ bucket: "link-bucket", region: "sa-east-1", prefix: "docs/" });
    expect(assumed).toEqual([{ roleArn: ROLE_ARN, sessionName: `s3-browser-${ran.id}`, durationSeconds: 900, region: "sa-east-1" }]);
    expect(calls.at(-1)).toMatchObject({ op: "list", target: { bucket: "link-bucket", region: "sa-east-1", credentials: SESSION }, arg: "docs/" });
    // Without an expiration from STS, the session is taken to end 900 s after it was asked for.
    const expiration = calls.at(-1)!.target.credentials!.expiration!.getTime();
    expect(expiration).toBeGreaterThan(Date.now() + 890_000);
    expect(expiration).toBeLessThanOrEqual(Date.now() + 900_000);
    expect(seen.filter((entry) => entry.startsWith("link ") || entry.startsWith("service "))).toEqual([`link ${ROLE_LINK_ID}`, "service svc-bucket"]);
  });

  test("the partition is configurable", async () => {
    const link = roleLink({ attributes: { role_arn: `arn:aws-cn:iam::${ROLE_ACCOUNT}:role/np-s3-0a1b2c3d4e5f6789` } });
    const { run, assumed } = roleSetup({ [ROLE_LINK_ID]: link }, { linkRole: { accountId: ROLE_ACCOUNT, partition: "aws-cn" } });
    expect((await run("head-object", { key: "a.txt" }, { linkId: ROLE_LINK_ID })).data!.key).toBe("a.txt");
    expect(assumed[0]!.roleArn).toBe(`arn:aws-cn:iam::${ROLE_ACCOUNT}:role/np-s3-0a1b2c3d4e5f6789`);
  });

  test("LINK_ROLE_MISMATCH: the link's role_arn is never assumed when it is not the rebuilt one", async () => {
    for (const role_arn of ["arn:aws:iam::999999999999:role/np-s3-0a1b2c3d4e5f6789", `arn:aws:iam::${ROLE_ACCOUNT}:role/admin`, `${ROLE_ARN}x`]) {
      const { run, calls, assumed } = roleSetup({ [ROLE_LINK_ID]: roleLink({ attributes: { role_arn } }) });
      expect((await run("list-objects", {}, { linkId: ROLE_LINK_ID })).error).toMatchObject({ status: 403, code: "LINK_ROLE_MISMATCH" });
      expect(assumed).toHaveLength(0);
      expect(calls).toHaveLength(0);
    }
  });

  test("LINK_ROLE_NOT_CONFIGURED: an account that is set but invalid, or an invalid partition, fails the action", async () => {
    for (const linkRole of [{ accountId: "12345" }, { accountId: "1234567890123" }, { accountId: "12345678901a" }, { accountId: ROLE_ACCOUNT, partition: "x:arn" }]) {
      const { run, calls, assumed } = roleSetup(undefined, { linkRole });
      const ran = await run("list-objects", {}, { linkId: ROLE_LINK_ID });
      expect(ran.error).toMatchObject({ status: 409, code: "LINK_ROLE_NOT_CONFIGURED" });
      expect(assumed).toHaveLength(0);
      expect(calls).toHaveLength(0);
    }
  });

  test("LINK_ROLE_DENIED when STS refuses the AssumeRole; other STS failures fail with their name", async () => {
    const denied = roleSetup(undefined, {
      sts: async () => {
        throw Object.assign(new Error(`User: arn:aws:sts::111111111111:assumed-role/worker/x is not authorized to perform: sts:AssumeRole on resource: ${ROLE_ARN}`), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
      },
    });
    const refused = await denied.run("list-objects", {}, { linkId: ROLE_LINK_ID });
    expect(refused.error).toMatchObject({ status: 403, code: "LINK_ROLE_DENIED" });
    expect(refused.error!.message).toContain(ROLE_ARN);
    // STS's own message (the worker's identity) goes to the worker's log only.
    expect(JSON.stringify(refused.opened)).not.toContain("111111111111");
    expect(JSON.stringify(refused.opened)).not.toContain("assumed-role");
    expect(denied.warnings.join("\n")).toContain("assumed-role/worker");
    expect(denied.calls).toHaveLength(0);

    const broken = roleSetup(undefined, {
      sts: async () => {
        throw Object.assign(new Error("Could not load credentials from any providers"), { name: "CredentialsProviderError" });
      },
    });
    expect((await broken.run("list-objects", {}, { linkId: ROLE_LINK_ID })).error).toMatchObject({ status: 500, code: "CredentialsProviderError" });

    // STS answers the worker's own bad credentials with a 403 as well: a broken worker, not a refusal.
    const invalid = roleSetup(undefined, {
      sts: async () => {
        throw Object.assign(new Error("The security token included in the request is invalid."), { name: "InvalidClientTokenId", $metadata: { httpStatusCode: 403 } });
      },
    });
    expect((await invalid.run("list-objects", {}, { linkId: ROLE_LINK_ID })).error).toMatchObject({ status: 500, code: "InvalidClientTokenId" });
  });

  test("no STS failure puts the worker's identity or a session value on the action, sealed or not", async () => {
    const workerArn = "arn:aws:sts::111111111111:assumed-role/s3-browser-worker/i-0abc";
    const failures = [
      Object.assign(new Error(`User: ${workerArn} is not authorized to perform: sts:AssumeRole on resource: ${ROLE_ARN}`), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }),
      Object.assign(new Error(`STS is not activated in sa-east-1 for account 111111111111 (caller ${workerArn}, token ${SESSION.sessionToken})`), { name: "RegionDisabledException", $metadata: { httpStatusCode: 403 } }),
      Object.assign(new Error(`Request ARN ${workerArn} key ${SESSION.accessKeyId} secret ${SESSION.secretAccessKey} expired`), { name: "ExpiredToken" }),
    ];
    for (const failure of failures) {
      const { run, logs } = roleSetup(undefined, {
        sts: async () => {
          throw failure;
        },
      });
      const ran = await run("list-objects", {}, { linkId: ROLE_LINK_ID });
      expect(ran.error!.code).toBe(failure.name === "AccessDenied" ? "LINK_ROLE_DENIED" : failure.name);
      const output = `${JSON.stringify(ran.action)} ${JSON.stringify(ran.opened)} ${JSON.stringify(ran.outcome)} ${logs.join("\n")}`;
      for (const value of ["111111111111", "assumed-role", "s3-browser-worker", ...Object.values(SESSION)]) expect(output).not.toContain(value);
    }
  });

  test("a presigned URL never outlives its session: the real store under the action's session", async () => {
    const asked: number[] = [];
    const presign = (async (_client: unknown, _command: unknown, options?: { expiresIn?: number }) => (asked.push(options?.expiresIn ?? 0), "https://example.invalid/signed")) as never;
    const clientFactory = (() => ({ send: async () => ({}) })) as never;
    const ends = new Date(Date.now() + 120_000);
    const store: ObjectStore = createS3({ downloadTtlSeconds: 3600, clientFactory, presign });
    const { run } = roleSetup(undefined, { store, sts: async () => ({ ...SESSION, expiration: ends }) });
    const ran = await run("presign-download", { key: "a.txt" }, { linkId: ROLE_LINK_ID });
    expect(asked[0]).toBeGreaterThan(110);
    expect(asked[0]).toBeLessThanOrEqual(120);
    expect(new Date(String(ran.data!.expires_at)).getTime()).toBeLessThanOrEqual(ends.getTime() + 1000);
  });

  test("status, service, prefix and write checks apply before any AssumeRole", async () => {
    const cases: Array<[Link, string, Record<string, unknown>, boolean, number, string]> = [
      [roleLink({ service_id: undefined }), "list-objects", {}, false, 409, "LINK_NOT_READY"],
      [roleLink({ service_id: "svc-db" }), "list-objects", {}, false, 400, "NOT_A_BUCKET"],
      [roleLink({ attributes: { path_prefix: "uploads" } }), "head-object", { key: "other/a.txt" }, false, 403, "OUTSIDE_PREFIX"],
      [roleLink({ attributes: { path_prefix: "uploads" } }), "list-objects", { prefix: "other/" }, false, 403, "OUTSIDE_PREFIX"],
      [roleLink({ attributes: { access_level: "read" } }), "presign-upload", { key: "a.txt", size: 1 }, true, 403, "WRITE_NOT_ALLOWED"],
      [roleLink(), "presign-upload", { key: "a.txt", size: 1 }, false, 405, "WRITES_DISABLED"],
    ];
    for (const [link, slug, input, allowWrites, status, code] of cases) {
      const { run, calls, assumed } = roleSetup({ [ROLE_LINK_ID]: link }, { allowWrites });
      expect((await run(slug, input, { linkId: ROLE_LINK_ID })).error).toMatchObject({ status, code });
      expect(assumed).toHaveLength(0);
      expect(calls).toHaveLength(0);
    }
    // Inside the prefix and with a write level, the same link works.
    const { run, calls } = roleSetup({ [ROLE_LINK_ID]: roleLink({ attributes: { path_prefix: "uploads", access_level: "write" } }) }, { allowWrites: true });
    expect((await run("list-objects", {}, { linkId: ROLE_LINK_ID })).data!.prefix).toBe("uploads/");
    expect((await run("presign-upload", { key: "uploads/a.txt", size: 1 }, { linkId: ROLE_LINK_ID })).data!.key).toBe("uploads/a.txt");
    expect(calls.map((call) => call.op)).toEqual(["list", "exists", "presignUpload"]);
  });

  test("the application's key is never used, even when the link carries it", async () => {
    const { run, calls, assumed } = roleSetup({ "lnk-1": baseLink({ attributes: { aws_secret_access_key: SECRET } }) });
    await run("list-objects");
    expect(assumed).toHaveLength(1);
    expect(calls.at(-1)?.target.credentials).toMatchObject(SESSION);
    expect(JSON.stringify(calls)).not.toContain(SECRET);
    expect(JSON.stringify(calls)).not.toContain(KEY_ID);
  });

  test("names: the role as the service derives it, the session in STS's alphabet", () => {
    // scripts/aws/build_permissions_context: np-s3-$(tr -d '-' | cut -c1-16 | tr upper lower)
    expect(linkRoleName("ABCDEF01-2345-6789-abcd-ef0123456789")).toBe("np-s3-abcdef0123456789");
    expect(linkRoleName("12-34")).toBe("np-s3-1234");
    expect(linkRoleArn("ABCDEF01-2345", { accountId: ROLE_ACCOUNT })).toBe(`arn:aws:iam::${ROLE_ACCOUNT}:role/np-s3-abcdef012345`);
    expect(linkRoleArn("x", { accountId: ROLE_ACCOUNT, partition: "aws-us-gov" })).toBe(`arn:aws-us-gov:iam::${ROLE_ACCOUNT}:role/np-s3-x`);
    expect(linkRoleArn("x", {})).toBeUndefined();
    expect(roleSessionName("0b661fa7-b995-4010-9a60-5861ac957ba4")).toBe("s3-browser-0b661fa7-b995-4010-9a60-5861ac957ba4");
    expect(roleSessionName("a b/c:d")).toBe("s3-browser-a-b-c-d");
    const long = roleSessionName("e".repeat(100));
    expect(long).toHaveLength(64);
    expect(long).toMatch(/^[\w+=,.@-]+$/);
  });
});

describe("platform: service-api", () => {
  /** A fetch that records every request and answers by path. */
  function recording(answer: (url: string, init?: RequestInit) => Response = () => new Response("{}", { status: 200 })) {
    const seen: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      seen.push({ method: init?.method ?? "GET", url: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      return answer(String(url), init);
    }) as typeof fetch;
    return { seen, client: createPlatform({ apiUrl: "https://api.test", apiKey: "k", fetchImpl }) };
  }

  test("reads the link with no secrets query, never from cache; 404 is LINK_NOT_FOUND", async () => {
    const { seen, client } = recording((url) => (url.includes("/link/missing") ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(baseLink()), { status: 200 })));
    await client.getLink("lnk-1");
    await client.getLink("lnk-1");
    expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual(["GET https://api.test/link/lnk-1", "GET https://api.test/link/lnk-1"]);
    await expect(client.getLink("missing")).rejects.toMatchObject({ status: 404, code: "LINK_NOT_FOUND" });
  });

  test("reads a link action through its link, never from cache, and PATCHes it there", async () => {
    const { seen, client } = recording((url) => (url.includes("missing") ? new Response("{}", { status: 404 }) : new Response(JSON.stringify({ id: "act-1", status: "pending" }), { status: 200 })));
    await client.getLinkAction("lnk-1", "act-1");
    await client.getLinkAction("lnk-1", "act-1");
    await client.updateLinkAction("lnk-1", "act-1", { status: "in_progress", results: { claim: "c" } });
    expect(seen).toEqual([
      { method: "GET", url: "https://api.test/link/lnk-1/action/act-1" },
      { method: "GET", url: "https://api.test/link/lnk-1/action/act-1" },
      { method: "PATCH", url: "https://api.test/link/lnk-1/action/act-1", body: { status: "in_progress", results: { claim: "c" } } },
    ]);
    await expect(client.getLinkAction("lnk-1", "missing")).rejects.toMatchObject({ status: 404 });
  });

  test("claims a sync action with its status alone, and returns the action service-api answers; a refusal keeps its status", async () => {
    const claimed = { id: "act-1", status: "in_progress", parameters: { prefix: "docs/" }, results: { execution_input: { reply_key: CLIENT.replyKey } } };
    const { seen, client } = recording((url) => new Response(url.includes("taken") ? "{}" : url.includes("unreadable") ? "" : JSON.stringify(claimed), { status: url.includes("taken") ? 409 : 200 }));
    expect(await client.claimSyncAction("lnk-1", "act-1")).toEqual(claimed as never);
    expect(seen).toEqual([{ method: "PATCH", url: "https://api.test/link/lnk-1/action/act-1", body: { status: "in_progress" } }]);
    // An answer that cannot be read is a failure: the caller reads the action to know whether it was claimed.
    await expect(client.claimSyncAction("lnk-1", "unreadable")).rejects.toThrow();
    await expect(client.claimSyncAction("lnk-1", "taken")).rejects.toMatchObject({ status: 409 });
  });

  test("a refused PATCH does not quote service-api's answer, which can echo the results", async () => {
    const { client } = recording(() => new Response(JSON.stringify({ message: "results.sealed.ct is invalid: secret-looking-value" }), { status: 400 }));
    const error = await client.updateLinkAction("lnk-1", "act-1", { status: "success", results: { sealed: {} } }).catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(PlatformError);
    expect((error as Error).message).toContain("HTTP 400");
    expect((error as Error).message).not.toContain("secret-looking-value");
  });

  test("the action specifications of a link specification are cached, unless asked fresh", async () => {
    const { seen, client } = recording(() => new Response(JSON.stringify({ results: [{ id: "as-list", slug: "list-objects" }] }), { status: 200 }));
    expect(await client.listLinkActionSpecifications("ls-connect")).toEqual([{ id: "as-list", slug: "list-objects" }]);
    await client.listLinkActionSpecifications("ls-connect");
    await client.listLinkActionSpecifications("ls-connect", { fresh: true });
    await client.listLinkActionSpecifications("ls-connect");
    expect(seen.map((entry) => entry.url)).toEqual(["https://api.test/link_specification/ls-connect/action_specification?limit=100", "https://api.test/link_specification/ls-connect/action_specification?limit=100"]);
  });

  test("asks authz whether a user holds an action at an NRN, never from cache; only an explicit true is a yes", async () => {
    const answers: unknown[] = [{ granted: true }, { granted: false }, { granted: "true" }, {}];
    const { seen, client } = recording((url) => (url.includes("user_id=down") ? new Response("{}", { status: 503 }) : new Response(JSON.stringify(answers.shift()), { status: 200 })));
    const ask = () => client.isActionGranted("42", "service:link:read", `${APP_NRN}:scope=9`);
    expect([await ask(), await ask(), await ask(), await ask()]).toEqual([true, false, false, false]);
    const url = "https://api.test/authz?nrn=organization%3D1%3Aaccount%3D2%3Anamespace%3D3%3Aapplication%3D4%3Ascope%3D9&action=service%3Alink%3Aread&user_id=42";
    expect(seen.map((entry) => entry.url)).toEqual([url, url, url, url]);
    await expect(client.isActionGranted("down", "service:link:read", APP_NRN)).rejects.toBeInstanceOf(PlatformError);
  });
});
