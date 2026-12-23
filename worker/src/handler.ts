/**
 * The S3 browser's checks and operations, which browserAction.ts and syncAction.ts run for every action:
 * the user who created the action holds the link's permission for it (checkPermission), the link
 * is open (checkOpen), writes are on and fit (checkWrites), the bucket comes only from the link's
 * service (locateBucket) and stays under its `path_prefix`, S3 is opened only with a short session of
 * the link's own IAM role (openBucket), and no credential leaves in an error (scrub).
 */
import { type Action, type Command, CommandError, FOLDER_ACTIONS } from "./protocol";
import { type Link, type Platform, PlatformError, resolveBucket } from "./platform";
import { type AssumeRole, type LinkRoleConfig, ROLE_SESSION_SECONDS, linkRoleArn, roleSessionName } from "./role";
import { type ObjectStore, type StaticCredentials, StoreError, type Target, redact } from "./s3";

export interface HandlerConfig {
  /** Accepted specification slugs of a link's service; a trailing `*` matches a prefix. */
  specifications: string[];
  /** `presign-upload`, `delete-object` and `delete-folder` only when true. */
  allowWrites: boolean;
  /** The largest file `presign-upload` signs a form for, in bytes (DEFAULT_UPLOAD_MAX_BYTES when unset). */
  uploadMaxBytes?: number;
  /** The account (and partition) the links' IAM roles live in. Without an account the worker leaves every action alone. */
  linkRole?: LinkRoleConfig;
  /** Where STS failures go (stderr by default). */
  warn?: (message: string) => void;
}

/** `path_prefix` as a key prefix: empty stays empty, anything else ends with `/`. */
export function normalisePathPrefix(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  return value.endsWith("/") ? value : `${value}/`;
}

const WRITE_LEVELS = new Set(["write", "read-write"]);
/** The operations that change the bucket: off unless the worker allows writes, and only on a link that can write. */
export const WRITE_ACTIONS: ReadonlySet<Action> = new Set<Action>(["presign-upload", "delete-object", "delete-folder"]);
/** 100 MiB: one form, one request; larger files need a multipart upload, which this worker does not sign. */
export const DEFAULT_UPLOAD_MAX_BYTES = 104_857_600;
/** The most objects one delete-folder deletes: what one DeleteObjects request takes. A larger folder is refused whole. */
export const FOLDER_DELETE_MAX_OBJECTS = 1000;

/**
 * The services permission the user who created the action needs on the link, per operation: the
 * one that reads a link for reading its bucket, the one that changes a link for changing it.
 * service-api checks neither: creating a link action needs only `service:action:create`.
 */
export const LINK_PERMISSION: Record<Action, string> = {
  "list-objects": "service:link:read",
  "search-objects": "service:link:read",
  "head-object": "service:link:read",
  "presign-download": "service:link:read",
  "presign-upload": "service:link:write",
  "delete-object": "service:link:write",
  "delete-folder": "service:link:write",
};

/** The statuses of a link that may be browsed: `updating` too, since an update of the link does not close its bucket. */
export const OPEN_LINK_STATUSES: ReadonlySet<string> = new Set(["active", "updating"]);

/**
 * The user who created the action holds the services permission this operation needs, at the
 * link's own NRN: the same check the services API makes to read or change the link. A check that
 * cannot be made refuses, as a worker failure.
 */
export async function checkPermission(platform: Platform, command: Pick<Command, "action">, link: Link, linkId: string, actorId: string): Promise<void> {
  const permission = LINK_PERMISSION[command.action];
  if (typeof link.entity_nrn !== "string" || !link.entity_nrn) throw new CommandError(`link ${linkId} has no NRN to check permissions at`, 403, "LINK_ACCESS_DENIED");
  let granted: boolean;
  try {
    granted = await platform.isActionGranted(actorId, permission, link.entity_nrn);
  } catch (error) {
    if (error instanceof PlatformError && error.code === "NO_CREDENTIALS") throw error;
    throw new PlatformError(`the permission of user ${actorId} on link ${linkId} could not be checked (${(error as Error)?.message ?? String(error)})`, 502, "PERMISSION_CHECK_FAILED");
  }
  if (!granted) throw new CommandError(`user ${actorId} may not ${command.action} on link ${linkId}: it needs ${permission} on the link`, 403, "LINK_ACCESS_DENIED");
}

