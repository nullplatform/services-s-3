/**
 * The image's worker: one plugin, three routes, tried in order.
 *
 *   0. ephemeral-action: every `service:action:execute` delivery, the synchronous execution of an
 *      ephemeral S3 browser read (ephemeral.ts). Answered on stdout in the same call, sealed to the
 *      reply key the execute call sent, once it matches the fingerprint stored on the action; never a
 *      PATCH, and never bash, whatever its slug.
 *   1. browser-action: the S3 browser's seven custom actions of the aws-s3-bucket `connect` link
 *      (`list-objects`, `search-objects`, `head-object`, `presign-download`, `presign-upload`,
 *      `delete-object`, `delete-folder`), matched by `specification.slug` alone. Run here
 *      (browserAction.ts) through the link's own IAM role, after every service-api and link check;
 *      reads are sealed to the requester. A worker without a link role account leaves them alone: they never reach bash.
 *   2. execute: everything else (the aws-s3-bucket service's own service and link actions, and any
 *      command this worker does not know) runs the bash entrypoint, as worker-bridge does.
 *
 * The S3 browser never opens S3 with the worker's own identity, and bash knows nothing of it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { definePlugin, execute, type Plugin, type Route } from "@nullplatform/plugin";
import { type BridgeConfig, type Mirror, type Spawn, runEntrypoint } from "./bridge";
import { type BrowserActionHandler, isBrowserActionPayload } from "./browserAction";
import { type EphemeralActionHandler, isEphemeralPayload } from "./ephemeral";

export interface WorkerOptions {
  /** NP_PACKAGE_NAME (default `worker`) and NP_PACKAGE_VERSION (default `0.0.0`), as the bridge names itself. */
  package: { name: string; version: string };
  /** NP_AGENT_SOURCES: the notification sources the bridge's manifest declares for the package's channel. */
  sources: string[];
  /** NP_COMMAND_TYPES: the command types the bridge's manifest and Capabilities declare. */
  commandTypes: string[];
  /** The S3 browser's link actions (browserAction.ts). */
  browser: BrowserActionHandler;
  /** The S3 browser's ephemeral executions (ephemeral.ts). */
  ephemeral: EphemeralActionHandler;
  bridge: BridgeConfig & { spawn?: Spawn; mirror?: Mirror };
}

/** The document a transport delivered, for the bash route: the SDK hands routes only the payload it unwraps from it. */
const delivered = new AsyncLocalStorage<Record<string, unknown>>();

export function browserActionRoute(handler: BrowserActionHandler): Route {
  return {
    name: "browser-action",
    match: (payload) => isBrowserActionPayload(payload),
    // The outcome is on the action itself (a read's sealed); the agent only gets a summary without parameters or results.
    // No streamed output: every emitted line becomes a partial update on the caller's response.
    handler: async (payload) => ({ stdout: JSON.stringify(await handler(payload)) }),
  };
}

export function ephemeralActionRoute(handler: EphemeralActionHandler): Route {
  return {
    name: "ephemeral-action",
    match: (payload) => isEphemeralPayload(payload),
    // The answer itself, sealed: service-api hands it back to the requester in the same call and stores none of it.
    handler: async (payload) => ({ stdout: JSON.stringify(await handler(payload)) }),
  };
}

export function bridgeRoute(bridge: WorkerOptions["bridge"]): Route {
  return execute(async (_payload, context) => {
    // NP_ACTION_CONTEXT is the whole document the agent delivered, `{ notification }` wrapper
    // and all, as the bridge passes it, not the payload the SDK unwrapped from it.
    const document = delivered.getStore();
    if (!document) throw new Error("the bash route runs only inside createWorker's plugin");
    return runEntrypoint(JSON.stringify(document), context, bridge, bridge.spawn, bridge.mirror);
  });
}

export function createWorker(options: WorkerOptions): Plugin {
  const agent = { selector: { package: options.package.name }, sources: options.sources };
  const plugin = definePlugin({
    package: options.package,
    agent,
    routes: [ephemeralActionRoute(options.ephemeral), browserActionRoute(options.browser), bridgeRoute(options.bridge)],
    // The bridge's manifest fields, which the SDK's describe has no place for (no route declares a
    // channel, and its Capabilities always answer `action`): printed beside it, as the bridge does.
    tooling: { command_types: options.commandTypes, agent },
  });
  // Every transport answers through `answer` with the parsed document: keep it for the bash route.
  return { ...plugin, answer: (document, ports) => delivered.run(document, () => plugin.answer(document, ports)) };
}
