/**
 * What the S3 browser's tests share: service-api as the worker sees it (links, their services, the
 * link specification's action specifications and the link actions themselves, PATCHes merged as
 * service-api merges them), an S3 store that records what it was asked, and a runner that creates
 * an action the way the explorer does and hands its notification to the worker.
 */
import { createHash } from "node:crypto";
import { type BrowserActionHandler, type BrowserOutcome, createBrowserActionHandler } from "../src/browserAction";
import { parametersDigest } from "../src/digest";
import { type EphemeralActionHandler, type EphemeralAnswer, EXECUTE_ACTION, createEphemeralActionHandler } from "../src/ephemeral";
import type { HandlerConfig } from "../src/handler";
import { type ActionSpecification, DEFAULT_SPECIFICATIONS, type Link, type LinkAction, type LinkActionReport, type Platform, PlatformError } from "../src/platform";
import { EPHEMERAL_ACTIONS, SEALED_ACTIONS, isBrowserAction } from "../src/protocol";
import { type AssumeRole, type AssumeRoleRequest, linkRoleArn, linkRoleName } from "../src/role";
import type { ObjectStore, StaticCredentials, Target } from "../src/s3";
import { type Sealed, type SealedPayload, createReplyKey, openSealed } from "../src/seal";
import { DEFAULT_LINK_PERMISSIONS } from "../src/settings";

// Distinctive values: none of these may appear in an output.
export const KEY_ID = "AKIALINKKEYID0000001";
export const SECRET = "linkSecret/Example+Value0000000000000001";
/** A role session's credentials, as STS would return them. */
export const SESSION = { accessKeyId: "ASIASESSIONKEYID0001", secretAccessKey: "sessionSecret/Example+Value000000000001", sessionToken: "sessionToken/Example+Value000000000000000001" };

export const APP_NRN = "organization=1:account=2:namespace=3:application=4";
export const ROLE_ACCOUNT = "123456789012";
export const ROLE_LINK_ID = "0A1B2C3D-4E5F-6789-abcd-ef0123456789";
export const ROLE_ARN = `arn:aws:iam::${ROLE_ACCOUNT}:role/np-s3-0a1b2c3d4e5f6789`;
/** The `connect` link specification and its action specifications, by slug. */
export const LINK_SPEC = "ls-connect";
export const SPEC_ID: Record<string, string> = {
  "list-objects": "as-list",
  "search-objects": "as-search",
  "head-object": "as-head",
  "presign-download": "as-download",
  "presign-upload": "as-upload",
  "delete-object": "as-delete",
  "delete-folder": "as-delete-folder",
  "rotate-key": "as-rotate",
};

/** The explorer's key pair: the reply key a durable read carries, or an execute call sends, and the private key that opens it. */
export const CLIENT = createReplyKey(Buffer.alloc(32, 0x11));

const BUCKET_SERVICE = { id: "svc-bucket", status: "active", specification_id: "spec-s3", attributes: { bucket_name: "link-bucket", bucket_region: "sa-east-1" } };
const PENDING_SERVICE = { id: "svc-pending", status: "creating", specification_id: "spec-s3", attributes: {} };
/** A bucket whose service never reported its region (imported, or edited by hand). */
const REGIONLESS_SERVICE = { id: "svc-regionless", status: "active", specification_id: "spec-s3", attributes: { bucket_name: "legacy-bucket" } };
const DB_SERVICE = { id: "svc-db", status: "active", specification_id: "spec-rds", attributes: { bucket_name: "not-a-bucket" } };

type LinkOverrides = Partial<Link> & { attributes?: Record<string, unknown> };

/**
 * A link as the service leaves it while the installation trusts the S3 browser: the role's ARN and
 * name recorded. The application's key id is there too, its secret masked as service-api returns it.
 */
export const baseLink = (overrides: LinkOverrides = {}): Link => {
  const id = String(overrides.id ?? "lnk-1");
  return {
    id,
    status: "active",
    service_id: "svc-bucket",
    specification_id: LINK_SPEC,
    entity_nrn: APP_NRN,
    ...overrides,
    attributes: { access_level: "read-write", path_prefix: "", aws_access_key_id: KEY_ID, aws_secret_access_key: null, role_arn: linkRoleArn(id, { accountId: ROLE_ACCOUNT }), iam_role_name: linkRoleName(id), ...(overrides.attributes ?? {}) },
  };
};

