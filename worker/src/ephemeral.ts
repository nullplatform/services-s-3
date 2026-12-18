/**
 * The S3 browser's reads as EPHEMERAL link actions: their specifications declare
 * `"annotations": { "execution": "ephemeral", "timeout_ms": … }` (aws-s3-bucket/specs/links/connect/actions).
 * The explorer creates the action with its parameters alone, no reply key among them; service-api
 * does not notify the agent when it becomes `pending` (after any approval). Whenever its creator
 * wants the answer, from any tab, the explorer makes a fresh X25519 key pair and calls
 * `POST /link/{id}/action/{id}/execute` with `{ reply_key }`: in one step service-api moves the
 * action from `pending` to `in_progress` (one caller wins) and stores the key's fingerprint on it
 * (`results.reply_key_sha256`, digest.ts), then delivers it here synchronously, keeping none of the
 * answer. The delivery carries identifiers and that reply key, never the parameters:
 *
 *   `{ id, action: "service:action:execute", specification: { id, slug }, link: { id, specification: { id, slug } },
 *      service: { id, specification: { id, slug } }, created_by, requested_by, parameters_digest, reply_key, ... }`
 *
 * The answer goes back on stdout in the same call, and nowhere else: never a PATCH of the action.
 *
 *   `{ "ok": true, "sealed": {v,epk,iv,ct} }`  or  `{ "ok": false, "code": "NO_SUCH_KEY", "sealed"?: {...} }`
 *
 * `code` is always `^[A-Z][A-Z0-9_]{0,63}$`; the details, like the data, are only inside `sealed`.
 * The delivery only says WHICH action to answer, and with which key: everything else is read from
 * service-api. Per delivery, failing closed:
 *
 *   a. a worker without a link role account answers LINK_ROLE_NOT_CONFIGURED without a call; a
 *      delivery without a valid action id, link id, requester, parameters digest or reply key (43
 *      base64url characters) answers BAD_REQUEST without a call.
 *   b. an action id is taken in this process before the first await: one execution per action.
 *   c. verify, from service-api only (`GET /link/{id}/action/{id}`): the action is this link's and
 *      `in_progress`; it was created by the user the delivery names as `requested_by`; the sha256 of
 *      the canonical JSON of its parameters, as service-api returns them, is the delivery's
 *      `parameters_digest` (digest.ts); its `results.reply_key_sha256` is the fingerprint of the
 *      delivery's `reply_key` (REPLY_KEY_MISMATCH otherwise), which binds the reply key to the
 *      action: the delivery cannot choose the key the answer is sealed to; its specification is the
 *      link specification's own action of one of the four reads and declares `execution: ephemeral`;
 *      it moved to `in_progress` no longer ago than that specification's `timeout_ms` plus
 *      CLOCK_SKEW_MS; the link is active (or updating). A refusal here answers its code alone.
 *   d. the reply key is usable (seal.ts), and the parameters follow the action's rules (protocol.ts,
 *      as an ephemeral read's: no reply key among them).
 *   e. `/authz`: the action's creator holds linkPermission(slug) at the link's NRN.
 *   f. the link's own IAM role, as for a durable action (handler.ts), then the operation.
 *   g. the answer, or from (d) on a failure's details, is sealed to the delivery's `reply_key`, the
 *      one (c) found bound to the action (seal.ts v1, bound to the action id).
 *
 * Nothing of the parameters, the reply key or the answer is logged.
 */
import { type HandlerConfig, checkOpen, checkPermission, checkWrites, describe, resolveRole, runOnTarget, scrub } from "./handler";
import { actionSpecificationOf, codeOf, hasLinkRoleAccount, logText } from "./browserAction";
import { parametersDigest, replyKeyFingerprint } from "./digest";
import type { ActionSpecification, Link, LinkAction, Platform } from "./platform";
import { type Action, CommandError, EPHEMERAL_ACTIONS, REPLY_KEY, isBrowserAction, isEphemeralSpecification, parseParameters } from "./protocol";
import { type AssumeRole, createAssumeRole } from "./role";
import type { ObjectStore } from "./s3";
import { SEALED_MAX_BYTES, type Sealed, checkReplyKey, seal } from "./seal";

