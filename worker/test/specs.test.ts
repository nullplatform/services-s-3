import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv from "ajv";
import { ACTION_FIELDS, BROWSER_ACTIONS, SEALED_ACTIONS } from "../src/protocol";
import { CLIENT, baseLink, setup } from "./support";

// The action specifications the service publishes (aws-s3-bucket/specs/links/connect/actions) and
// what the worker accepts and writes must agree: the same parameters, and every report the worker
// makes (merged, as service-api merges them) valid against the results schema.

const DIR = resolve(import.meta.dir, "../../aws-s3-bucket/specs/links/connect/actions");
const specOf = (slug: string) => JSON.parse(readFileSync(resolve(DIR, `${slug}.json.tpl`), "utf8")) as { slug: string; type: string; parallelize: boolean; retryable: boolean; parameters: { schema: Record<string, unknown> }; results: { schema: Record<string, unknown> } };
const ajv = new Ajv({ strict: false, allErrors: true });

const PARAMETERS: Record<string, Record<string, unknown>> = {
  "list-objects": { prefix: "docs/", limit: 10 },
  "search-objects": { prefix: "docs/", query: "report" },
  "head-object": { key: "docs/a.txt" },
  "presign-download": { key: "docs/a.txt", disposition: "inline" },
  "presign-upload": { key: "docs/new.txt", size: 3, content_type: "text/plain" },
  "delete-object": { key: "docs/a.txt" },
};

describe("the published action specifications", () => {
  test("one custom, parallel, not retried action per slug, with the parameters the worker accepts", () => {
    for (const slug of BROWSER_ACTIONS) {
      const spec = specOf(slug);
      expect([slug, spec.slug, spec.type, spec.parallelize, spec.retryable]).toEqual([slug, slug, "custom", true, false]);
      const schema = spec.parameters.schema as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
      expect(Object.keys(schema.properties).sort()).toEqual([...ACTION_FIELDS[slug]].sort());
      expect(schema.additionalProperties).toBe(false);
      expect(schema.required.includes("reply_key")).toBe(SEALED_ACTIONS.has(slug));
    }
  });

  test("the parameters the explorer sends are valid; a bad reply key or an unknown field is not", () => {
    for (const slug of BROWSER_ACTIONS) {
      const validate = ajv.compile(specOf(slug).parameters.schema);
      const parameters = SEALED_ACTIONS.has(slug) ? { ...PARAMETERS[slug], reply_key: CLIENT.replyKey } : PARAMETERS[slug];
      expect([slug, validate(parameters)]).toEqual([slug, true]);
      expect(validate({ ...parameters, bucket: "victim" })).toBe(false);
      if (SEALED_ACTIONS.has(slug)) {
        expect(validate({ ...parameters, reply_key: "short" })).toBe(false);
        expect(validate(PARAMETERS[slug])).toBe(false);
      }
    }
  });

  test("every report the worker makes, success or failure, is valid against the results schema", async () => {
    const scenarios: Array<[string, Parameters<typeof setup>[1], Parameters<typeof setup>[0]?]> = [
      ["success", { allowWrites: true }],
      ["refused after the claim", { allowWrites: true, grants: () => false }],
      ["refused before the claim", { allowWrites: true }],
      ["outside the prefix", { allowWrites: true }, { "lnk-1": baseLink({ attributes: { path_prefix: "other/" } }) }],
    ];
    for (const [name, options, links] of scenarios) {
      for (const slug of BROWSER_ACTIONS) {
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
});