export const roleLink = (overrides: LinkOverrides = {}): Link => baseLink({ id: ROLE_LINK_ID, ...overrides });

/** What authz answers for a user, an action and an NRN; every user holds everything unless a test says otherwise. */
export type Grants = (userId: string, action: string, nrn: string) => boolean | Promise<boolean>;

const isPlain = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x);

/** lodash `merge` for what the worker reports: objects merged key by key, anything else replaced. */
function merge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const out = { ...target };
  for (const [key, value] of Object.entries(source)) out[key] = isPlain(value) && isPlain(out[key]) ? merge(out[key] as Record<string, unknown>, value) : value;
  return out;
}

export interface FakeOptions {
  grants?: Grants;
  /** Called after a PATCH is merged: a test can play another run's write here. */
  onUpdate?: (action: LinkAction, report: LinkActionReport) => void;
  /** A read that fails: `action`, `link`, `specifications`, `service` or `update`. */
  failing?: string[];
  /** A PATCH service-api refuses (HTTP 400), by what it reports. */
  rejectUpdate?: (report: LinkActionReport) => boolean;
  /** The action specifications of the `connect` link specification, cached or fresh (all of SPEC_ID, durable, by default). */
  specifications?: (fresh: boolean) => ActionSpecification[];
}

/** The `connect` link specification's action specifications as this repository publishes them: the four reads ephemeral. */
export const ephemeralSpecifications = (): ActionSpecification[] =>
  Object.entries(SPEC_ID).map(([slug, id]) => ({ id, slug, annotations: EPHEMERAL_ACTIONS.has(slug as never) ? { execution: "ephemeral", timeout_ms: 20000 } : {} }));

export function fakePlatform(links: Record<string, Link>, { grants = () => true, onUpdate, failing = [], rejectUpdate, specifications = () => Object.entries(SPEC_ID).map(([slug, id]) => ({ id, slug })) }: FakeOptions = {}) {
  /** Every read and write, in order: "link L", "service S", "action A", "specifications LS", "update A <status>". */
  const seen: string[] = [];
  /** The permission checks: "<user> <action> <nrn>". */
  const asked: string[] = [];
  const updates: Array<{ linkId: string; actionId: string; report: LinkActionReport }> = [];
  const actions = new Map<string, LinkAction>();
  const fail = (what: string, path: string) => {
    if (failing.includes(what)) throw new PlatformError(`${path} answered HTTP 503`);
  };
  const platform: Platform = {
    async isActionGranted(userId, action, nrn) {
      asked.push(`${userId} ${action} ${nrn}`);
      return grants(userId, action, nrn);
    },
    async getService(id) {
      seen.push(`service ${id}`);
      fail("service", `/service/${id}`);
      const found = [BUCKET_SERVICE, PENDING_SERVICE, REGIONLESS_SERVICE, DB_SERVICE].find((service) => service.id === id);
      if (!found) throw new PlatformError(`/service/${id} not found`, 404, "NOT_FOUND");
      return found;
    },
    async getSpecification(id) {
      return id === "spec-s3" ? { id, slug: "aws-s3-bucket-agent-k8s" } : { id, slug: "rds-postgres" };
    },
    async getLink(id) {
      seen.push(`link ${id}`);
      fail("link", `/link/${id}`);
      const found = links[id];
      if (!found) throw new PlatformError(`link ${id} not found`, 404, "LINK_NOT_FOUND");
      return found;
    },
    async getLinkAction(linkId, actionId) {
      seen.push(`action ${actionId}`);
      fail("action", `/link/${linkId}/action/${actionId}`);
      const found = actions.get(actionId);
      if (!found) throw new PlatformError(`/link/${linkId}/action/${actionId} not found`, 404, "NOT_FOUND");
      return structuredClone(found);
    },
    async listLinkActionSpecifications(id, options) {
      seen.push(`specifications ${id}${options?.fresh ? " fresh" : ""}`);
      fail("specifications", `/link_specification/${id}/action_specification`);
      return id === LINK_SPEC ? specifications(Boolean(options?.fresh)) : [];
    },
    async updateLinkAction(linkId, actionId, report) {
      seen.push(`update ${actionId} ${report.status ?? ""}`);
      fail("update", `/link/${linkId}/action/${actionId}`);
      if (rejectUpdate?.(report)) throw new PlatformError(`PATCH /link/${linkId}/action/${actionId} answered HTTP 400`);
      updates.push({ linkId, actionId, report: structuredClone(report) });
      const found = actions.get(actionId);
      if (!found) throw new PlatformError(`/link/${linkId}/action/${actionId} not found`, 404, "NOT_FOUND");
      const next: LinkAction = { ...found, ...(report.status ? { status: report.status } : {}), results: merge(found.results ?? {}, report.results ?? {}) };
      actions.set(actionId, next);
      onUpdate?.(next, report);
    },
  };
  return { platform, seen, asked, updates, actions };
}

