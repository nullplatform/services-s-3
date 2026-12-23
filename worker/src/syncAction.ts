/**
 * The S3 browser's reads as SYNC link actions whose result is not persisted: their specifications declare
 * `"annotations": { "execution": "sync", "persist_result": false, "timeout_ms": … }`
 * (aws-s3-bucket/specs/links/connect/actions). The explorer creates the action with its parameters
 * alone, no reply key among them; service-api does not notify the agent when it becomes `pending`
 * (after any approval). Whenever its creator wants the answer, from any tab, the explorer makes a
 * fresh X25519 key pair and calls `POST /link/{id}/action/{id}/execute` with
 * `{ execution_input: { reply_key } }`: in one step service-api moves the action from `pending` to
 * `in_progress` (one caller wins) and stores that input on it (`results.execution_input`), then
 * delivers it here synchronously. The delivery carries identifiers only:
 *
 *   `{ id, action: "service:action:execute", specification: { id, slug }, link: { id, specification: { id, slug } },
 *      service: { id, specification: { id, slug } }, created_by, requested_by, ... }`
 *
 * The answer goes back on stdout in the same call, and nowhere else: never a PATCH of the action.
 *
 *   `{ "sealed": {v,epk,iv,ct} }`  or  `{ "error": { "code": "NO_SUCH_KEY" }, "sealed"?: {...} }`
 *
 * `code` is always `^[A-Z][A-Z0-9_]{0,63}$`; the details, like the data, are only inside `sealed`.
 * The delivery only says WHICH action to answer: everything else is read from service-api. Per
 * delivery, failing closed:
 *
 *   a. a worker without a link role account answers LINK_ROLE_NOT_CONFIGURED without a call; a
 *      delivery without a valid action id, link id or requester answers BAD_REQUEST without a call.
 *   b. an action id is taken in this process before the first await: one execution per action.
 *   c. verify, from service-api only (`GET /link/{id}/action/{id}`): the action is this link's and
 *      `in_progress`; it was created by the user the delivery names as `requested_by`; its
 *      `results.execution_input.reply_key` has a reply key's form (43 base64url characters,
 *      BAD_REQUEST otherwise); its specification is the link specification's own action of one of the
 *      four reads and declares `execution: sync` and `persist_result: false` (ACTION_NOT_SYNC
 *      otherwise); it moved to `in_progress` no longer ago than that specification's `timeout_ms`
 *      plus CLOCK_SKEW_MS; the link is active (or updating). A refusal here answers its code alone.
 *   d. the reply key is usable (seal.ts), and the parameters follow the action's rules (protocol.ts,
 *      as a sync read's: no reply key among them).
 *   e. `/authz`: the action's creator holds LINK_PERMISSION[slug] at the link's NRN.
 *   f. the link's own IAM role, as for a durable action (handler.ts), then the operation.
 *   g. the answer, or from (d) on a failure's details, is sealed to the action's reply key (seal.ts
 *      v1, bound to the action id), never to one the delivery carries.
 *
 * Nothing of the parameters, the reply key or the answer is logged.
 */
import { type HandlerConfig, checkOpen, checkPermission, checkWrites, describe, resolveRole, runOnTarget, scrub } from "./handler";
import { actionSpecificationOf, codeOf, hasLinkRoleAccount, logText } from "./browserAction";
import type { ActionSpecification, Link, LinkAction, Platform } from "./platform";
import { type Action, CommandError, REPLY_KEY, SYNC_ACTIONS, isBrowserAction, isSyncReadSpecification, parseParameters } from "./protocol";
import { type AssumeRole, createAssumeRole } from "./role";
import type { ObjectStore } from "./s3";
import { SEALED_MAX_BYTES, type Sealed, checkReplyKey, seal } from "./seal";

/** The action service-api delivers a sync execution under. */
export const EXECUTE_ACTION = "service:action:execute";

/** The form of an answer's `error.code`. */
export const WIRE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The longest service-api waits for an answer: a sync specification's `timeout_ms` is at most this. */
export const EXECUTION_TIMEOUT_MAX_MS = 22_000;

/** How long service-api waits when a sync specification names no `timeout_ms`. */
export const EXECUTION_TIMEOUT_DEFAULT_MS = 15_000;

/** How far apart this worker's clock and service-api's may be when the action's age is checked. */
export const CLOCK_SKEW_MS = 5_000;

const ID = /^[A-Za-z0-9-]{1,64}$/;
const record = (x: unknown): Record<string, unknown> | undefined => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined);

