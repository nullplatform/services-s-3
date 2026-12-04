/**
 * The S3 browser's reads as EPHEMERAL link actions: their specifications declare
 * `execution: { mode: "ephemeral" }` (aws-s3-bucket/specs/links/connect/actions), so creating one
 * only asks for the permission. service-api neither notifies on create nor on approval; the
 * explorer runs it with `POST /link/{id}/action/{id}/execute { reply_key }`, and service-api, after
 * checking the caller holds the permission, records a `running` execution and delivers it here
 * synchronously (notifications-api source `service_ephemeral`, never stored):
 *
 *   `{ id, action: "service:action:execute", specification: { id, slug }, link: { id, ... },
 *      parameters, created_by, execution: { id, executed_by, reply_key, timeout_ms }, ... }`
 *
 * The answer goes back on stdout in the same call, and nowhere else: never a PATCH of the action.
 *
 *   `{ "ok": true, "sealed": {v,epk,iv,ct} }`  or  `{ "ok": false, "code": "NO_SUCH_KEY", "sealed"?: {...} }`
 *
 * `code` is always `^[A-Z][A-Z0-9_]{0,63}$` (service-api records it on the execution); the details,
 * like the data, are only inside `sealed`, sealed to the execution's reply key (seal.ts v1, bound to
 * the action id). The envelope is not trusted (anyone who can run an agent command can forge one);
 * per delivery, failing closed:
 *
 *   a. a worker without a link role account answers LINK_ROLE_NOT_CONFIGURED without a call.
 *   b. an execution id is taken in this process before the first await.
 *   c. verify, from service-api only: the execution is `running`, of this action, run by the user
 *      who created the action, and its `parameters_digest` is the digest of the parameters
 *      delivered (digest.ts), so the parameters are the ones service-api recorded; the action is
 *      this link's and `ephemeral`; its specification is the link specification's own action of one
 *      of the five reads; the link is active (or updating); the parameters follow the action's
 *      rules (protocol.ts, without `reply_key`) and the execution's reply key is usable.
 *   d. `/authz`: the executor holds LINK_PERMISSION[slug] at the link's NRN.
 *   e. the link's own IAM role, as for a durable action (handler.ts), then the operation.
 *
 * Nothing of the parameters, the reply key or the answer is logged.
 */
import { type HandlerConfig, checkOpen, checkPermission, checkWrites, describe, resolveRole, runOnTarget, scrub } from "./handler";
import { actionSlugOf, codeOf, hasLinkRoleAccount, logText } from "./browserAction";
import { parametersDigest } from "./digest";
import type { Link, Platform } from "./platform";
import { type Action, type Command, CommandError, EPHEMERAL_ACTIONS, REPLY_KEY, parseParameters } from "./protocol";
import { type AssumeRole, createAssumeRole } from "./role";
import type { ObjectStore } from "./s3";
import { SEALED_MAX_BYTES, type Sealed, checkReplyKey, seal } from "./seal";

/** The action service-api delivers an ephemeral execution under. */
export const EXECUTE_ACTION = "service:action:execute";

/** The form service-api accepts for an execution's `error_code`: anything else it records as WORKER_FAILED. */
export const WIRE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const ID = /^[A-Za-z0-9-]{1,64}$/;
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
}

/**
 * A code in the form service-api records: the worker's own codes already are; an AWS error name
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

interface Verified {
  link: Link;
  command: Command;
  /** The user service-api recorded as running this execution: the action's creator. */
  executedBy: string;
}

/** An execution's reply key, when it is one a result can be sealed to. */
function usableReplyKey(value: unknown): string | undefined {
  if (typeof value !== "string" || !REPLY_KEY.test(value)) return undefined;
  try {
    checkReplyKey(value);
    return value;
  } catch {
    return undefined;
  }
}