/** `existing`: the keys the bucket holds. `undeletable`: the keys S3 answers a delete of with an error code. */
export function recordingStore(existing: string[] = [], undeletable: Record<string, string> = {}) {
  const calls: Array<{ op: string; target: Target; arg?: unknown }> = [];
  const store: ObjectStore = {
    async exists(target, key) {
      calls.push({ op: "exists", target, arg: key });
      return existing.includes(key);
    },
    async presignUpload(target, key, size, contentType) {
      calls.push({ op: "presignUpload", target, arg: [key, size, contentType] });
      return { key, url: "https://link-bucket.s3.example.invalid/", fields: [{ name: "key", value: key }, { name: "Policy", value: "signed-policy" }], expires_at: "2026-01-01T00:05:00.000Z" };
    },
    async list(target, prefix, _token, _limit) {
      calls.push({ op: "list", target, arg: prefix });
      return { bucket: target.bucket, region: target.region ?? null, prefix, folders: [], objects: [{ key: `${prefix}a.txt`, name: "a.txt", size: 1, last_modified: null }], next_token: null, truncated: false };
    },
    async search(target, prefix, query, after, limit) {
      calls.push({ op: "search", target, arg: [prefix, query, after, limit] });
      return { bucket: target.bucket, region: target.region ?? null, prefix, query, folders: [], objects: [{ key: `${prefix}deep/match.txt`, name: "match.txt", size: 1, last_modified: null }], scanned: 3, next_token: null, truncated: false };
    },
    async head(target, key) {
      calls.push({ op: "head", target, arg: key });
      return { key, size: 1, last_modified: null, metadata: {} };
    },
    async presign(target, key, disposition) {
      calls.push({ op: "presign", target, arg: disposition === undefined ? key : [key, disposition] });
      return { key, url: `https://example.invalid/${key}`, expires_at: "2026-01-01T00:00:00.000Z" };
    },
    async delete(target, key) {
      calls.push({ op: "delete", target, arg: key });
    },
    async listKeys(target, prefix, max) {
      calls.push({ op: "listKeys", target, arg: [prefix, max] });
      const keys = existing.filter((key) => key.startsWith(prefix));
      return { keys: keys.slice(0, max), more: keys.length > max };
    },
    async deleteKeys(target, keys) {
      calls.push({ op: "deleteKeys", target, arg: keys });
      return keys.flatMap((key) => (undeletable[key] ? [undeletable[key]] : []));
    },
  };
  return { store, calls };
}

/** One run: the action as it ended up, what the agent was told, and what the requester reads from it. */
export interface Ran {
  id: string;
  outcome: BrowserOutcome;
  action: LinkAction;
  /** The sealed result opened with the explorer's key, when there is one. */
  opened?: SealedPayload;
  /** The operation's answer: opened from a read's seal, or a delete's clear results. */
  data?: Record<string, unknown>;
  /** The error: opened from the seal when there is one, else the code in clear (and a delete's message). */
  error?: { status?: number; code: string; message?: string };
}

export interface SetupOptions extends FakeOptions {
  allowWrites?: boolean;
  existing?: string[];
  undeletable?: Record<string, string>;
  uploadMaxBytes?: number;
  permissions?: HandlerConfig["permissions"];
  linkRole?: HandlerConfig["linkRole"];
  sts?: (request: AssumeRoleRequest) => Promise<StaticCredentials>;
  store?: ObjectStore;
  sealMaxBytes?: number;
  /** The ephemeral handler's clock. */
  now?: () => number;
}