/** Whether a payload is a sync execution: by its action alone, so that none ever reaches the durable route or bash. */
export function isSyncPayload(payload: Record<string, unknown>): boolean {
  return payload.action === EXECUTE_ACTION;
}

/** What the worker answers an execution with, on stdout: the only place the answer ever is. */
export interface SyncAnswer {
  /** Present when it failed: a code, never a message. */
  error?: { code: string };
  /** The data, or the failure's details. */
  sealed?: Sealed;
}

export type SyncActionHandler = (payload: Record<string, unknown>) => Promise<SyncAnswer>;

export interface SyncActionOptions {
  platform: Platform;
  store: ObjectStore;
  config: HandlerConfig;
  assumeRole?: AssumeRole;
  /** The worker's log (stderr): ids, slugs and codes only. */
  log?: (text: string) => void;
  /** The most bytes of plaintext one sealed answer holds (SEALED_MAX_BYTES); the tests lower it. */
  sealMaxBytes?: number;
  /** The worker's clock, for the action's age; the tests move it. */
  now?: () => number;
}

/**
 * A code in WIRE_CODE's form: the worker's own codes already are; an AWS error name
 * (`NoSuchKey`, `AccessDenied`) is turned into its upper snake case (`NO_SUCH_KEY`). The original
 * code stays in the sealed details.
 */
export function wireCode(code: string): string {
  if (WIRE_CODE.test(code)) return code;
  const snake = code
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^[^A-Z]+/, "")
    .slice(0, 64);
  return WIRE_CODE.test(snake) ? snake : "WORKER";
}

/** How long service-api waits for this specification's answer: its `timeout_ms`, or service-api's default without a valid one. */
export function executionTimeoutOf(specification: ActionSpecification): number {
  const value = record(specification.annotations)?.timeout_ms;
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= EXECUTION_TIMEOUT_MAX_MS ? value : EXECUTION_TIMEOUT_DEFAULT_MS;
}

/** What a delivery names: the action, its link and who asked for the execution. */
interface Delivery {
  actionId: string;
  linkId: string;
  requestedBy: string;
}

interface Verified {
  link: Link;
  action: LinkAction;
  slug: Action;
  /** The user service-api recorded as the action's creator, who asked for this execution. */
  createdBy: string;
  /** The reply key the execute call carried, as service-api stored it on the action. */
  replyKey: string;
}

/** The reply key, when it is one an answer can be sealed to. */
function usableReplyKey(value: string): string | undefined {
  try {
    checkReplyKey(value);
    return value;
  } catch {
    return undefined;
  }
}

