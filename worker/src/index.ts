/**
 * The services/s3 image's worker. The controlplane agent spawns the image and hands it every
 * command over gRPC; the S3 browser's custom actions of the `connect` link are run here, through the
 * link's IAM role (browserAction.ts), and everything else runs the aws-s3-bucket bash entrypoint as
 * worker-bridge did (see plugin.ts). Nothing is exposed inbound.
 */
import { main } from "@nullplatform/plugin";
import { bridgeConfigOf, type Mirror } from "./bridge";
import { createBrowserActionHandler } from "./browserAction";
import { createEphemeralActionHandler } from "./ephemeral";
import { createPlatform } from "./platform";
import { createWorker } from "./plugin";
import { createS3 } from "./s3";

// bash runs with the environment the worker started with, as worker-bridge's did: taken before
// the S3 browser's own setting below.
const startEnv = { ...process.env };
const env = process.env;
// STS's source credentials come from IRSA, container credentials or the environment. The instance
// metadata leg of the default chain is disabled unless asked for: in a container without a route
// to 169.254.169.254 the connect attempt hangs long past the caller's timeout (bun does not abort a
// pending connect on the SDK's timeout).
if (env.S3_BROWSER_ALLOW_IMDS !== "1" && !env.AWS_EC2_METADATA_DISABLED) env.AWS_EC2_METADATA_DISABLED = "true";

const list = (value: string | undefined, fallback: string) =>
  (value ?? fallback)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

// Serving the agent's gRPC protocol, the bash streams are mirrored as the bridge did; answering an
// exec'd document (a local run), stdout is the answer, so both go to stderr.
const serving = env.NP_AGENT_PLUGIN?.trim() === "np-agent-v1" || Boolean(env.NP_GRPC_LISTEN?.trim());
const stderrOnly: Mirror = { stdout: (text) => void process.stderr.write(text), stderr: (text) => void process.stderr.write(text) };

// One platform client, store and configuration for the durable and the ephemeral actions: they share the token and the caches.
const browser = {
  platform: createPlatform({ apiUrl: env.NP_API_URL, apiKey: env.NP_API_KEY }),
  store: createS3({ downloadTtlSeconds: Number(env.S3_BROWSER_DOWNLOAD_TTL_SECONDS ?? 300), viewTtlSeconds: Number(env.S3_BROWSER_VIEW_TTL_SECONDS ?? 60), uploadTtlSeconds: Number(env.S3_BROWSER_UPLOAD_TTL_SECONDS ?? 300), searchBudgetMs: Number(env.S3_BROWSER_SEARCH_BUDGET_MS ?? 8000) }),
  config: {
    specifications: list(env.S3_BROWSER_SPECIFICATIONS, "aws-s3-bucket*"),
    allowWrites: env.S3_BROWSER_ALLOW_WRITES === "1",
    uploadMaxBytes: env.S3_BROWSER_UPLOAD_MAX_BYTES ? Number(env.S3_BROWSER_UPLOAD_MAX_BYTES) : undefined,
    // The links' roles live in this account. Unset: this worker is not the S3 browser's, and leaves its actions alone.
    linkRole: { accountId: env.S3_BROWSER_LINK_ROLE_ACCOUNT_ID, partition: env.S3_BROWSER_LINK_ROLE_PARTITION || "aws" },
  },
};

const worker = createWorker({
  package: { name: env.NP_PACKAGE_NAME ?? "worker", version: env.NP_PACKAGE_VERSION ?? "0.0.0" },
  // service_ephemeral: the channel opts into the synchronous executions of the ephemeral reads (notifications-api delivers them without storing them).
  sources: list(env.NP_AGENT_SOURCES, "service,telemetry,service_ephemeral"),
  commandTypes: list(env.NP_COMMAND_TYPES, "scope,service,action"),
  browser: createBrowserActionHandler(browser),
  ephemeral: createEphemeralActionHandler(browser),
  bridge: { ...bridgeConfigOf(startEnv), ...(serving ? {} : { mirror: stderrOnly }) },
});

await main(worker);
