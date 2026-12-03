import { describe, expect, test } from "bun:test";
import { Readable } from "node:stream";
import { DeleteObjectCommand, DeleteObjectsCommand, ListObjectsV2Command, type S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { createS3, defaultClientFactory, type StoreError, type Target } from "../src/s3";
import { KEY_ID, SECRET, SESSION } from "./support";

// The S3 store: always the credentials a target carries (a session of the link's role), a fresh
// client per request, presigned links and forms capped at the session's end.

const KEYS = { accessKeyId: KEY_ID, secretAccessKey: SECRET };

/** A fake S3 client: records the config it was built with and answers what it is sent. */
function fakeClients(answer: (command: unknown) => unknown = () => ({})) {
  const built: Array<{ config: S3ClientConfig; client: S3Client }> = [];
  const sent: unknown[] = [];
  const factory = (config: S3ClientConfig) => {
    const client = { send: async (command: unknown) => (sent.push(command), answer(command)) } as unknown as S3Client;
    built.push({ config, client });
    return client;
  };
  return { factory, built, sent };
}

describe("S3 store", () => {
  test("every request gets a fresh client with the target's credentials; none is cached", async () => {
    const { factory, built, sent } = fakeClients(() => ({ Contents: [] }));
    const s3 = createS3({ clientFactory: factory });
    const linkA = { accessKeyId: "AKIA_A", secretAccessKey: "secret-a" };
    const linkB = { accessKeyId: "AKIA_B", secretAccessKey: "secret-b" };
    const calls: Target[] = [
      { bucket: "b", region: "us-east-1", credentials: linkA },
      { bucket: "b", region: "us-east-1", credentials: linkA },
      { bucket: "b", region: "us-east-1", credentials: linkB },
      { bucket: "b", region: "eu-west-1", credentials: linkA },
    ];
    for (const target of calls) await s3.list(target, "");
    expect(built.map((entry) => [entry.config.region, (entry.config.credentials as { accessKeyId?: string } | undefined)?.accessKeyId ?? null])).toEqual([
      ["us-east-1", "AKIA_A"],
      ["us-east-1", "AKIA_A"],
      ["us-east-1", "AKIA_B"],
      ["eu-west-1", "AKIA_A"],
    ]);
    expect(sent).toHaveLength(4);
    expect(new Set(built.map((entry) => entry.client)).size).toBe(4);
  });

  test("a target without credentials is refused before any client: S3 never opens with the worker's identity", async () => {
    const { factory, built } = fakeClients(() => ({ Contents: [] }));
    const s3 = createS3({ clientFactory: factory });
    for (const credentials of [undefined, { accessKeyId: "", secretAccessKey: "x" }, { accessKeyId: "AKIA_A", secretAccessKey: "" }]) {
      const error = await s3.list({ bucket: "b", credentials } as unknown as Target, "").catch((e) => e);
      expect(error).toMatchObject({ status: 500, code: "NO_CREDENTIALS" });
    }
    expect(built).toHaveLength(0);
  });

  test("a target without a region is refused before any client: the bucket's region never comes from the worker's environment", async () => {
    const { factory, built } = fakeClients(() => ({ Contents: [] }));
    const s3 = createS3({ clientFactory: factory });
    for (const region of [undefined, ""]) {
      const error = await s3.list({ bucket: "b", region, credentials: KEYS } as unknown as Target, "").catch((e) => e);
      expect(error).toMatchObject({ status: 500, code: "NO_REGION" });
      const upload = await s3.presignUpload({ bucket: "b", region, credentials: KEYS } as unknown as Target, "a", 1).catch((e) => e);
      expect(upload).toMatchObject({ status: 500, code: "NO_REGION" });
    }
    expect(built).toHaveLength(0);
  });

  test("every client pins S3's own endpoint: no dual-stack, FIPS, path-style, accelerate or endpoint URL from the environment", async () => {
    const { factory, built } = fakeClients(() => ({ Contents: [] }));
    await createS3({ clientFactory: factory }).list({ bucket: "b", region: "sa-east-1", credentials: KEYS }, "");
    expect(built[0]!.config).toMatchObject({ region: "sa-east-1", useDualstackEndpoint: false, useFipsEndpoint: false, forcePathStyle: false, useAccelerateEndpoint: false, ignoreConfiguredEndpointUrls: true });
  });

  test("the real signer keeps the bucket's own address whatever the environment says", async () => {
    // Each of these moves the SDK's host without a line of code: dual-stack, FIPS, or any endpoint at all.
    const moves: Array<Record<string, string>> = [
      { AWS_USE_DUALSTACK_ENDPOINT: "true" },
      { AWS_USE_FIPS_ENDPOINT: "true" },
      { AWS_ENDPOINT_URL: "https://elsewhere.example" },
      { AWS_ENDPOINT_URL_S3: "https://elsewhere.example" },
    ];
    const target = { bucket: "link-bucket", region: "sa-east-1", credentials: KEYS };
    for (const moved of moves) {
      const before = Object.fromEntries(Object.keys(moved).map((name) => [name, process.env[name]]));
      Object.assign(process.env, moved);
      try {
        const s3 = createS3({ now: () => Date.now() });
        expect((await s3.presignUpload(target, "docs/a.csv", 1)).url, JSON.stringify(moved)).toBe("https://link-bucket.s3.sa-east-1.amazonaws.com/");
        const download = new URL((await s3.presign(target, "docs/a b.csv")).url);
        expect(`${download.origin}${download.pathname}`, JSON.stringify(moved)).toBe("https://link-bucket.s3.sa-east-1.amazonaws.com/docs/a%20b.csv");
      } finally {
        for (const [name, value] of Object.entries(before)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    }
  });

  test("a role session's token reaches the client and is redacted from S3 errors", async () => {
    const { factory, built } = fakeClients(() => {
      throw Object.assign(new Error(`denied for token ${SESSION.sessionToken}`), { name: "AccessDenied" });
    });
    const s3 = createS3({ clientFactory: factory });
    const error = await s3.list({ bucket: "b", region: "us-east-1", credentials: SESSION }, "").catch((e) => e);
    expect(built[0]!.config.credentials).toEqual(SESSION);
    expect(error.message).not.toContain(SESSION.sessionToken);
    expect(error.message).toContain("[redacted]");
  });

  test("the real client factory keeps static credentials instead of the default chain", async () => {
    const client = defaultClientFactory({ region: "us-east-1", credentials: { accessKeyId: "AKIA_STATIC", secretAccessKey: "static-secret" } });
    const credentials = await (client.config.credentials as () => Promise<{ accessKeyId: string; secretAccessKey: string }>)();
    expect(credentials).toMatchObject({ accessKeyId: "AKIA_STATIC", secretAccessKey: "static-secret" });
  });

  test("S3 errors quoting the keys are redacted", async () => {
    const { factory } = fakeClients((command) => {
      if (command instanceof ListObjectsV2Command) throw Object.assign(new Error(`denied for ${KEY_ID} signed with ${SECRET}`), { name: "AccessDenied" });
      return {};
    });
    const s3 = createS3({ clientFactory: factory });
    const error = await s3.list({ bucket: "b", region: "us-east-1", credentials: { accessKeyId: KEY_ID, secretAccessKey: SECRET } }, "").catch((e) => e);
    expect(error.status).toBe(403);
    expect(error.message).not.toContain(KEY_ID);
    expect(error.message).not.toContain(SECRET);
    expect(error.message).toContain("[redacted]");
  });
});

describe("S3 store, uploads", () => {
  test("exists asks for the key as a prefix and answers only for the exact key", async () => {
    const answers = [{ Contents: [{ Key: "docs/a.txt" }] }, { Contents: [{ Key: "docs/a.txt.bak" }] }, {}];
    const { factory, sent } = fakeClients(() => answers.shift());
    const s3 = createS3({ clientFactory: factory });
    const target = { bucket: "b", region: "us-east-1", credentials: KEYS };
    expect([await s3.exists(target, "docs/a.txt"), await s3.exists(target, "docs/a.txt"), await s3.exists(target, "docs/a.txt")]).toEqual([true, false, false]);
    expect(sent[0]).toBeInstanceOf(ListObjectsV2Command);
    expect((sent[0] as ListObjectsV2Command).input).toEqual({ Bucket: "b", Prefix: "docs/a.txt", MaxKeys: 1 });
  });

  test("presignUpload signs a form for that key and that size, valid five minutes", async () => {
    const asked: unknown[] = [];
    const presignPost = (async (_client: unknown, options: unknown) => (asked.push(options), { url: "https://b.s3.amazonaws.com/", fields: { key: "docs/a.csv", Policy: "p" } })) as never;
    const s3 = createS3({ clientFactory: fakeClients().factory, presignPost, now: () => Date.parse("2026-01-01T00:00:00.000Z") });
    expect(await s3.presignUpload({ bucket: "b", region: "us-east-1", credentials: KEYS }, "docs/a.csv", 2048, "text/csv")).toEqual({ key: "docs/a.csv", url: "https://b.s3.amazonaws.com/", fields: [{ name: "key", value: "docs/a.csv" }, { name: "Policy", value: "p" }], expires_at: "2026-01-01T00:05:00.000Z" });
    expect(asked[0]).toEqual({ Bucket: "b", Key: "docs/a.csv", Conditions: [["content-length-range", 2048, 2048]], Fields: { "Content-Type": "text/csv" }, Expires: 300 });
    await s3.presignUpload({ bucket: "b", region: "us-east-1", credentials: KEYS }, "docs/b", 0);
    expect(asked[1]).toEqual({ Bucket: "b", Key: "docs/b", Conditions: [["content-length-range", 0, 0]], Expires: 300 });
  });

  test("an upload form never outlives its session", async () => {
    let requested = 0;
    const presignPost = (async (_client: unknown, options: { Expires?: number }) => ((requested = options.Expires ?? 0), { url: "https://b.s3.amazonaws.com/", fields: {} })) as never;
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const s3 = createS3({ clientFactory: fakeClients().factory, presignPost, uploadTtlSeconds: 600, now: () => now });
    const upload = await s3.presignUpload({ bucket: "b", region: "us-east-1", credentials: { ...SESSION, expiration: new Date(now + 120_000) } }, "a", 1);
    expect(requested).toBe(120);
    expect(upload.expires_at).toBe("2026-01-01T00:02:00.000Z");
    await s3.presignUpload({ bucket: "b", region: "us-east-1", credentials: KEYS }, "a", 1);
    expect(requested).toBe(600);
  });

  test("the real signer pins the bucket, the key and the size in the policy", async () => {
    const s3 = createS3({ now: () => Date.now() });
    const upload = await s3.presignUpload({ bucket: "link-bucket", region: "us-east-1", credentials: KEYS }, "docs/a.csv", 2048, "text/csv");
    expect(upload.url).toBe("https://link-bucket.s3.us-east-1.amazonaws.com/");
    const fields = Object.fromEntries(upload.fields.map((field) => [field.name, field.value]));
    expect(fields).toMatchObject({ key: "docs/a.csv", bucket: "link-bucket", "Content-Type": "text/csv" });
    expect(Object.keys(fields)).toEqual(expect.arrayContaining(["Policy", "X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-Date", "X-Amz-Signature"]));
    const policy = JSON.parse(Buffer.from(fields.Policy, "base64").toString("utf8")) as { conditions: unknown[] };
    expect(policy.conditions).toEqual(expect.arrayContaining([["content-length-range", 2048, 2048], { bucket: "link-bucket" }, { key: "docs/a.csv" }, { "Content-Type": "text/csv" }]));
    // Nothing in the form is the secret; the key id is, as in a presigned URL.
    expect(JSON.stringify(upload)).not.toContain(SECRET);
  });
});

describe("S3 store, search", () => {
  const TARGET = { bucket: "b", region: "us-east-1", credentials: KEYS };
  const entries = (keys: string[]) => keys.map((Key) => ({ Key, Size: 1, LastModified: new Date("2026-01-01T00:00:00.000Z") }));
  /** S3 answering a listing of `keys`: those after `StartAfter`, `MaxKeys` at a time. */
  const bucketOf = (keys: string[]) => (command: unknown) => {
    const { StartAfter, MaxKeys } = (command as { input: { StartAfter?: string; MaxKeys: number } }).input;
    const rest = keys.filter((key) => !StartAfter || key > StartAfter);
    return { Contents: entries(rest.slice(0, MaxKeys)), IsTruncated: rest.length > MaxKeys };
  };

  test("finds files and folders by name at any depth, whatever the case, and each folder once", async () => {
    const { factory, sent } = fakeClients(bucketOf(["docs/", "docs/Reports/", "docs/Reports/a.csv", "docs/Reports/annual-REPORT.pdf", "docs/reports-old/x.txt", "docs/z/report.txt", "docs/zebra.txt"]));
    const found = await createS3({ clientFactory: factory }).search(TARGET, "docs/", "report");
    expect(found.folders).toEqual([
      { prefix: "docs/Reports/", name: "Reports" },
      { prefix: "docs/reports-old/", name: "reports-old" },
    ]);
    expect(found.objects.map((object) => object.key)).toEqual(["docs/Reports/annual-REPORT.pdf", "docs/z/report.txt"]);
    expect(found.objects[0]).toEqual({ key: "docs/Reports/annual-REPORT.pdf", name: "annual-REPORT.pdf", size: 1, last_modified: "2026-01-01T00:00:00.000Z", storage_class: undefined, etag: undefined });
    expect(found).toMatchObject({ bucket: "b", region: "us-east-1", prefix: "docs/", query: "report", scanned: 7, next_token: null, truncated: false });
    // One listing of every level: no delimiter, a thousand keys at a time.
    expect((sent[0] as { input: unknown }).input).toEqual({ Bucket: "b", Prefix: "docs/", MaxKeys: 1000 });
  });

  test("a folder's name matches the folder, not the files in it", async () => {
    const { factory } = fakeClients(bucketOf(["logs/2026/app.txt", "logs/2026/blog.txt"]));
    const found = await createS3({ clientFactory: factory }).search(TARGET, "", "log");
    expect(found.folders).toEqual([{ prefix: "logs/", name: "logs" }]);
    expect(found.objects.map((object) => object.key)).toEqual(["logs/2026/blog.txt"]);
  });

  test("stops at the limit and goes on right after the last key it looked at", async () => {
    const { factory, sent } = fakeClients(bucketOf(["d/a1", "d/a2", "d/b", "d/sub/a3", "d/sub/a4"]));
    const s3 = createS3({ clientFactory: factory, searchPageSize: 2 });
    const first = await s3.search(TARGET, "d/", "a", undefined, 2);
    expect(first.objects.map((object) => object.key)).toEqual(["d/a1", "d/a2"]);
    expect(first).toMatchObject({ scanned: 2, next_token: "d/a2", truncated: true });
    const second = await s3.search(TARGET, "d/", "a", first.next_token!, 2);
    expect(second.objects.map((object) => object.key)).toEqual(["d/sub/a3", "d/sub/a4"]);
    expect(second).toMatchObject({ scanned: 3, next_token: "d/sub/a4", truncated: true });
    const third = await s3.search(TARGET, "d/", "a", second.next_token!, 2);
    expect(third).toMatchObject({ folders: [], objects: [], scanned: 0, next_token: null, truncated: false });
    expect(sent.map((command) => (command as { input: { StartAfter?: string } }).input.StartAfter)).toEqual([undefined, "d/a2", "d/sub/a3", "d/sub/a4"]);
  });

  test("answers with what it has when its time is up, and says where to go on", async () => {
    let clock = 0;
    const answer = bucketOf(["d/x1", "d/x2", "d/x3", "d/x4"]);
    const { factory, sent } = fakeClients((command) => ((clock += 600), answer(command)));
    const found = await createS3({ clientFactory: factory, searchPageSize: 1, searchBudgetMs: 1000, now: () => clock }).search(TARGET, "d/", "nothing");
    expect(found).toMatchObject({ folders: [], objects: [], scanned: 2, next_token: "d/x2", truncated: true });
    expect(sent).toHaveLength(2);
  });

  test("a folder an earlier call reported is not reported again when the search goes on inside it", async () => {
    const { factory } = fakeClients(bucketOf(["d/logs/a", "d/logs/b", "d/logs/deep/c"]));
    const found = await createS3({ clientFactory: factory }).search(TARGET, "d/", "logs", "d/logs/a");
    expect(found).toMatchObject({ folders: [], objects: [], scanned: 2, truncated: false });
  });

  test("S3 errors of a search quote no key", async () => {
    const { factory } = fakeClients(() => {
      throw Object.assign(new Error(`denied for ${KEYS.accessKeyId} ${KEYS.secretAccessKey}`), { name: "AccessDenied" });
    });
    const failure = await createS3({ clientFactory: factory }).search(TARGET, "d/", "a").catch((error: unknown) => error as StoreError);
    expect(failure).toMatchObject({ status: 403, code: "AccessDenied" });
    expect((failure as StoreError).message).not.toContain(KEYS.secretAccessKey);
  });
});


describe("S3 store, downloads and deletes", () => {
  test("presign: attachment valid 300 seconds by default, inline (plain text) 60, both never past the session", async () => {
    const asked: Array<{ input: Record<string, unknown>; expiresIn?: number }> = [];
    const presign = (async (_client: unknown, command: { input: Record<string, unknown> }, options?: { expiresIn?: number }) => (asked.push({ input: command.input, expiresIn: options?.expiresIn }), "https://example.invalid/signed")) as never;
    const at = Date.parse("2026-01-01T00:00:00.000Z");
    const target = { bucket: "b", region: "us-east-1", credentials: KEYS };
    const s3 = createS3({ clientFactory: fakeClients().factory, presign, now: () => at });

    expect(await s3.presign(target, "docs/a.html", "inline")).toEqual({ key: "docs/a.html", url: "https://example.invalid/signed", expires_at: "2026-01-01T00:01:00.000Z" });
    expect(asked.at(-1)).toEqual({ input: { Bucket: "b", Key: "docs/a.html", ResponseContentDisposition: "inline", ResponseContentType: "text/plain; charset=utf-8" }, expiresIn: 60 });

    // The attachment link: five minutes (it was fifteen) and a filename.
    expect((await s3.presign(target, "docs/a.html")).expires_at).toBe("2026-01-01T00:05:00.000Z");
    expect(asked.at(-1)).toEqual({ input: { Bucket: "b", Key: "docs/a.html", ResponseContentDisposition: 'attachment; filename="a.html"' }, expiresIn: 300 });
    await s3.presign(target, "docs/a.html", "attachment");
    expect(asked.at(-1)!.input).toEqual({ Bucket: "b", Key: "docs/a.html", ResponseContentDisposition: 'attachment; filename="a.html"' });

    // The TTLs are options, and a role session still caps them.
    const custom = createS3({ clientFactory: fakeClients().factory, presign, now: () => at, viewTtlSeconds: 30, downloadTtlSeconds: 3600 });
    await custom.presign(target, "a.txt", "inline");
    expect(asked.at(-1)!.expiresIn).toBe(30);
    await custom.presign(target, "a.txt");
    expect(asked.at(-1)!.expiresIn).toBe(3600);
    const session = { ...target, credentials: { ...target.credentials, expiration: new Date(at + 20_000) } };
    expect((await custom.presign(session, "a.txt", "inline")).expires_at).toBe("2026-01-01T00:00:20.000Z");
    expect(asked.at(-1)!.expiresIn).toBe(20);
    expect((await custom.presign(session, "a.txt")).expires_at).toBe("2026-01-01T00:00:20.000Z");
    expect(asked.at(-1)!.expiresIn).toBe(20);
  });

  test("delete sends one DeleteObject for that key with the target's session; S3 errors are redacted", async () => {
    const { factory, built, sent } = fakeClients();
    const s3 = createS3({ clientFactory: factory });
    await s3.delete({ bucket: "b", region: "sa-east-1", credentials: SESSION }, "uploads/-rf");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(DeleteObjectCommand);
    expect((sent[0] as DeleteObjectCommand).input).toEqual({ Bucket: "b", Key: "uploads/-rf" });
    expect(built[0]!.config).toMatchObject({ region: "sa-east-1", credentials: SESSION });

    const failing = createS3({
      clientFactory: fakeClients(() => {
        throw Object.assign(new Error(`User: arn:aws:sts::1:assumed-role/np-s3-x/s3-browser-act is not authorized (token ${SESSION.sessionToken})`), { name: "AccessDenied" });
      }).factory,
    });
    const error = (await failing.delete({ bucket: "b", region: "us-east-1", credentials: SESSION }, "a").catch((caught: unknown) => caught)) as StoreError;
    expect(error).toMatchObject({ status: 403, code: "AccessDenied" });
    expect(error.message).not.toContain(SESSION.sessionToken);
  });
});

describe("S3 store, folder deletes", () => {
  const target = { bucket: "b", region: "sa-east-1", credentials: SESSION };
  const page = (keys: string[], next?: string) => ({ Contents: keys.map((Key) => ({ Key })), IsTruncated: Boolean(next), NextContinuationToken: next });

  test("listKeys walks every level under the prefix, page by page, with the target's session", async () => {
    const pages: Record<string, unknown> = { first: page(["docs/", "docs/a.txt"], "t1"), t1: page(["docs/2026/b.csv"]) };
    const { factory, built, sent } = fakeClients((command) => pages[(command as ListObjectsV2Command).input.ContinuationToken ?? "first"]);
    const s3 = createS3({ clientFactory: factory });
    expect(await s3.listKeys(target, "docs/", 1000)).toEqual({ keys: ["docs/", "docs/a.txt", "docs/2026/b.csv"], more: false });
    // No delimiter: the subfolders' keys too.
    expect(sent.map((command) => (command as ListObjectsV2Command).input)).toEqual([
      { Bucket: "b", Prefix: "docs/", MaxKeys: 1000, ContinuationToken: undefined },
      { Bucket: "b", Prefix: "docs/", MaxKeys: 999, ContinuationToken: "t1" },
    ]);
    expect(built.every((entry) => (entry.config.credentials as { sessionToken?: string }).sessionToken === SESSION.sessionToken)).toBe(true);
  });

  test("listKeys stops one key past the cap: a large folder is never listed whole", async () => {
    // S3 may answer a page with fewer keys than asked and still more to come.
    const pages: Record<string, unknown> = { first: page(["a/1", "a/2"], "t1"), t1: page(["a/3"], "t2"), t2: page(["a/4", "a/5"], "t3") };
    const { factory, sent } = fakeClients((command) => pages[(command as ListObjectsV2Command).input.ContinuationToken ?? "first"]);
    const s3 = createS3({ clientFactory: factory });
    expect(await s3.listKeys(target, "a/", 3)).toEqual({ keys: ["a/1", "a/2", "a/3"], more: true });
    expect(sent.map((command) => (command as ListObjectsV2Command).input.MaxKeys)).toEqual([4, 2, 1]);
    // Exactly the cap, and nothing after it: not more.
    const exact = createS3({ clientFactory: fakeClients(() => page(["a/1", "a/2", "a/3"])).factory });
    expect(await exact.listKeys(target, "a/", 3)).toEqual({ keys: ["a/1", "a/2", "a/3"], more: false });
  });

  test("deleteKeys sends one quiet DeleteObjects for those keys and answers S3's code for each key it could not delete", async () => {
    const { factory, sent } = fakeClients(() => ({ Errors: [{ Key: "docs/a.txt", Code: "AccessDenied", Message: "Access Denied" }, { Key: "docs/b.txt" }] }));
    const s3 = createS3({ clientFactory: factory });
    expect(await s3.deleteKeys(target, ["docs/", "docs/a.txt", "docs/b.txt"])).toEqual(["AccessDenied", "S3"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(DeleteObjectsCommand);
    expect((sent[0] as DeleteObjectsCommand).input).toEqual({ Bucket: "b", Delete: { Objects: [{ Key: "docs/" }, { Key: "docs/a.txt" }, { Key: "docs/b.txt" }], Quiet: true } });
    expect(await createS3({ clientFactory: fakeClients(() => ({})).factory }).deleteKeys(target, ["docs/a.txt"])).toEqual([]);

    const failing = createS3({
      clientFactory: fakeClients(() => {
        throw Object.assign(new Error(`not authorized (token ${SESSION.sessionToken})`), { name: "AccessDenied" });
      }).factory,
    });
    const error = (await failing.deleteKeys(target, ["a"]).catch((caught: unknown) => caught)) as StoreError;
    expect(error).toMatchObject({ status: 403, code: "AccessDenied" });
    expect(error.message).not.toContain(SESSION.sessionToken);
  });

  test("the real SDK's DeleteObjects carries the checksum S3 requires, quiet, signed for the bucket's own address", async () => {
    const requests: Array<{ method: string; hostname: string; query: Record<string, unknown>; headers: Record<string, string>; body: unknown }> = [];
    const answer = '<?xml version="1.0" encoding="UTF-8"?><DeleteResult><Error><Key>docs/b.txt</Key><Code>AccessDenied</Code><Message>Access Denied</Message></Error></DeleteResult>';
    const requestHandler = { handle: async (request: (typeof requests)[number]) => (requests.push(request), { response: { statusCode: 200, headers: { "content-type": "application/xml" }, body: Readable.from([Buffer.from(answer)]) } }) };
    const s3 = createS3({ clientFactory: (config) => defaultClientFactory({ ...config, requestHandler } as never) });
    expect(await s3.deleteKeys({ bucket: "link-bucket", region: "sa-east-1", credentials: SESSION }, ["docs/a.txt", "docs/b.txt"])).toEqual(["AccessDenied"]);
    const [request] = requests;
    expect([request!.method, request!.hostname, request!.query]).toEqual(["POST", "link-bucket.s3.sa-east-1.amazonaws.com", { delete: "" }]);
    expect(Object.keys(request!.headers).some((name) => name === "content-md5" || name.startsWith("x-amz-checksum-"))).toBe(true);
    expect(String(request!.body)).toContain("<Quiet>true</Quiet>");
  });
});
