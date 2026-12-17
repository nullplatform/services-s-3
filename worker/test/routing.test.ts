import { describe, expect, test } from "bun:test";
import { type Logger, handle, noopTracing, recordingPlatform } from "@nullplatform/plugin";
import { type EntrypointRun, bridgeConfigOf } from "../src/bridge";
import type { BrowserOutcome } from "../src/browserAction";
import type { EphemeralAnswer } from "../src/ephemeral";
import { createWorker } from "../src/plugin";

// Which route answers what, through the SDK's own transport (`handle`, what exec runs): the S3
// browser's seven link actions are the worker's; everything else is bash's, with NP_ACTION_CONTEXT
// the document as delivered.

const ENV = { NP_SCOPE_ENTRYPOINT: "/app/pkg/aws-s3-bucket/entrypoint/entrypoint", NP_SERVICE_PATH: "/app/pkg/aws-s3-bucket", NP_API_KEY: "agent-key", HOME: "/home/app" };
const SEVEN = ["list-objects", "search-objects", "head-object", "presign-download", "presign-upload", "delete-object", "delete-folder"];

function setup({ browser = async (payload: Record<string, unknown>): Promise<BrowserOutcome> => ({ action_id: String(payload.id), status: "success", message: "done" }), ephemeral = async (_payload: Record<string, unknown>): Promise<EphemeralAnswer> => ({ ok: true, sealed: { v: 1, epk: "e", iv: "i", ct: "c" } }), exitCode = 0 } = {}) {
  const spawned: Array<{ argv: string[]; env: Record<string, string | undefined> }> = [];
  const handled: Array<Record<string, unknown>> = [];
  const executed: Array<Record<string, unknown>> = [];
  const logged: string[] = [];
  const spawn = async (argv: string[], env: Record<string, string | undefined>): Promise<EntrypointRun> => {
    spawned.push({ argv, env });
    return { exitCode, stdout: exitCode === 0 ? '{"ok":true}\n' : "partial\n", stderr: exitCode === 0 ? "" : "boom\n" };
  };
  const worker = createWorker({
    package: { name: "aws-s3-bucket", version: "1.2.3" },
    sources: ["service", "telemetry"],
    commandTypes: ["scope", "service", "action"],
    browser: async (payload) => (handled.push(payload), browser(payload)),
    ephemeral: async (payload) => (executed.push(payload), ephemeral(payload)),
    bridge: { ...bridgeConfigOf(ENV), spawn, mirror: { stdout: () => {}, stderr: () => {} } },
  });
  const log: Logger = { debug: () => {}, info: (m) => void logged.push(`info ${m}`), warn: (m) => void logged.push(`warn ${m}`), error: (m) => void logged.push(`error ${m}`) };
  const answer = async (document: unknown) => {
    const { output, success } = await handle(worker, typeof document === "string" ? document : JSON.stringify(document), { log, fetch: recordingPlatform().fetch, tracing: noopTracing });
    return { success, output: JSON.parse(output) };
  };
  return { worker, answer, spawned, handled, executed, logged };
}

/** A link action's notification as service-api sends it. */
const linkAction = (slug: string, extra: Record<string, unknown> = {}) => ({
  notification: { id: "act-1", action: "service:action:create", slug: `${slug}-connect`, type: "custom", status: "pending", parameters: { key: "a.txt" }, specification: { id: "as-1", slug }, service: { id: "svc-1", specification: { slug: "aws-s3-bucket" } }, link: { id: "lnk-1" }, ...extra },
});

describe("routing: the S3 browser's link actions", () => {
  test("the seven are the worker's: the agent gets the outcome summary on stdout; bash never runs", async () => {
    const { answer, spawned, handled } = setup();
    for (const slug of SEVEN) {
      const { success, output } = await answer(linkAction(slug));
      expect(success).toBe(true);
      expect(output).toEqual({ success: true, data: { stdout: JSON.stringify({ action_id: "act-1", status: "success", message: "done" }) } });
    }
    // The route gets the notification, unwrapped by the SDK.
    expect(handled.map((payload) => (payload.specification as { slug: string }).slug)).toEqual(SEVEN);
    expect(spawned).toEqual([]);
  });

  test("a delivery the worker leaves alone is a completed command too, and still never bash's", async () => {
    const { answer, spawned } = setup({ browser: async () => ({ action_id: "", status: "ignored", code: "LINK_ROLE_NOT_CONFIGURED", message: "not this worker's" }) });
    for (const document of [linkAction("list-objects"), linkAction("delete-object", { action: "service:action:update" }), { notification: { specification: { slug: "head-object" } } }]) {
      const { success, output } = await answer(document);
      expect(success).toBe(true);
      expect(JSON.parse(output.data.stdout)).toMatchObject({ status: "ignored" });
    }
    expect(spawned).toEqual([]);
  });

  test("a handler that throws fails the command; bash still never runs", async () => {
    const { answer, spawned } = setup({ browser: async () => Promise.reject(new Error("service-api unreachable")) });
    const { success } = await answer(linkAction("list-objects"));
    expect(success).toBe(false);
    expect(spawned).toEqual([]);
  });
});

/** An ephemeral action's execution as service-api delivers it synchronously: identifiers, and the reply key the execute call carried. */
const execution = (slug: string, extra: Record<string, unknown> = {}) => ({
  notification: { id: "act-1", action: "service:action:execute", type: "custom", created_by: "u-1", requested_by: "u-1", parameters_digest: "0".repeat(64), reply_key: "A".repeat(43), specification: { id: "as-1", slug }, link: { id: "lnk-1", specification: { id: "ls-1", slug: "connect" } }, ...extra },
});

