/**
 * The S3 browser's operations: custom actions of the aws-s3-bucket service's `connect` link
 * (aws-s3-bucket/specs/links/connect/actions/*.json.tpl). The explorer creates one on the link
 * (`POST /link/{id}/action`); service-api notifies the agent, which hands this worker the action's
 * context, already unwrapped from its `{ notification }` document:
 *
 *   `{ id, action: "service:action:create" | "service:action:update", specification: { id, slug },
 *      link: { id, ... }, service: { ... }, parameters, ... }`
 *
 * Only `id` (the action), `link.id` and `specification.slug` (which route) are taken from it; the
 * action, its specification and its parameters are read back from service-api (browserAction.ts).
 */
export const BROWSER_ACTIONS = ["list-objects", "search-objects", "head-object", "presign-download", "presign-upload", "delete-object", "delete-folder"] as const;
export type Action = (typeof BROWSER_ACTIONS)[number];

/**
 * The reads, whose results are sealed to the requester's `reply_key`. A delete's result holds no
 * data (the key or folder, already in its parameters, whether it was deleted and, for a folder, how
 * many objects) and is kept in clear: its approval can outlive the tab that asked for it, and with
 * it the reply key's private key.
 */
export const SEALED_ACTIONS: ReadonlySet<Action> = new Set<Action>(["list-objects", "search-objects", "head-object", "presign-download", "presign-upload"]);

/**
 * The actions whose specifications declare `execution: { mode: "ephemeral" }` (ephemeral.ts): the
 * reads. Creating one only asks for the permission; each run is a synchronous execution whose sealed
 * answer goes back in the same call and is never stored. Their parameters carry no `reply_key`: it
 * comes with each execution. The deletes stay durable: their outcome is kept on the action.
 */
export const EPHEMERAL_ACTIONS: ReadonlySet<Action> = SEALED_ACTIONS;

/** The deletes: results in clear, and a claim that settles before it runs (a duplicate delete is not harmless). */
export const DELETE_ACTIONS: ReadonlySet<Action> = new Set<Action>(["delete-object", "delete-folder"]);

/** How a presign-download link tells the browser to treat the file: save it, or show it as plain text. */
export const DISPOSITIONS = ["attachment", "inline"] as const;
export type Disposition = (typeof DISPOSITIONS)[number];
/** The longest text `search-objects` looks for in a name. */
export const QUERY_MAX = 128;

export interface Command {
  action: Action;
  prefix: string;
  /** list-objects: S3's continuation token. search-objects: the last key the previous call looked at. */
  token?: string;
  /** list-objects: the page size. search-objects: how many matches end the call. */
  limit: number;
  key?: string;
  /** search-objects only: the text a file's or folder's name must contain, whatever its case. */
  query?: string;
  /** presign-download only: `attachment` (the default) or `inline`, a short-lived link that shows the file as plain text. */
  disposition?: Disposition;
  /** presign-upload only: the exact size in bytes of the file the upload is for. */
  size?: number;
  /** presign-upload only: the content type S3 stores for the object. */
  content_type?: string;
  /** The reads only: the X25519 public key the result is sealed to (seal.ts). */
  reply_key?: string;
}

/** The operations that take a `prefix` (a folder) instead of a `key` (an object). */
export const FOLDER_ACTIONS: ReadonlySet<Action> = new Set<Action>(["list-objects", "search-objects", "delete-folder"]);

/** A refusal the caller can act on; `status` follows HTTP semantics for the explorer's messages. */
export class CommandError extends Error {
  constructor(message: string, readonly status: number, readonly code = "BAD_REQUEST") {
    super(message);
    this.name = "CommandError";
  }
}

/** S3's limit on a key, in UTF-8 bytes. */
const KEY_MAX = 1024;

/** Parameters each action accepts; anything else is refused, as the schemas do (additionalProperties: false). */
export const ACTION_FIELDS: Record<Action, string[]> = {
  "list-objects": ["prefix", "token", "limit", "reply_key"],
  "search-objects": ["prefix", "query", "token", "limit", "reply_key"],
  "head-object": ["key", "reply_key"],
  "presign-download": ["key", "disposition", "reply_key"],
  "presign-upload": ["key", "size", "content_type", "reply_key"],
  "delete-object": ["key"],
  "delete-folder": ["prefix"],
};
/** A media type without parameters, as a browser reports a file's: `text/csv`, `application/pdf`. */
const CONTENT_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}$/;
/** A reply key's form: an X25519 public key, 32 bytes in base64url without padding. Whether it is a usable point is seal.ts's checkReplyKey. */
export const REPLY_KEY = /^[A-Za-z0-9_-]{43}$/;