export function createEphemeralActionHandler({ platform, store, config, assumeRole = createAssumeRole(), log = (text: string) => console.error(text), sealMaxBytes = SEALED_MAX_BYTES }: EphemeralActionOptions): EphemeralActionHandler {
  // In this process, an execution id is taken before the first await: a second delivery of the same
  // execution while the first runs is refused. service-api runs one execution per action at a time.
  const running = new Set<string>();

  /** The execution, the action and the link as service-api has them; see (c) above. */
  async function verify(linkId: string, actionId: string, executionId: string, payload: Record<string, unknown>, execution: Record<string, unknown>): Promise<Verified> {
    const recorded = await platform.getLinkActionExecution(linkId, actionId, executionId);
    if (recorded.status !== "running") throw new CommandError(`execution ${executionId} is ${recorded.status ?? "unknown"}, not running`, 409, "EXECUTION_NOT_RUNNING");
    if (recorded.action_id !== undefined && String(recorded.action_id) !== actionId) throw new CommandError(`execution ${executionId} is not an execution of action ${actionId}`, 403, "EXECUTION_MISMATCH");
    const executedBy = recorded.executed_by;
    if (typeof executedBy !== "string" || !executedBy) throw new CommandError(`execution ${executionId} names no user who ran it`, 403, "LINK_ACCESS_DENIED");
    if (execution.executed_by !== undefined && execution.executed_by !== executedBy) throw new CommandError(`execution ${executionId} was not run by the user the delivery names`, 403, "EXECUTION_MISMATCH");
    // The parameters come from the delivery (service-api may hide them from this worker's reads): only the ones it recorded run.
    if (typeof recorded.parameters_digest !== "string" || recorded.parameters_digest !== parametersDigest(payload.parameters)) throw new CommandError(`the parameters delivered are not the ones execution ${executionId} was started with`, 403, "PARAMETERS_MISMATCH");

    const action = await platform.getLinkAction(linkId, actionId);
    // service-api reads an action by its id alone (ActionController.read): the link in the path only authorizes the read.
    if (String(action.link_id ?? "") !== linkId) throw new CommandError(`action ${actionId} is not an action of link ${linkId}`, 403, "NOT_A_BROWSER_ACTION");
    if (action.execution_mode !== "ephemeral") throw new CommandError(`action ${actionId} is not ephemeral`, 409, "ACTION_NOT_EPHEMERAL");
    if (action.created_by !== executedBy) throw new CommandError(`execution ${executionId} was not run by the user who created action ${actionId}`, 403, "NOT_ACTION_CREATOR");
    const link = await platform.getLink(linkId);
    if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
    // By the specification's id, never by a slug the delivery carries.
    const slug = await actionSlugOf(platform, link.specification_id, action.specification_id);
    if (!EPHEMERAL_ACTIONS.has(slug as Action)) throw new CommandError(`action ${actionId} is not one of the link's ephemeral S3 browser actions`, 403, "NOT_A_BROWSER_ACTION");
    checkOpen(link, linkId);
    const command = parseParameters(slug as Action, payload.parameters, { replyKey: execution.reply_key });
    checkReplyKey(command.reply_key!);
    return { link, command, executedBy };
  }

  /** A failure: its code in the form service-api records, and its details sealed when there is a key to seal them to. */
  function failure(error: unknown, actionId: string, replyKey: string | undefined): EphemeralAnswer {
    const code = wireCode(codeOf(error));
    if (!replyKey || !actionId) return { ok: false, code };
    try {
      return { ok: false, code, sealed: seal(replyKey, actionId, { ok: false, error: describe(error) }, { maxBytes: sealMaxBytes }) };
    } catch {
      // The details do not fit (a very long message): the code alone still tells the requester.
      return { ok: false, code };
    }
  }

  async function run(linkId: string, actionId: string, executionId: string, payload: Record<string, unknown>, execution: Record<string, unknown>, replyKey: string | undefined): Promise<EphemeralAnswer> {
    let verified: Verified;
    try {
      verified = await verify(linkId, actionId, executionId, payload, execution);
    } catch (error) {
      log(`[s3-browser] execution ${executionId} of action ${actionId} refused: ${logText(error)}`);
      return failure(error, actionId, replyKey);
    }
    const { link, command, executedBy } = verified;
    const slug = command.action;
    const secrets: string[] = [];
    try {
      checkWrites(command, config);
      await checkPermission(platform, command, link, linkId, executedBy);
      const target = await resolveRole(platform, command, config, secrets, assumeRole, link, linkId, actionId);
      const data = await runOnTarget(store, command, target);
      const sealed = seal(command.reply_key!, actionId, { ok: true, data }, { maxBytes: sealMaxBytes });
      log(`[s3-browser] ${slug} execution ${executionId} of action ${actionId} success`);
      return { ok: true, sealed };
    } catch (error) {
      const scrubbed = scrub(error, secrets);
      log(`[s3-browser] ${slug} execution ${executionId} of action ${actionId} failed: ${logText(scrubbed)}`);
      return failure(scrubbed, actionId, command.reply_key);
    }
  }

  return async (payload) => {
    const rawId = typeof payload.id === "string" ? payload.id : "";
    // Only a well-formed id is echoed to the log, or sealed to.
    const actionId = ID.test(rawId) ? rawId : "";
    const execution = record(payload.execution) ?? {};
    const executionId = typeof execution.id === "string" && ID.test(execution.id) ? execution.id : "";
    const replyKey = usableReplyKey(execution.reply_key);
    // (a) Not the S3 browser's worker: no call at all.
    if (!hasLinkRoleAccount(config)) {
      log(`[s3-browser] execution ${executionId || "(no valid id)"} refused: this worker has no link role account (S3_BROWSER_LINK_ROLE_ACCOUNT_ID)`);
      return failure(new CommandError("this worker does not run the S3 browser's actions (no S3_BROWSER_LINK_ROLE_ACCOUNT_ID)", 409, "LINK_ROLE_NOT_CONFIGURED"), actionId, replyKey);
    }
    const linkValue = record(payload.link)?.id;
    const linkId = typeof linkValue === "string" && ID.test(linkValue) ? linkValue : "";
    if (!actionId || !linkId || !executionId) return failure(new CommandError("the delivery names no valid action, link or execution id", 400), actionId, replyKey);
    if (running.has(executionId)) return failure(new CommandError(`execution ${executionId} is already being run by this worker`, 409, "ALREADY_TAKEN"), actionId, replyKey);
    running.add(executionId);
    try {
      return await run(linkId, actionId, executionId, payload, execution, replyKey);
    } finally {
      running.delete(executionId);
    }
  };
}