/** The link is active (or being updated). Every link of the service can be browsed: there is no per-link switch. */
export function checkOpen(link: Link, linkId: string): Link {
  if (!OPEN_LINK_STATUSES.has(String(link.status ?? ""))) throw new CommandError(`link ${linkId} is not active (status ${link.status ?? "unknown"})`, 409, "LINK_NOT_READY");
  return link;
}

/** Writes are on for this worker, and an upload fits: checked before any lookup. */
export function checkWrites(command: Command, config: HandlerConfig): void {
  if (WRITE_ACTIONS.has(command.action) && !config.allowWrites) throw new CommandError("writes are disabled on this worker (S3_BROWSER_ALLOW_WRITES=1 enables them)", 405, "WRITES_DISABLED");
  const uploadMaxBytes = config.uploadMaxBytes ?? DEFAULT_UPLOAD_MAX_BYTES;
  if (command.action === "presign-upload" && command.size! > uploadMaxBytes) throw new CommandError(`the file is ${command.size} bytes; this worker signs uploads of up to ${uploadMaxBytes} bytes`, 413, "UPLOAD_TOO_LARGE");
}

/**
 * Reads and writes stay under the link's `path_prefix`, and a folder delete strictly inside it;
 * writes need a write access level.
 */
function checkScope(command: Command, link: Link, linkId: string): void {
  const attributes = link.attributes ?? {};
  const pathPrefix = normalisePathPrefix(attributes.path_prefix);
  if (pathPrefix) {
    const folder = FOLDER_ACTIONS.has(command.action);
    const scoped = folder ? command.prefix : command.key!;
    if (folder && !command.prefix) command.prefix = pathPrefix;
    else if (!scoped.startsWith(pathPrefix)) throw new CommandError(`${folder ? "prefix" : "key"} is outside the link's path prefix ${pathPrefix}`, 403, "OUTSIDE_PREFIX");
  }
  // Without a path prefix the root is the bucket's, which no folder prefix (never empty) can be.
  if (command.action === "delete-folder" && command.prefix === pathPrefix) throw new CommandError(`prefix is the link's root ${pathPrefix}: the S3 browser never deletes a link's whole folder`, 403, "ROOT_NOT_ALLOWED");
  if (WRITE_ACTIONS.has(command.action) && !WRITE_LEVELS.has(String(attributes.access_level ?? ""))) throw new CommandError(`link ${linkId} does not allow writes (access level ${String(attributes.access_level ?? "unknown")})`, 403, "WRITE_NOT_ALLOWED");
}

/** The worker's own AWS identity is missing or broken: not the link's doing. */
const WORKER_CREDENTIAL_ERRORS = new Set(["CredentialsProviderError", "ExpiredToken", "InvalidClientTokenId", "InvalidAccessKeyId", "SignatureDoesNotMatch"]);

/**
 * An STS failure: AccessDenied (the role does not trust this worker, or does not exist) is a
 * refusal the installer can fix; anything else is a failed call. Not by HTTP status: STS answers
 * the worker's own invalid credentials with a 403 too. STS's message names the worker's own
 * identity (its assumed-role ARN and account), so it goes to the worker's log, never the result.
 */
function assumeRoleError(error: unknown, linkId: string, roleArn: string, warn: (message: string) => void): Error {
  const e = error as { name?: string; message?: string };
  const name = typeof e?.name === "string" && e.name ? e.name : "Error";
  warn(`[s3-browser] STS AssumeRole ${roleArn} for link ${linkId} failed: ${name}: ${e?.message ?? String(error)}`);
  if (name === "AccessDenied") return new CommandError(`this worker may not assume role ${roleArn} of link ${linkId} (is the worker's role a trusted principal of the link's role, and does the role exist?)`, 403, "LINK_ROLE_DENIED");
  return new StoreError(`STS AssumeRole for link ${linkId} failed: ${name} (details in the worker's log)`, WORKER_CREDENTIAL_ERRORS.has(name) ? 500 : 502, name);
}