export interface RunOptions {
  linkId?: string;
  /** Fields of the stored action that differ from a fresh `pending` one by `u-1`. */
  action?: Partial<LinkAction>;
  /** Fields of the notification that differ from service-api's. */
  notification?: Record<string, unknown>;
  /** false: the parameters go as given, without the explorer's reply key. */
  replyKey?: boolean;
}

let sequence = 0;
export const nextActionId = () => `act-${++sequence}`;

/** The notification service-api sends for a link action, as the SDK hands it to a route (unwrapped). */
export function notificationOf(id: string, slug: string, linkId: string, parameters: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    action: "service:action:create",
    slug: `${slug}-connect`,
    status: "pending",
    type: "custom",
    parameters,
    results: {},
    specification: { id: SPEC_ID[slug] ?? "as-unknown", slug },
    service: { id: "svc-bucket", specification: { slug: "aws-s3-bucket" }, attributes: { bucket_name: "link-bucket", bucket_region: "sa-east-1" } },
    link: { id: linkId, specification: { id: LINK_SPEC, slug: "connect" }, attributes: {} },
    ...extra,
  };
}

/**
 * The synchronous delivery service-api makes when an ephemeral action is executed, as the SDK hands
 * it to a route (unwrapped): identifiers only, and the digest of the parameters it holds. The reply
 * key the execute call carried goes in `extra`.
 */
export function executionOf(id: string, slug: string, linkId: string, parameters: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    action: EXECUTE_ACTION,
    type: "custom",
    entity_nrn: APP_NRN,
    created_by: "u-1",
    requested_by: "u-1",
    parameters_digest: parametersDigest(parameters),
    specification: { id: SPEC_ID[slug] ?? "as-unknown", slug },
    link: { id: linkId, entity_nrn: APP_NRN, specification: { id: LINK_SPEC, slug: "connect" } },
    service: { id: "svc-bucket", specification: { id: "spec-s3", slug: "aws-s3-bucket" } },
    ...extra,
  };
}

/** One execution: what the worker answered, and what the requester reads from it. */
export interface Executed {
  id: string;
  answer: EphemeralAnswer;
  /** The sealed answer opened with the explorer's key, when there is one. */
  opened?: SealedPayload;
  data?: Record<string, unknown>;
  error?: { status: number; code: string; message: string };
}

export interface ExecuteOptions {
  linkId?: string;
  /** Fields of the stored action that differ from an `in_progress` one by `u-1` that service-api moved there just now. */
  action?: Partial<LinkAction>;
  /** Fields of the delivery that differ from service-api's. */
  notification?: Record<string, unknown>;
  /** The key pair the explorer makes for this execute call (CLIENT by default): its reply key is sent, its private key opens the answer. */
  keyPair?: { privateKey: Uint8Array; replyKey: string };
}

/** The fingerprint service-api stores on the action at execute: sha256 hex of the reply key's UTF-8 text, as received. */
export const fingerprintOf = (replyKey: string): string => createHash("sha256").update(replyKey, "utf8").digest("hex");

/** What a stored action says, read as the explorer reads it. */
export function readAction(id: string, action: LinkAction, outcome: BrowserOutcome): Ran {
  const results = action.results ?? {};
  const ran: Ran = { id, outcome, action };
  if (isPlain(results.sealed)) {
    ran.opened = openSealed(results.sealed as unknown as Sealed, CLIENT.privateKey, id);
    if (ran.opened.ok) ran.data = ran.opened.data as Record<string, unknown>;
    else ran.error = ran.opened.error;
  } else if (isPlain(results.error)) {
    ran.error = { code: String(results.error.code), ...(typeof results.message === "string" ? { message: results.message } : {}) };
  } else if (action.status === "success") {
    ran.data = results;
  }
  return ran;
}

/** An answer as the explorer reads it: the sealed part opened with its key. */
export function openAnswer(id: string, answer: EphemeralAnswer, privateKey: Uint8Array = CLIENT.privateKey): Executed {
  const executed: Executed = { id, answer };
  if (answer.sealed) {
    executed.opened = openSealed(answer.sealed, privateKey, id);
    if (executed.opened.ok) executed.data = executed.opened.data as Record<string, unknown>;
    else executed.error = executed.opened.error;
  }
  return executed;
}