describe("routing: ephemeral executions", () => {
  test("every service:action:execute is the ephemeral route's, whatever its slug: the answer is stdout, nothing else; bash and the durable route never run", async () => {
    const { answer, spawned, handled, executed } = setup();
    for (const slug of [...SEVEN, "rotate-key", "create-s3-bucket"]) {
      const { success, output } = await answer(execution(slug));
      expect(success).toBe(true);
      expect(output).toEqual({ success: true, data: { stdout: JSON.stringify({ ok: true, sealed: { v: 1, epk: "e", iv: "i", ct: "c" } }) } });
    }
    expect(executed.map((payload) => (payload.specification as { slug: string }).slug)).toEqual([...SEVEN, "rotate-key", "create-s3-bucket"]);
    expect(handled).toEqual([]);
    expect(spawned).toEqual([]);
  });

  test("a refused execution is a completed command too: the failure is the answer", async () => {
    const { answer, spawned } = setup({ ephemeral: async () => ({ ok: false, code: "ACTION_NOT_IN_PROGRESS" }) });
    const { success, output } = await answer(execution("list-objects"));
    expect(success).toBe(true);
    expect(JSON.parse(output.data.stdout)).toEqual({ ok: false, code: "ACTION_NOT_IN_PROGRESS" });
    expect(spawned).toEqual([]);
  });
});

describe("routing: everything else runs bash as worker-bridge did", () => {
  const documents: Array<[string, unknown]> = [
    ["a service action", { notification: { action: "service:action:create", slug: "create-s3-bucket", type: "create", service: { id: "svc-1", specification: { slug: "aws-s3-bucket" } }, parameters: { versioning: true } } }],
    ["a link action", { notification: { action: "link:action:create", slug: "create-s3-bucket-link", type: "create", service: { id: "svc-1" }, link: { id: "lnk-1", attributes: { access_level: "read" } } } }],
    ["a custom link action of another slug", linkAction("rotate-key")],
    ["an action whose own slug, not its specification's, is a browser one", { notification: { action: "service:action:create", slug: "list-objects", specification: { slug: "connect" } } }],
    // The S3 browser's old catalog executions are nobody's now: bash gets them, as any unknown command.
    ["an old catalog execution of s3_browser", { notification: { id: "exec-1", action: "catalog:action:create", slug: "list-objects", input: { link_id: "lnk-1" }, specification: { slug: "s3_browser" } } }],
    ["the old direct command (agent identity)", { action: "list-objects", service_id: "svc-1", prefix: "" }],
    ["the old nested command", { notification: { package: { slug: "s3-browser" } }, command: { action: "list-objects", service_id: "svc-1" } }],
    ["an unknown command", { notification: { action: "telemetry:metric:list", whatever: [1, 2.5, "x", null] } }],
  ];

  for (const [name, document] of documents) {
    test(`${name}: bash with the bridge's command line, environment and NP_ACTION_CONTEXT`, async () => {
      const { answer, spawned, handled } = setup();
      const { success, output } = await answer(document);
      expect(success).toBe(true);
      expect(output).toEqual({ success: true, data: { exitCode: 0, stdout: '{"ok":true}\n', stderr: "" } });
      expect(handled).toEqual([]);
      expect(spawned).toHaveLength(1);
      expect(spawned[0]!.argv).toEqual(["bash", ENV.NP_SCOPE_ENTRYPOINT, `--service-path=${ENV.NP_SERVICE_PATH}`]);
      expect(spawned[0]!.env).toEqual({ ...ENV, NP_ACTION_CONTEXT: JSON.stringify(document) });
    });
  }

  test("NP_ACTION_CONTEXT is the whole document: the notification wrapper and its siblings, not the unwrapped payload", async () => {
    const { answer, spawned } = setup();
    const document = { notification: { action: "service:action:create", id: 1 }, sibling: { kept: true } };
    await answer(document);
    expect(JSON.parse(spawned[0]!.env.NP_ACTION_CONTEXT!)).toEqual(document);
    // A document the shell left single-quoted (as the service channel's '${NOTIFICATION_CONTEXT}') arrives unquoted.
    await answer(`'${JSON.stringify(document)}'`);
    expect(JSON.parse(spawned[1]!.env.NP_ACTION_CONTEXT!)).toEqual(document);
  });

  test("a non-zero exit fails the command with the bridge's error text", async () => {
    const { answer, logged } = setup({ exitCode: 3 });
    const { success, output } = await answer({ notification: { action: "service:action:create" } });
    expect(success).toBe(false);
    expect(output).toEqual({ success: false, error: "boom\n", errorCode: "ENTRYPOINT_FAILED" });
    expect(logged.slice(0, 2)).toEqual(["info partial\n", "warn boom\n"]);
  });
});

describe("describe", () => {
  test("the package, its agent channel's selector and sources, and the bridge's command types", () => {
    const { worker } = setup();
    const manifest = worker.manifest();
    // worker-bridge's manifest was { name, version, command_types, agent: { selector, sources } }.
    expect(manifest).toMatchObject({ name: "aws-s3-bucket", slug: "aws-s3-bucket", version: "1.2.3", command_types: ["scope", "service", "action"], agent: { selector: { package: "aws-s3-bucket" }, sources: ["service", "telemetry"] } });
    // As the bridge's, it registers no channel of its own: the service's tofu module manages it.
    expect(manifest.components).toEqual([]);
    expect(worker.routes.map((route) => route.name)).toEqual(["ephemeral-action", "browser-action", "execute"]);
  });
});