/** The action service-api delivers an ephemeral execution under. */
export const EXECUTE_ACTION = "service:action:execute";

/** The form service-api accepts for an answer's `code`. */
export const WIRE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The longest service-api waits for an answer: an ephemeral specification's `timeout_ms` is at most this. */
export const EXECUTION_TIMEOUT_MAX_MS = 25_000;

/** How far apart this worker's clock and service-api's may be when the action's age is checked. */
export const CLOCK_SKEW_MS = 5_000;

const ID = /^[A-Za-z0-9-]{1,64}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const record = (x: unknown): Record<string, unknown> | undefined => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined);

/** Whether a payload is an ephemeral execution: by its action alone, so that none ever reaches the durable route or bash. */
export function isEphemeralPayload(payload: Record<string, unknown>): boolean {
  return payload.action === EXECUTE_ACTION;
}

/** What the worker answers an execution with, on stdout: the only place the answer ever is. */
export interface EphemeralAnswer {
  ok: boolean;
  code?: string;
  sealed?: Sealed;
}

export type EphemeralActionHandler = (payload: Record<string, unknown>) => Promise<EphemeralAnswer>;

export interface EphemeralActionOptions {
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
 * A code in the form service-api accepts: the worker's own codes already are; an AWS error name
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

/** How long service-api waits for this specification's answer: its `timeout_ms`, or the longest it ever waits. */
export function executionTimeoutOf(specification: ActionSpecification): number {
  const value = record(specification.annotations)?.timeout_ms;
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= EXECUTION_TIMEOUT_MAX_MS ? value : EXECUTION_TIMEOUT_MAX_MS;
}

/** What a delivery names: the action, its link, who asked for the execution, and with which digest and reply key. */
interface Delivery {
  actionId: string;
  linkId: string;
  requestedBy: string;
  digest: string;
  replyKey: string;
}

interface Verified {
  link: Link;
  action: LinkAction;
  slug: Action;
  /** The user service-api recorded as the action's creator, who asked for this execution. */
  createdBy: string;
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

export function createEphemeralActionHandler({ platform, store, config, assumeRole = createAssumeRole(), log = (text: string) => console.error(text), sealMaxBytes = SEALED_MAX_BYTES, now = Date.now }: EphemeralActionOptions): EphemeralActionHandler {
  // In this process, an action id is taken before the first await: a second delivery of the same
  // action while the first runs is refused. service-api runs each action once.
  const running = new Set<string>();

  /** The action, its specification and the link as service-api has them; see (c) above. */
  async function verify({ linkId, actionId, requestedBy, digest, replyKey }: Delivery): Promise<Verified> {
    const action = await platform.getLinkAction(linkId, actionId);
    // service-api reads an action by its id alone (ActionController.read): the link in the path only authorizes the read.
    if (String(action.link_id ?? "") !== linkId) throw new CommandError(`action ${actionId} is not an action of link ${linkId}`, 403, "NOT_A_BROWSER_ACTION");
    if (action.status !== "in_progress") throw new CommandError(`action ${actionId} is ${action.status ?? "unknown"}, not in_progress`, 409, "ACTION_NOT_IN_PROGRESS");
    const createdBy = action.created_by;
    if (typeof createdBy !== "string" || !createdBy) throw new CommandError(`action ${actionId} names no user who created it`, 403, "LINK_ACCESS_DENIED");
    if (createdBy !== requestedBy) throw new CommandError(`action ${actionId} was not created by the user who asked for this execution`, 403, "NOT_ACTION_CREATOR");
    // The parameters as service-api returns them are the ones that run: the digest says they are the ones the execution was started for.
    if (parametersDigest(action.parameters) !== digest) throw new CommandError(`the parameters of action ${actionId} are not the ones this execution was started for`, 403, "PARAMETERS_MISMATCH");
    // The reply key is the one service-api bound to the action when it started this execution: its fingerprint, stored in the same step.
    const fingerprint = record(action.results)?.reply_key_sha256;
    if (typeof fingerprint !== "string" || !DIGEST.test(fingerprint) || fingerprint !== replyKeyFingerprint(replyKey)) throw new CommandError(`the reply key of this execution is not the one bound to action ${actionId}`, 403, "REPLY_KEY_MISMATCH");

    const link = await platform.getLink(linkId);
    if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
    // By the specification's id, never by a slug the delivery carries; fresh when the cached copy is not ephemeral.
    const specification = await actionSpecificationOf(platform, link.specification_id, action.specification_id, isEphemeralSpecification);
    const slug = specification?.slug;
    if (!isBrowserAction(slug) || !EPHEMERAL_ACTIONS.has(slug)) throw new CommandError(`action ${actionId} is not one of the link's ephemeral S3 browser reads`, 403, "NOT_A_BROWSER_ACTION");
    if (!isEphemeralSpecification(specification)) throw new CommandError(`action ${actionId} is not an ephemeral action`, 409, "ACTION_NOT_EPHEMERAL");
    // An execution service-api no longer waits for is never answered: the action moved to in_progress within the specification's timeout.
    const age = now() - (typeof action.updated_at === "string" ? Date.parse(action.updated_at) : Number.NaN);
    if (!(age >= -CLOCK_SKEW_MS && age <= executionTimeoutOf(specification!) + CLOCK_SKEW_MS)) throw new CommandError(`action ${actionId} is not within its execution's time window`, 409, "ACTION_EXPIRED");
    checkOpen(link, linkId);
    return { link, action, slug, createdBy };
  }

  /** A failure: its code in service-api's form, and its details sealed when there is a key to seal them to. */
  function failure(error: unknown, actionId: string, replyKey: string | undefined): EphemeralAnswer {
    const code = wireCode(codeOf(error));
    if (!replyKey) return { ok: false, code };
    try {
      return { ok: false, code, sealed: seal(replyKey, actionId, { ok: false, error: describe(error) }, { maxBytes: sealMaxBytes }) };
    } catch {
      // The details do not fit (a very long message): the code alone still tells the requester.
      return { ok: false, code };
    }
  }

  async function run(delivery: Delivery): Promise<EphemeralAnswer> {
    const { linkId, actionId, replyKey } = delivery;
    let verified: Verified;
    try {
      verified = await verify(delivery);
    } catch (error) {
      log(`[s3-browser] execution of action ${actionId} refused: ${logText(error)}`);
      return failure(error, actionId, undefined);
    }
    const { link, action, slug, createdBy } = verified;
    // The only key anything is sealed to: the delivery's, now that (c) found it bound to the action.
    const bound = usableReplyKey(replyKey);
    const secrets: string[] = [];
    try {
      checkReplyKey(replyKey);
      const command = parseParameters(slug, action.parameters, { ephemeral: true });
      checkWrites(command, config);
      await checkPermission(platform, command, config, link, linkId, createdBy);
      const target = await resolveRole(platform, command, config, secrets, assumeRole, link, linkId, actionId);
      const data = await runOnTarget(store, command, target);
      const sealed = seal(replyKey, actionId, { ok: true, data }, { maxBytes: sealMaxBytes });
      log(`[s3-browser] ${slug} execution of action ${actionId} success`);
      return { ok: true, sealed };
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
      return { ok: false, code: "LINK_ROLE_NOT_CONFIGURED" };
    }
    const linkValue = record(payload.link)?.id;
    const linkId = typeof linkValue === "string" && ID.test(linkValue) ? linkValue : "";
    const requestedBy = typeof payload.requested_by === "string" ? payload.requested_by : "";
    const digest = typeof payload.parameters_digest === "string" && DIGEST.test(payload.parameters_digest) ? payload.parameters_digest : "";
    const replyKey = typeof payload.reply_key === "string" && REPLY_KEY.test(payload.reply_key) ? payload.reply_key : "";
    if (!actionId || !linkId || !requestedBy || !digest || !replyKey) {
      log(`[s3-browser] execution of action ${actionId || "(no valid id)"} refused: the delivery names no valid action, link, requester, parameters digest or reply key`);
      return { ok: false, code: "BAD_REQUEST" };
    }
    if (running.has(actionId)) return { ok: false, code: "ALREADY_TAKEN" };
    running.add(actionId);
    try {
      return await run({ actionId, linkId, requestedBy, digest, replyKey });
    } finally {
      running.delete(actionId);
    }
  };
}
