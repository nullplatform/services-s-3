import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv from "ajv";
import { ACTION_FIELDS, BROWSER_ACTIONS, EPHEMERAL_ACTIONS, ephemeralFields, parseParameters } from "../src/protocol";
import { CLIENT, baseLink, setup } from "./support";

// The action specifications the service publishes (aws-s3-bucket/specs/links/connect/actions) and
// what the worker accepts and writes must agree: the same parameters, and every report the worker
// makes (merged, as service-api merges them) valid against the results schema.

const DIR = resolve(import.meta.dir, "../../aws-s3-bucket/specs/links/connect/actions");
const specOf = (slug: string) => JSON.parse(readFileSync(resolve(DIR, `${slug}.json.tpl`), "utf8")) as { slug: string; type: string; parallelize: boolean; retryable: boolean; execution?: { mode: string; timeout_ms?: number }; parameters: { schema: Record<string, unknown> }; results: { schema: Record<string, unknown>; values?: Record<string, unknown> } };
const ajv = new Ajv({ strict: false, allErrors: true });

const PARAMETERS: Record<string, Record<string, unknown>> = {
  "list-objects": { prefix: "docs/", limit: 10 },
  "search-objects": { prefix: "docs/", query: "report" },
  "head-object": { key: "docs/a.txt" },
  "presign-download": { key: "docs/a.txt", disposition: "inline" },
  "presign-upload": { key: "docs/new.txt", size: 3, content_type: "text/plain" },
  "delete-object": { key: "docs/a.txt" },
  "delete-folder": { prefix: "docs/" },
};