export function setup(links: Record<string, Link> = { "lnk-1": baseLink() }, { allowWrites = false, existing, undeletable, uploadMaxBytes, permissions = DEFAULT_LINK_PERMISSIONS, linkRole = { accountId: ROLE_ACCOUNT }, sts = async () => SESSION, store: given, sealMaxBytes, now = Date.now, ...fakeOptions }: SetupOptions = {}) {
  const fake = fakePlatform(links, fakeOptions);
  const recording = recordingStore(existing, undeletable);
  const store = given ?? recording.store;
  const assumed: AssumeRoleRequest[] = [];
  const warnings: string[] = [];
  const logs: string[] = [];
  const assumeRole: AssumeRole = async (request) => (assumed.push(request), sts(request));
  const config: HandlerConfig = { specifications: [...DEFAULT_SPECIFICATIONS], allowWrites, uploadMaxBytes, permissions, linkRole, warn: (text) => void warnings.push(text) };
  const handler: BrowserActionHandler = createBrowserActionHandler({ platform: fake.platform, store, config, assumeRole, log: (text) => void logs.push(text), claimSettleMs: 0, ...(sealMaxBytes ? { sealMaxBytes } : {}) });
  const ephemeral: EphemeralActionHandler = createEphemeralActionHandler({ platform: fake.platform, store, config, assumeRole, log: (text) => void logs.push(text), now, ...(sealMaxBytes ? { sealMaxBytes } : {}) });

  /** Stores a `pending` action as the explorer creates it (a fresh reply key for a read) and returns its id. */
  function create(slug: string, parameters: Record<string, unknown> = {}, { linkId = "lnk-1", action = {}, replyKey = true }: RunOptions = {}): string {
    const id = action.id ?? nextActionId();
    const withKey = replyKey && isBrowserAction(slug) && SEALED_ACTIONS.has(slug) ? { ...parameters, reply_key: CLIENT.replyKey } : parameters;
    fake.actions.set(id, { id, link_id: linkId, status: "pending", specification_id: SPEC_ID[slug] ?? "as-unknown", parameters: withKey, results: {}, created_by: "u-1", ...action });
    return id;
  }

  /** Creates the action, delivers its notification to the worker, and reads what it left. */
  async function run(slug: string, parameters: Record<string, unknown> = {}, options: RunOptions = {}): Promise<Ran> {
    const linkId = options.linkId ?? "lnk-1";
    const id = create(slug, parameters, options);
    const outcome = await handler(notificationOf(id, slug, linkId, fake.actions.get(id)!.parameters ?? {}, options.notification));
    return readAction(id, fake.actions.get(id)!, outcome);
  }

  /**
   * Stores an ephemeral action as service-api leaves it on `POST …/execute {reply_key}`: created by
   * `u-1` with its parameters alone, moved to `in_progress` just now with the fingerprint of the
   * execute call's reply key in its results. Returns its id and the delivery service-api sends for
   * it, which carries that reply key.
   */
  function startExecution(slug: string, parameters: Record<string, unknown> = {}, { linkId = "lnk-1", action = {}, notification = {}, keyPair = CLIENT }: ExecuteOptions = {}) {
    const id = action.id ?? nextActionId();
    fake.actions.set(id, { id, link_id: linkId, status: "in_progress", specification_id: SPEC_ID[slug] ?? "as-unknown", parameters, results: { reply_key_sha256: fingerprintOf(keyPair.replyKey) }, created_by: "u-1", updated_at: new Date(now()).toISOString(), ...action });
    return { id, payload: executionOf(id, slug, linkId, parameters, { reply_key: keyPair.replyKey, ...notification }) };
  }

  /** Starts an execution, delivers it to the worker, and opens what it answered with the execute call's private key. */
  async function execute(slug: string, parameters: Record<string, unknown> = {}, options: ExecuteOptions = {}): Promise<Executed> {
    const { id, payload } = startExecution(slug, parameters, options);
    return openAnswer(id, await ephemeral(payload), (options.keyPair ?? CLIENT).privateKey);
  }

  return { ...fake, handler, ephemeral, run, create, execute, startExecution, calls: recording.calls, assumed, warnings, logs };
}