export function createSyncActionHandler({ platform, store, config, assumeRole = createAssumeRole(), log = (text: string) => console.error(text), sealMaxBytes = SEALED_MAX_BYTES, now = Date.now }: SyncActionOptions): SyncActionHandler {
  // In this process, an action id is taken before the first await: a second delivery of the same
  // action while the first runs is refused. service-api runs each action once.
  const running = new Set<string>();

  /** The action, its specification and the link as service-api has them; see (c) above. */
  async function verify({ linkId, actionId, requestedBy }: Delivery): Promise<Verified> {
    const action = await platform.getLinkAction(linkId, actionId);
    // service-api reads an action by its id alone (ActionController.read): the link in the path only authorizes the read.
    if (String(action.link_id ?? "") !== linkId) throw new CommandError(`action ${actionId} is not an action of link ${linkId}`, 403, "NOT_A_BROWSER_ACTION");
    if (action.status !== "in_progress") throw new CommandError(`action ${actionId} is ${action.status ?? "unknown"}, not in_progress`, 409, "ACTION_NOT_IN_PROGRESS");
    const createdBy = action.created_by;
    if (typeof createdBy !== "string" || !createdBy) throw new CommandError(`action ${actionId} names no user who created it`, 403, "LINK_ACCESS_DENIED");
    if (createdBy !== requestedBy) throw new CommandError(`action ${actionId} was not created by the user who asked for this execution`, 403, "NOT_ACTION_CREATOR");
    // The reply key comes from the action, never from the delivery: service-api stored the execute call's input when it took the run.
    const replyKey = record(record(action.results)?.execution_input)?.reply_key;
    if (typeof replyKey !== "string" || !REPLY_KEY.test(replyKey)) throw new CommandError(`action ${actionId} holds no valid reply key for this execution`, 400, "BAD_REQUEST");

    const link = await platform.getLink(linkId);
    if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
    // By the specification's id, never by a slug the delivery carries; fresh when the cached copy is not one of these reads'.
    const specification = await actionSpecificationOf(platform, link.specification_id, action.specification_id, isSyncReadSpecification);
    const slug = specification?.slug;
    if (!isBrowserAction(slug) || !SYNC_ACTIONS.has(slug)) throw new CommandError(`action ${actionId} is not one of the link's sync S3 browser reads`, 403, "NOT_A_BROWSER_ACTION");
    if (!isSyncReadSpecification(specification)) throw new CommandError(`action ${actionId} is not a sync action whose result is not persisted`, 409, "ACTION_NOT_SYNC");
    // An execution service-api no longer waits for is never answered: the action moved to in_progress within the specification's timeout.
    const age = now() - (typeof action.updated_at === "string" ? Date.parse(action.updated_at) : Number.NaN);
    if (!(age >= -CLOCK_SKEW_MS && age <= executionTimeoutOf(specification!) + CLOCK_SKEW_MS)) throw new CommandError(`action ${actionId} is not within its execution's time window`, 409, "ACTION_EXPIRED");
    checkOpen(link, linkId);
    return { link, action, slug, createdBy, replyKey };
  }

  /** A failure: its code in clear, and its details sealed when there is a key to seal them to. */
  function failure(error: unknown, actionId: string, replyKey: string | undefined): SyncAnswer {
    const code = wireCode(codeOf(error));
    if (!replyKey) return { error: { code } };
    try {
      return { error: { code }, sealed: seal(replyKey, actionId, { ok: false, error: describe(error) }, { maxBytes: sealMaxBytes }) };
    } catch {
      // The details do not fit (a very long message): the code alone still tells the requester.
      return { error: { code } };
    }
  }

  async function run(delivery: Delivery): Promise<SyncAnswer> {
    const { linkId, actionId } = delivery;
    let verified: Verified;
    try {
      verified = await verify(delivery);
    } catch (error) {
      log(`[s3-browser] execution of action ${actionId} refused: ${logText(error)}`);
      return failure(error, actionId, undefined);
    }
    const { link, action, slug, createdBy, replyKey } = verified;
    // The only key anything is sealed to: the action's own.
    const bound = usableReplyKey(replyKey);
    const secrets: string[] = [];
    try {
      checkReplyKey(replyKey);
      const command = parseParameters(slug, action.parameters, { sync: true });
      checkWrites(command, config);
      await checkPermission(platform, command, link, linkId, createdBy);
      const target = await resolveRole(platform, command, config, secrets, assumeRole, link, linkId, actionId);
      const data = await runOnTarget(store, command, target);
      const sealed = seal(replyKey, actionId, { ok: true, data }, { maxBytes: sealMaxBytes });
      log(`[s3-browser] ${slug} execution of action ${actionId} success`);
      return { sealed };
    } catch (error) {
      const scrubbed = scrub(error, secrets);
      log(`[s3-browser] ${slug} execution of action ${actionId} failed: ${logText(scrubbed)}`);
      return failure(scrubbed, actionId, bound);
    }
  }

  return async (payload) => {
    const rawId = typeof payload.id === "string" ? payload.id : "";
    // Only a well-formed id is echoed to the log, or sealed to.
    const actionId = ID.test(rawId) ? rawId : "";
    // (a) Not the S3 browser's worker: no call at all.
    if (!hasLinkRoleAccount(config)) {
      log(`[s3-browser] execution of action ${actionId || "(no valid id)"} refused: this worker has no link role account (S3_BROWSER_LINK_ROLE_ACCOUNT_ID)`);
      return { error: { code: "LINK_ROLE_NOT_CONFIGURED" } };
    }
    const linkValue = record(payload.link)?.id;
    const linkId = typeof linkValue === "string" && ID.test(linkValue) ? linkValue : "";
    const requestedBy = typeof payload.requested_by === "string" ? payload.requested_by : "";
    if (!actionId || !linkId || !requestedBy) {
      log(`[s3-browser] execution of action ${actionId || "(no valid id)"} refused: the delivery names no valid action, link or requester`);
      return { error: { code: "BAD_REQUEST" } };
    }
    if (running.has(actionId)) return { error: { code: "ALREADY_TAKEN" } };
    running.add(actionId);
    try {
      return await run({ actionId, linkId, requestedBy });
    } finally {
      running.delete(actionId);
    }
  };
}
