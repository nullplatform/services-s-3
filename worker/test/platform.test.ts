import { describe, expect, test } from "bun:test";
import { DEFAULT_SPECIFICATIONS, type Platform, createPlatform, matchesSpecification, resolveBucket } from "../src/platform";

describe("platform", () => {
  test("matches specification slugs exactly or by prefix", () => {
    expect(matchesSpecification("aws-s3-bucket", ["aws-s3-bucket"])).toBe(true);
    expect(matchesSpecification("aws-s3-bucket-agent-k8s", ["aws-s3-bucket"])).toBe(false);
    expect(matchesSpecification("aws-s3-bucket-agent-k8s", ["aws-s3-bucket*"])).toBe(true);
    expect(matchesSpecification(undefined, ["aws-s3-bucket*"])).toBe(false);
  });

  test("accepts the registered copies and the published global package by default", async () => {
    expect(matchesSpecification("aws-s3-bucket", DEFAULT_SPECIFICATIONS)).toBe(true);
    expect(matchesSpecification("aws-s3-bucket-agent-k8s", DEFAULT_SPECIFICATIONS)).toBe(true);
    expect(matchesSpecification("np-aws-s3-bucket", DEFAULT_SPECIFICATIONS)).toBe(true);
    expect(matchesSpecification("rds-postgres", DEFAULT_SPECIFICATIONS)).toBe(false);
    // The global package's specification slug is its package slug, so the plain prefix alone misses it.
    expect(matchesSpecification("np-aws-s3-bucket", ["aws-s3-bucket*"])).toBe(false);

    const platform = {
      getService: async (id: string) => ({ id, specification_id: "spec-global", attributes: { bucket_name: "b", bucket_region: "us-east-1" } }),
      getSpecification: async (id: string) => ({ id, slug: "np-aws-s3-bucket" }),
    } as unknown as Platform;
    expect(await resolveBucket(platform, "svc-1", DEFAULT_SPECIFICATIONS)).toMatchObject({ bucket: "b", region: "us-east-1" });
    await expect(resolveBucket(platform, "svc-1", ["aws-s3-bucket*"])).rejects.toMatchObject({ status: 400, code: "NOT_A_BUCKET" });
  });

  test("exchanges the API key once and caches service reads", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push(`${init?.method ?? "GET"} ${String(url)}`);
      if (String(url).endsWith("/token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      return new Response(JSON.stringify({ id: "svc-1", specification_id: "spec-s3" }), { status: 200 });
    }) as typeof fetch;
    const client = createPlatform({ apiUrl: "https://api.test", apiKey: "k", fetchImpl });
    await client.getService("svc-1");
    await client.getService("svc-1");
    expect(seen).toEqual(["POST https://api.test/token", "GET https://api.test/service/svc-1"]);
  });
});