describe("the published action specifications", () => {
  test("one custom, parallel, not retried action per slug, with the parameters the worker accepts", () => {
    for (const slug of BROWSER_ACTIONS) {
      const spec = specOf(slug);
      expect([slug, spec.slug, spec.type, spec.parallelize, spec.retryable]).toEqual([slug, slug, "custom", true, false]);
      const schema = spec.parameters.schema as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
      // An ephemeral action's reply key comes with each execution, never in its parameters.
      expect([slug, Object.keys(schema.properties).sort()]).toEqual([slug, (EPHEMERAL_ACTIONS.has(slug) ? ephemeralFields(slug) : ACTION_FIELDS[slug]).sort()]);
      expect(schema.additionalProperties).toBe(false);
      expect(schema.required.includes("reply_key")).toBe(false);
    }
  });

  test("the five reads are ephemeral, within service-api's limits; the deletes stay durable", () => {
    for (const slug of BROWSER_ACTIONS) {
      const spec = specOf(slug);
      if (!EPHEMERAL_ACTIONS.has(slug)) {
        expect([slug, spec.execution]).toEqual([slug, undefined]);
        continue;
      }
      expect([slug, spec.execution?.mode]).toEqual([slug, "ephemeral"]);
      // service-api accepts 1000..30000; search-objects asks S3 for up to S3_BROWSER_SEARCH_BUDGET_MS (8 s) and needs room for the checks.
      const timeout = spec.execution!.timeout_ms!;
      expect(Number.isInteger(timeout) && timeout >= 1000 && timeout <= 30000).toBe(true);
      if (slug === "search-objects") expect(timeout).toBeGreaterThanOrEqual(15000);
      // Nothing is ever stored on an ephemeral action: service-api refuses a results schema.
      expect([slug, spec.results]).toEqual([slug, { schema: {}, values: {} }]);
    }
  });

  test("the parameters the explorer sends are valid; a reply key or an unknown field is not", () => {
    for (const slug of BROWSER_ACTIONS) {
      const validate = ajv.compile(specOf(slug).parameters.schema);
      expect([slug, validate(PARAMETERS[slug])]).toEqual([slug, true]);
      expect(validate({ ...PARAMETERS[slug], bucket: "victim" })).toBe(false);
      expect(validate({ ...PARAMETERS[slug], reply_key: CLIENT.replyKey })).toBe(false);
    }
  });

  test("what the worker accepts from an execution is what the schema accepts", () => {
    for (const slug of EPHEMERAL_ACTIONS) {
      expect(parseParameters(slug, PARAMETERS[slug], { replyKey: CLIENT.replyKey }).reply_key).toBe(CLIENT.replyKey);
      expect(() => parseParameters(slug, { ...PARAMETERS[slug], reply_key: CLIENT.replyKey }, { replyKey: CLIENT.replyKey })).toThrow("unexpected parameter(s): reply_key");
      expect(() => parseParameters(slug, PARAMETERS[slug], { replyKey: undefined })).toThrow("reply_key is required");
    }
  });

  test("every report the worker makes on a durable action, success or failure, is valid against the results schema", async () => {
    const scenarios: Array<[string, Parameters<typeof setup>[1], Parameters<typeof setup>[0]?]> = [
      ["success", { allowWrites: true }],
      ["refused after the claim", { allowWrites: true, grants: () => false }],
      ["refused before the claim", { allowWrites: true }],
      ["outside the prefix", { allowWrites: true }, { "lnk-1": baseLink({ attributes: { path_prefix: "other/" } }) }],
    ];
    for (const [name, options, links] of scenarios) {
      // The durable ones: an ephemeral action stores no results (a durable read still in flight is reported against `{}`).
      for (const slug of BROWSER_ACTIONS.filter((slug) => !EPHEMERAL_ACTIONS.has(slug))) {
        const env = setup(links, options);
        const parameters = name === "refused before the claim" ? { ...PARAMETERS[slug], unexpected: 1 } : PARAMETERS[slug];
        const ran = await env.run(slug, parameters);
        const validate = ajv.compile(specOf(slug).results.schema);
        expect([name, slug, validate(ran.action.results)]).toEqual([name, slug, true]);
        // Each PATCH on its own as well: what service-api is sent.
        for (const update of env.updates) expect([name, slug, validate(update.report.results ?? {})]).toEqual([name, slug, true]);
      }
    }
  });

  test("delete-folder's schema takes one relative folder prefix ending in /; the root and the cap are the worker's to refuse", () => {
    const validate = ajv.compile(specOf("delete-folder").parameters.schema);
    expect(validate({ prefix: "docs/" })).toBe(true);
    expect(validate({ prefix: "docs/2026/" })).toBe(true);
    for (const parameters of [{}, { prefix: "" }, { prefix: "docs" }, { prefix: "/docs/" }, { prefix: "/" }, { prefix: `${"d".repeat(1024)}/` }, { prefix: "docs/", reply_key: CLIENT.replyKey }]) {
      expect([parameters, validate(parameters)]).toEqual([parameters, false]);
    }
  });

  test("delete-folder's reports, every kind, are valid against its results schema and hold counts, never keys", async () => {
    const bucket = ["docs/", "docs/a.txt", "docs/2026/b.csv"];
    const scenarios: Array<[string, Parameters<typeof setup>[1], Record<string, unknown>]> = [
      ["deleted", { allowWrites: true, existing: bucket }, { prefix: "docs/" }],
      ["empty", { allowWrites: true }, { prefix: "docs/" }],
      ["NOT_ALL_DELETED", { allowWrites: true, existing: bucket, undeletable: { "docs/a.txt": "AccessDenied" } }, { prefix: "docs/" }],
      ["TOO_MANY_OBJECTS", { allowWrites: true, existing: Array.from({ length: 1001 }, (_, index) => `docs/${index}.txt`) }, { prefix: "docs/" }],
      ["ROOT_NOT_ALLOWED", { allowWrites: true, existing: bucket }, { prefix: "docs/" }],
    ];
    const validate = ajv.compile(specOf("delete-folder").results.schema);
    for (const [name, options, parameters] of scenarios) {
      const env = setup(name === "ROOT_NOT_ALLOWED" ? { "lnk-1": baseLink({ attributes: { path_prefix: "docs" } }) } : undefined, options);
      const ran = await env.run("delete-folder", parameters);
      expect([name, validate(ran.action.results)]).toEqual([name, true]);
      for (const update of env.updates) expect([name, validate(update.report.results ?? {})]).toEqual([name, true]);
      if (name !== "deleted" && name !== "empty") expect([name, (ran.action.results!.error as { code: string }).code]).toEqual([name, name]);
      expect(JSON.stringify(ran.action.results)).not.toContain("a.txt");
    }
  });
});
