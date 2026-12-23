import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv from "ajv";
import { EXECUTION_TIMEOUT_MAX_MS } from "../src/syncAction";
import { BROWSER_ACTIONS, SYNC_ACTIONS, SEALED_ACTIONS, fieldsOf } from "../src/protocol";
import { SEARCH_BUDGET_MAX_MS } from "../src/settings";
import { CLIENT, baseLink, setup, syncSpecifications } from "./support";

// The action specifications the service declares (aws-s3-bucket/specs/links/connect/actions) and
// what the worker accepts and writes must agree: the same parameters, and every report the worker
// makes (merged, as service-api merges them) valid against the results schema.

const DIR = resolve(import.meta.dir, "../../aws-s3-bucket/specs/links/connect/actions");
const specOf = (slug: string) => JSON.parse(readFileSync(resolve(DIR, `${slug}.json.tpl`), "utf8")) as { slug: string; type: string; parallelize: boolean; retryable: boolean; annotations: Record<string, unknown>; parameters: { schema: Record<string, unknown> }; results: { schema: Record<string, unknown>; values?: Record<string, unknown> } };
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
      const schema = spec.parameters.schema as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean; uiSchema: { elements: Array<{ scope: string }> } };
      const sync = SYNC_ACTIONS.has(slug);
      expect([slug, Object.keys(schema.properties).sort()]).toEqual([slug, [...fieldsOf(slug, { sync })].sort()]);
      expect(schema.additionalProperties).toBe(false);
      // A durable read carries the key its result is sealed to, set when the action is created; a sync read's comes with its execute call.
      expect([slug, schema.required.includes("reply_key")]).toEqual([slug, SEALED_ACTIONS.has(slug) && !sync]);
      // The form shows declared parameters only.
      for (const element of schema.uiSchema.elements) expect([slug, element.scope.replace("#/properties/", "") in schema.properties]).toEqual([slug, true]);
    }
  });

  test("the sync reads declare no reply key in their parameters; presign-upload, async, still requires one", () => {
    for (const slug of SYNC_ACTIONS) expect([slug, JSON.stringify(specOf(slug).parameters).includes("reply_key")]).toEqual([slug, false]);
    const upload = specOf("presign-upload").parameters.schema as { properties: Record<string, unknown>; required: string[] };
    expect(upload.required).toContain("reply_key");
    expect(upload.properties).toHaveProperty("reply_key");
  });

  test("the four reads are sync, their results not persisted, within service-api's limits; presign-upload and the deletes stay async", () => {
    expect(BROWSER_ACTIONS.filter((slug) => !SYNC_ACTIONS.has(slug))).toEqual(["presign-upload", "delete-object", "delete-folder"]);
    for (const slug of BROWSER_ACTIONS) {
      const spec = specOf(slug) as ReturnType<typeof specOf> & Record<string, unknown>;
      // The mode lives in the annotations only.
      expect([slug, "execution" in spec]).toEqual([slug, false]);
      if (!SYNC_ACTIONS.has(slug)) {
        expect([slug, spec.annotations]).toEqual([slug, {}]);
        continue;
      }
      expect([slug, Object.keys(spec.annotations).sort()]).toEqual([slug, ["execution", "persist_result", "timeout_ms"]]);
      expect([slug, spec.annotations.execution, spec.annotations.persist_result]).toEqual([slug, "sync", false]);
      // service-api waits at most 22 s; search-objects asks S3 for up to S3_BROWSER_SEARCH_BUDGET_MS (8 s, at
      // most SEARCH_BUDGET_MAX_MS) and needs as long again for the checks, the page past the budget and the seal.
      const timeout = spec.annotations.timeout_ms as number;
      expect([slug, Number.isInteger(timeout) && timeout >= 15000 && timeout <= EXECUTION_TIMEOUT_MAX_MS]).toEqual([slug, true]);
      if (slug === "search-objects") expect(timeout).toBeGreaterThanOrEqual(2 * SEARCH_BUDGET_MAX_MS);
    }
  });

  test("the parameters the explorer sends are valid; a bad reply key, a reply key on a sync read, or an unknown field is not", () => {
    for (const slug of BROWSER_ACTIONS) {
      const validate = ajv.compile(specOf(slug).parameters.schema);
      const durableRead = SEALED_ACTIONS.has(slug) && !SYNC_ACTIONS.has(slug);
      const parameters = durableRead ? { ...PARAMETERS[slug], reply_key: CLIENT.replyKey } : PARAMETERS[slug];
      expect([slug, validate(parameters)]).toEqual([slug, true]);
      expect(validate({ ...parameters, bucket: "other" })).toBe(false);
      if (durableRead) {
        expect(validate({ ...parameters, reply_key: "short" })).toBe(false);
        expect(validate(PARAMETERS[slug])).toBe(false);
      }
      if (SYNC_ACTIONS.has(slug)) expect([slug, validate({ ...parameters, reply_key: CLIENT.replyKey })]).toEqual([slug, false]);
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
      // The durable ones: a sync read stores no results, and its answers are checked below.
      for (const slug of BROWSER_ACTIONS.filter((slug) => !SYNC_ACTIONS.has(slug))) {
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

  test("a sync read's answer, or its failure without the error, is valid against the results schema; nothing that is not sealed is", async () => {
    for (const slug of SYNC_ACTIONS) {
      const schema = specOf(slug).results.schema as { required: string[]; additionalProperties: boolean; properties: { sealed: { required: string[]; additionalProperties: boolean } } };
      expect([slug, schema.required, schema.additionalProperties, Object.keys(schema.properties)]).toEqual([slug, ["sealed"], false, ["sealed"]]);
      expect([slug, [...schema.properties.sealed.required].sort(), schema.properties.sealed.additionalProperties]).toEqual([slug, ["ct", "epk", "iv", "v"], false]);
      const validate = ajv.compile(schema);
      const { answer } = await setup(undefined, { specifications: syncSpecifications }).execute(slug, PARAMETERS[slug]);
      expect([slug, validate(answer)]).toEqual([slug, true]);
      const failed = (await setup(undefined, { specifications: syncSpecifications, grants: () => false }).execute(slug, PARAMETERS[slug])).answer;
      expect([slug, failed.error, validate({ sealed: failed.sealed })]).toEqual([slug, { code: "LINK_ACCESS_DENIED" }, true]);
      const { ct: _ct, ...withoutCt } = answer.sealed!;
      for (const bad of [{}, { objects: [] }, { ...answer, objects: [] }, { sealed: {} }, { sealed: withoutCt }, { sealed: { ...answer.sealed, key: "docs/a.txt" } }, { sealed: "text" }]) expect([slug, bad, validate(bad)]).toEqual([slug, bad, false]);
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