/** Where a link's bucket is, and the role that opens it. */
export interface BucketPlace {
  roleArn: string;
  bucket: string;
  region: string;
}

/**
 * The link's role, never its keys: the application's access key is not read, and the worker has no
 * way to use it. The role is rebuilt from the link id in the configured account, never taken from
 * the link (a recorded `role_arn` that differs is refused). A link with no recorded role is
 * refused: the service creates the role only while the installation lists the S3 browser's
 * principal in link_role_trusted_principals, and a link made before that gets it on its next update.
 * The bucket comes from the link's service only. Nothing here reaches AWS.
 */
export async function locateBucket(platform: Platform, config: HandlerConfig, link: Link, linkId: string): Promise<BucketPlace> {
  const recorded = link.attributes?.role_arn;
  if (typeof recorded !== "string" || !recorded) throw new CommandError(`the S3 browser is not configured for link ${linkId}: the link has no IAM role yet. The service creates it when the link is created or updated while the installation trusts the S3 browser (link_role_trusted_principals); an existing link gets it on its next update`, 409, "LINK_ROLE_MISSING");
  const roleArn = linkRoleArn(linkId, config.linkRole);
  if (!roleArn) throw new CommandError(`link ${linkId} is browsed through an IAM role, but this worker has no valid link role account (S3_BROWSER_LINK_ROLE_ACCOUNT_ID)`, 409, "LINK_ROLE_NOT_CONFIGURED");
  if (recorded !== roleArn) throw new CommandError(`link ${linkId} records role ${recorded}, not ${roleArn}`, 403, "LINK_ROLE_MISMATCH");
  if (link.service_id === undefined || link.service_id === null || link.service_id === "") throw new CommandError(`link ${linkId} has no service`, 409, "LINK_NOT_READY");
  const { bucket, region } = await resolveBucket(platform, String(link.service_id), config.specifications);
  return { roleArn, bucket, region };
}

/** The link's role assumed, only after every link check passed, for one short session named after the action. */
export async function openBucket({ roleArn, bucket, region }: BucketPlace, command: Command, config: HandlerConfig, secrets: string[], assumeRole: AssumeRole, link: Link, linkId: string, actionId: string): Promise<Target> {
  checkScope(command, link, linkId);
  let credentials: StaticCredentials;
  const requestedAt = Date.now();
  try {
    credentials = await assumeRole({ roleArn, sessionName: roleSessionName(actionId), durationSeconds: ROLE_SESSION_SECONDS, region });
  } catch (error) {
    throw assumeRoleError(error, linkId, roleArn, config.warn ?? ((message: string) => console.error(message)));
  }
  // The session ends then at the latest: a presigned URL must not outlive it.
  credentials = { ...credentials, expiration: credentials.expiration ?? new Date(requestedAt + ROLE_SESSION_SECONDS * 1000) };
  // Known to the caller's scrubber from here on, whatever fails next.
  for (const value of [credentials.accessKeyId, credentials.secretAccessKey, credentials.sessionToken]) if (typeof value === "string" && value) secrets.push(value);
  return { bucket, region, credentials };
}

/** A durable action's target: the link's bucket, located and opened. */
export async function resolveRole(platform: Platform, command: Command, config: HandlerConfig, secrets: string[], assumeRole: AssumeRole, link: Link, linkId: string, actionId: string): Promise<Target> {
  return openBucket(await locateBucket(platform, config, link, linkId), command, config, secrets, assumeRole, link, linkId, actionId);
}

/** The same error with every secret removed from its message. */
export function scrub(error: unknown, secrets: string[]): unknown {
  if (error instanceof CommandError) return new CommandError(redact(error.message, secrets), error.status, error.code);
  if (error instanceof PlatformError) return new PlatformError(redact(error.message, secrets), error.status, error.code);
  if (error instanceof StoreError) return new StoreError(redact(error.message, secrets), error.status, error.code);
  const e = error as { message?: string };
  return new Error(redact(e?.message ?? String(error), secrets));
}