const bytes = (value: string) => Buffer.byteLength(value, "utf8");

export function isBrowserAction(slug: unknown): slug is Action {
  return typeof slug === "string" && (BROWSER_ACTIONS as readonly string[]).includes(slug);
}

/** The parameters of an ephemeral action: the action's fields without `reply_key`, which comes with each execution. */
export function ephemeralFields(action: Action): string[] {
  return ACTION_FIELDS[action].filter((field) => field !== "reply_key");
}

/** An ephemeral execution's own inputs: the reply key it carries beside the action's parameters. */
export interface ExecutionInputs {
  replyKey: unknown;
}

/**
 * An action's parameters as the action specifications define them: only the declared fields,
 * with the rules the schemas cannot say (a key is not a folder, fits S3's limit in bytes, …).
 * A durable action's come from the action as service-api returns it; an ephemeral execution's
 * (`execution` given) from the delivery, once their digest matched the execution service-api
 * recorded, with the reply key taken from the execution and never from the parameters.
 */
export function parseParameters(action: Action, raw: unknown, execution?: ExecutionInputs): Command {
  const input = raw === undefined || raw === null ? {} : raw;
  if (typeof input !== "object" || Array.isArray(input)) throw new CommandError("parameters must be an object", 400);
  const body = input as Record<string, unknown>;
  const fields = execution ? ephemeralFields(action) : ACTION_FIELDS[action];
  const extra = Object.keys(body).filter((field) => !fields.includes(field));
  if (extra.length) throw new CommandError(`unexpected parameter(s): ${extra.join(", ")}`, 400);

  const prefix = body.prefix === undefined || body.prefix === null ? "" : body.prefix;
  if (typeof prefix !== "string" || prefix.startsWith("/") || bytes(prefix) > KEY_MAX) throw new CommandError("prefix must be a relative key prefix", 400);

  const limit = body.limit === undefined || body.limit === null ? 200 : Number(body.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new CommandError("limit must be an integer between 1 and 1000", 400);

  const token = body.token === undefined || body.token === null || body.token === "" ? undefined : String(body.token);

  let key: string | undefined;
  if (!FOLDER_ACTIONS.has(action)) {
    key = typeof body.key === "string" ? body.key : undefined;
    if (!key || key.startsWith("/") || key.endsWith("/") || bytes(key) > KEY_MAX) throw new CommandError(`key is required (a relative object key, not a folder, of at most ${KEY_MAX} bytes)`, 400);
  }
  // A folder to delete is always named: never the link's root by omission, as an absent list prefix is.
  if (action === "delete-folder" && (!prefix || !prefix.endsWith("/"))) throw new CommandError(`prefix is required (a relative folder prefix ending in /, of at most ${KEY_MAX} bytes)`, 400);
  const command: Command = { action, prefix, token, limit, key };
  if (action === "search-objects") {
    const query = body.query;
    if (typeof query !== "string" || !query.trim() || query.length > QUERY_MAX) throw new CommandError(`query is required (the text to look for, up to ${QUERY_MAX} characters)`, 400);
    command.query = query;
    // The token is where the last call stopped: a key under the folder searched, and nothing else.
    if (token !== undefined && (bytes(token) > KEY_MAX || !token.startsWith(prefix))) throw new CommandError("token must be the next_token of a search of this prefix", 400);
  }
  if (action === "presign-upload") {
    // S3 replaces `${filename}` in a POST's key with the name of the file sent: the key would not be the one signed for.
    if (key!.includes("${filename}")) throw new CommandError("key may not contain ${filename}", 400);
    const size = body.size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new CommandError("size is required (the file's size in bytes)", 400);
    command.size = size;
    const contentType = body.content_type === undefined || body.content_type === null || body.content_type === "" ? undefined : body.content_type;
    if (contentType !== undefined && (typeof contentType !== "string" || !CONTENT_TYPE.test(contentType))) throw new CommandError("content_type must be a media type such as text/csv", 400);
    command.content_type = contentType;
  }
  if (action === "presign-download") {
    const disposition = body.disposition === undefined ? "attachment" : body.disposition;
    if (!(DISPOSITIONS as readonly unknown[]).includes(disposition)) throw new CommandError(`disposition must be one of ${DISPOSITIONS.join(", ")}`, 400);
    command.disposition = disposition as Disposition;
  }
  if (SEALED_ACTIONS.has(action)) {
    const replyKey = execution ? execution.replyKey : body.reply_key;
    if (typeof replyKey !== "string" || !REPLY_KEY.test(replyKey)) throw new CommandError("reply_key is required (the X25519 public key the result is sealed to, 43 base64url characters)", 400);
    command.reply_key = replyKey;
  }
  return command;
}
