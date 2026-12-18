import { describe, expect, test } from "bun:test";
import { SEARCH_BUDGET_MAX_MS, SettingError, browserSettingsOf } from "../src/settings";

/** The permissions the worker checked before they could be set: reads need service:link:read, the upload and the deletes service:link:write. */
const TODAY = { read: "service:link:read", write: "service:link:write", delete: "service:link:write" };

describe("the S3 browser's numeric settings", () => {
  test("unset or blank: the defaults, and no upload cap of its own (the handler's default applies)", () => {
    for (const env of [{}, { S3_BROWSER_UPLOAD_MAX_BYTES: "", S3_BROWSER_DOWNLOAD_TTL_SECONDS: "  " }]) {
      expect(browserSettingsOf(env)).toEqual({ downloadTtlSeconds: 300, viewTtlSeconds: 60, uploadTtlSeconds: 300, searchBudgetMs: 8000, uploadMaxBytes: undefined, permissions: TODAY });
    }
  });

  test("positive whole numbers are taken as given", () => {
    const env = { S3_BROWSER_DOWNLOAD_TTL_SECONDS: "120", S3_BROWSER_VIEW_TTL_SECONDS: "30", S3_BROWSER_UPLOAD_TTL_SECONDS: " 600 ", S3_BROWSER_SEARCH_BUDGET_MS: "2000", S3_BROWSER_UPLOAD_MAX_BYTES: "1048576" };
    expect(browserSettingsOf(env)).toEqual({ downloadTtlSeconds: 120, viewTtlSeconds: 30, uploadTtlSeconds: 600, searchBudgetMs: 2000, uploadMaxBytes: 1048576, permissions: TODAY });
  });

  test("anything else is refused, naming the setting and the value", () => {
    const names = ["S3_BROWSER_DOWNLOAD_TTL_SECONDS", "S3_BROWSER_VIEW_TTL_SECONDS", "S3_BROWSER_UPLOAD_TTL_SECONDS", "S3_BROWSER_SEARCH_BUDGET_MS", "S3_BROWSER_UPLOAD_MAX_BYTES"];
    for (const name of names) {
      for (const value of ["100MB", "5m", "0", "-1", "1.5", "1e6", "0x10", "Infinity", "NaN", "99999999999999999999"]) {
        const error = (() => {
          try {
            browserSettingsOf({ [name]: value });
          } catch (caught) {
            return caught;
          }
        })();
        expect(error).toBeInstanceOf(SettingError);
        expect((error as Error).message).toContain(name);
        expect((error as Error).message).toContain(JSON.stringify(value));
      }
    }
  });

  test("a presign lifetime is at most a week, S3's limit for a presigned URL: longer is refused at startup", () => {
    const week = { S3_BROWSER_DOWNLOAD_TTL_SECONDS: "604800", S3_BROWSER_VIEW_TTL_SECONDS: "604800", S3_BROWSER_UPLOAD_TTL_SECONDS: "604800" };
    expect(browserSettingsOf(week)).toMatchObject({ downloadTtlSeconds: 604800, viewTtlSeconds: 604800, uploadTtlSeconds: 604800 });
    for (const name of Object.keys(week)) {
      expect(() => browserSettingsOf({ [name]: "604801" })).toThrow(new SettingError(`${name} must be at most 604800 seconds, not 604801`));
    }
    // Not a presign lifetime: no such limit.
    expect(browserSettingsOf({ S3_BROWSER_UPLOAD_MAX_BYTES: "999999999" })).toMatchObject({ uploadMaxBytes: 999999999 });
  });

  test("the search budget is at most 10 s, half of what service-api waits for search-objects: longer is refused at startup", () => {
    for (const value of ["10001", "20000", "60000"]) {
      expect(() => browserSettingsOf({ S3_BROWSER_SEARCH_BUDGET_MS: value })).toThrow(new SettingError(`S3_BROWSER_SEARCH_BUDGET_MS must be at most 10000 milliseconds, not ${value}`));
    }
    expect(browserSettingsOf({ S3_BROWSER_SEARCH_BUDGET_MS: "10000" }).searchBudgetMs).toBe(10000);
    expect(SEARCH_BUDGET_MAX_MS).toBe(10000);
  });

  test("the worker does not start with a setting that does not parse, and says which", async () => {
    const child = Bun.spawn(["bun", "src/index.ts", "--describe"], { cwd: `${import.meta.dir}/..`, env: { ...process.env, NODE_OPTIONS: "", S3_BROWSER_UPLOAD_MAX_BYTES: "100MB" }, stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code).toBe(1);
    expect(stderr).toContain('[s3-browser] not starting: S3_BROWSER_UPLOAD_MAX_BYTES must be a positive whole number of bytes, not "100MB"');
  });
});

describe("the permission each kind of action needs (S3_BROWSER_PERMISSION_*)", () => {
  const NAMES = ["S3_BROWSER_PERMISSION_READ", "S3_BROWSER_PERMISSION_WRITE", "S3_BROWSER_PERMISSION_DELETE"];

  test("unset: today's, and delete is the write permission", () => {
    expect(browserSettingsOf({}).permissions).toEqual(TODAY);
  });

  test("a permission name is taken as given, each on its own; the delete one can differ from the write one", () => {
    expect(browserSettingsOf({ S3_BROWSER_PERMISSION_DELETE: "example:objects:delete" }).permissions).toEqual({ ...TODAY, delete: "example:objects:delete" });
    const env = { S3_BROWSER_PERMISSION_READ: "example:objects:read", S3_BROWSER_PERMISSION_WRITE: " example:objects:write ", S3_BROWSER_PERMISSION_DELETE: "example_2:objects-x:delete" };
    expect(browserSettingsOf(env).permissions).toEqual({ read: "example:objects:read", write: "example:objects:write", delete: "example_2:objects-x:delete" });
    expect(browserSettingsOf({ S3_BROWSER_PERMISSION_READ: "a".repeat(60) }).permissions.read).toBe("a".repeat(60));
  });

  test("blank, or anything that is not a permission name, is refused, naming the setting and the value", () => {
    const values = ["", "   ", "Service:Link:Read", "service link read", "service::read", ":read", "read:", "service:link:*", "service/link/read", "sérvice:read", "a".repeat(61)];
    for (const name of NAMES) {
      for (const value of values) {
        const error = (() => {
          try {
            browserSettingsOf({ [name]: value });
          } catch (caught) {
            return caught;
          }
        })();
        expect([name, value, error]).toEqual([name, value, expect.any(SettingError)]);
        expect((error as Error).message).toStartWith(`${name} must be a permission name`);
        expect((error as Error).message).toContain(JSON.stringify(value));
      }
    }
  });

  test("the worker does not start with a permission that is not valid, and says which", async () => {
    const child = Bun.spawn(["bun", "src/index.ts", "--describe"], { cwd: `${import.meta.dir}/..`, env: { ...process.env, NODE_OPTIONS: "", S3_BROWSER_PERMISSION_DELETE: " " }, stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code).toBe(1);
    expect(stderr).toContain('[s3-browser] not starting: S3_BROWSER_PERMISSION_DELETE must be a permission name');
    expect(stderr).toContain('not " "');
  });
});