export interface ErrorDetail {
  status: number;
  code: string;
  message: string;
}

/** An error as the requester reads it (sealed): an HTTP-like status, a code and the message. */
export function describe(error: unknown): ErrorDetail {
  if (error instanceof CommandError || error instanceof PlatformError || error instanceof StoreError) return { status: error.status, code: error.code, message: error.message };
  const e = error as { message?: string };
  return { status: 500, code: "WORKER", message: e?.message ?? String(error) };
}

/** What a delete-object result says once S3 accepted the delete. */
export const DELETED_MESSAGE = "Delete requested. S3 does not say whether the key existed; the bucket is versioned, so earlier versions are kept.";

/** The form for one upload; a key that already holds an object is refused, so an upload never replaces a file. */
async function presignUpload(store: ObjectStore, command: Command, target: Target): Promise<unknown> {
  if (await store.exists(target, command.key!)) throw new CommandError(`${command.key} already exists; delete it first to replace it`, 409, "OBJECT_EXISTS");
  return store.presignUpload(target, command.key!, command.size!, command.content_type);
}

/** What a folder delete adds once S3 deleted something: on a versioned bucket nothing is gone for good. */
const RECOVERABLE = "If the bucket is versioned, S3 kept their earlier versions behind delete markers: they can be restored from the bucket's versions.";

const objects = (count: number) => `${count} object${count === 1 ? "" : "s"}`;

/**
 * Every object under the folder, at any depth (its subfolders and its own marker), in one
 * DeleteObjects request; a folder with more than FOLDER_DELETE_MAX_OBJECTS is refused whole, before
 * anything is deleted. The result counts and never names a key. An object written under the folder
 * after it was listed stays.
 */
async function deleteFolder(store: ObjectStore, command: Command, target: Target): Promise<Record<string, unknown>> {
  const { prefix } = command;
  const { keys, more } = await store.listKeys(target, prefix, FOLDER_DELETE_MAX_OBJECTS);
  if (more) throw new CommandError(`the folder holds more than ${FOLDER_DELETE_MAX_OBJECTS} objects; delete its subfolders first`, 409, "TOO_MANY_OBJECTS");
  if (!keys.length) return { prefix, status: "deleted", deleted: 0, failed: 0, message: "The folder was already empty: nothing was deleted." };
  const codes = await store.deleteKeys(target, keys);
  const failed = codes.length;
  const deleted = keys.length - failed;
  if (!failed) return { prefix, status: "deleted", deleted, failed, message: `Deleted ${objects(deleted)}. ${RECOVERABLE}` };
  // S3's codes only (AccessDenied, InternalError, …): its messages, like the keys, stay out.
  const message = `${failed} of ${objects(keys.length)} could not be deleted (${[...new Set(codes)].sort().join(", ")}); ${deleted} ${deleted === 1 ? "was" : "were"} deleted.${deleted ? ` ${RECOVERABLE}` : ""}`;
  return { prefix, status: "failed", deleted, failed, message, error: { code: "NOT_ALL_DELETED" } };
}

/** Runs one operation on the link's bucket, with the link's session. */
export async function runOnTarget(store: ObjectStore, command: Command, target: Target): Promise<unknown> {
  switch (command.action) {
    case "list-objects":
      return store.list(target, command.prefix, command.token, command.limit);
    case "search-objects":
      return store.search(target, command.prefix, command.query!, command.token, command.limit);
    case "head-object":
      return store.head(target, command.key!);
    case "presign-download":
      return store.presign(target, command.key!, command.disposition);
    case "presign-upload":
      return presignUpload(store, command, target);
    case "delete-object":
      // S3 answers a delete the same whether the key existed or not; on the versioned bucket it adds a delete marker.
      await store.delete(target, command.key!);
      return { key: command.key!, status: "deleted", message: DELETED_MESSAGE };
    case "delete-folder":
      return deleteFolder(store, command, target);
  }
}
