/**
 * The S3 browser's reads as SYNC link actions whose result is not persisted: their specifications declare
 * `"annotations": { "execution": "sync", "persist_result": false, "timeout_ms": … }`
 * (aws-s3-bucket/specs/links/connect/actions). The explorer creates the action with its parameters
 * alone, no reply key among them; service-api does not notify the agent when it becomes `pending`
 * (after any approval). Whenever its creator wants the answer, from any tab, the explorer makes a
 * fresh X25519 key pair and calls `POST /link/{id}/action/{id}/execute` with
 * `{ execution_input: { reply_key } }`: service-api reserves the run for that call, for the
 * specification's `timeout_ms`, storing the input and when it expires on the action
 * (`results.execution_input`, `results.execution_expires_at`), which stays `pending`, and delivers it
 * here synchronously. The delivery carries identifiers and that same expiry, which says which run it is for:
 *
 *   `{ id, action: "service:action:execute", specification: { id, slug }, link: { id, specification: { id, slug } },
 *      service: { id, specification: { id, slug } }, created_by, requested_by, execution_expires_at, ... }`
 *
 * This worker moves the action to `in_progress` and to its final status. The answer itself goes back
 * on stdout in the same call, and nowhere else:
 *
 *   `{ "sealed": {v,epk,iv,ct} }`  or  `{ "error": { "code": "NO_SUCH_KEY" }, "sealed"?: {...} }`
 *
 * `code` is always `^[A-Z][A-Z0-9_]{0,63}$`; the details, like the data, are only inside `sealed`.
 * The delivery only says WHICH action to answer: everything else is read from service-api. Per
 * delivery, failing closed:
 *
 *   a. a worker without a link role account answers LINK_ROLE_NOT_CONFIGURED without a call; a
 *      delivery without a valid action id, link id or requester answers BAD_REQUEST without a call.
 *   b. a run (the action id and its reservation's expiry) is taken in this process before the first await.
 *   c. verify, from service-api only (`GET /link/{id}/action/{id}`): the action is this link's and
 *      `pending`; it was created by the user the delivery names as `requested_by`; its reservation is
 *      the delivery's own, by its `execution_expires_at` (ACTION_EXPIRED otherwise: the delivery is
 *      another run's); it holds a reply key an answer can be sealed to (BAD_REQUEST); its specification
 *      is the link specification's own action of one of the four reads and declares `execution: sync`
 *      and `persist_result: false` (ACTION_NOT_SYNC otherwise); the link is active (or updating). A
 *      refusal here answers its code alone.
 *   d. `/authz`: the action's creator holds LINK_PERMISSION[slug] at the link's NRN; then the link's
 *      own role and its bucket, as for a durable action (handler.ts), without reaching AWS yet.
 *   e. claim: PATCH `in_progress`, which service-api refuses (409, CLAIM_LOST) when another run has
 *      the action or the execute call's time ran out. The parameters and the reply key are the ones
 *      its response carries. A claim without a clear answer (transport, CALL_TIMEOUT_MS, a 5xx) may have
 *      been stored: the action is read again, and `in_progress` with the delivery's own reservation is
 *      this run's claim, `pending` with it is claimed again, and anything else is CLAIM_LOST. An action
 *      that cannot be read runs nothing. Up to here nothing ran and the action stays `pending`, to be executed
 *      again; only a refusal no retry would change (FINAL_REFUSALS) goes on to claim the action.
 *   f. the refusal held from (d), or parameters that break the action's rules (protocol.ts, as a sync
 *      read's: no reply key among them), end the run; otherwise the link's IAM role is assumed, and the operation runs.
 *   g. the answer, or a failure's details, is sealed to the action's reply key (seal.ts v1, bound to
 *      the action id), never to one the delivery carries.
 *   h. close: PATCH `success`, or `failed` with the code alone, before answering. It is tried again
 *      until the time to answer runs out, unless service-api refuses it (a 4xx); an action that cannot be closed is logged, and the answer goes out all the same.
 *
 * Nothing of the parameters, the reply key or the answer is logged or PATCHed.
 */
import { type BucketPlace, type HandlerConfig, checkOpen, checkPermission, checkWrites, describe, locateBucket, openBucket, runOnTarget, scrub } from "./handler";
import { actionSpecificationOf, codeOf, hasLinkRoleAccount, logText } from "./browserAction";
import { type ActionSpecification, type Link, type LinkAction, type LinkActionReport, type Platform, PlatformError } from "./platform";
import { type Action, CommandError, SYNC_ACTIONS, isBrowserAction, isSyncReadSpecification, parseParameters } from "./protocol";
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

/** What is kept of that wait for the delivery to have arrived and the answer to travel back. */
export const ANSWER_MARGIN_MS = 2_000;

/** How long one try of the claim, of the read after it, or of the PATCH that ends the action may take. */
export const CALL_TIMEOUT_MS = 5_000;

/** The pause before a call is tried again: it doubles from the first to the second. */
export const RETRY_MS = 250;
export const RETRY_MAX_MS = 1_000;

/**
 * The refusals before the claim that no later execution would change: the action is claimed and ends
 * `failed`. Any other (the link, its role or its bucket not ready, service-api not answering) leaves it `pending`.
 */
const FINAL_REFUSALS: ReadonlySet<string> = new Set(["LINK_ACCESS_DENIED", "NOT_A_BUCKET"]);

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
  /** How long one try of a claim, its read or a close may take (CALL_TIMEOUT_MS); the tests lower it. */
  callTimeoutMs?: number;
  /** The pause before a try; the tests move their clock instead. */
  sleep?: (ms: number) => Promise<void>;
  /** The worker's clock, for the time left to answer; the tests move it. */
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
  /** When the reservation of the run it is for expires, as service-api wrote it on the action. */
  expiresAt?: string;
}

interface Verified {
  link: Link;
  slug: Action;
  /** The user service-api recorded as the action's creator, who asked for this execution. */
  createdBy: string;
  /** The reply key read before the claim: only a refusal that leaves the action `pending` is sealed to it. */
  replyKey: string;
  /** How long service-api waits for this execution's answer. */
  timeoutMs: number;
}

/** The reply key of the action's execute call, as service-api stored it, when it is one an answer can be sealed to. */
function replyKeyOf(action: LinkAction): string | undefined {
  const value = record(record(action.results)?.execution_input)?.reply_key;
  try {
    checkReplyKey(value as string);
    return value as string;
  } catch {
    return undefined;
  }
}

/** Whether service-api refused a call (a 4xx): trying it again would change nothing. */
const isRefusal = (error: unknown): error is PlatformError => error instanceof PlatformError && error.status < 500;

/** `work`, or a failure when it takes longer than `ms`. The call is not cancelled: a close that lands late still ends the action. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new PlatformError(`no answer from service-api in ${ms} ms`, 504)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function createSyncActionHandler({ platform, store, config, assumeRole = createAssumeRole(), log = (text: string) => console.error(text), sealMaxBytes = SEALED_MAX_BYTES, callTimeoutMs = CALL_TIMEOUT_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now }: SyncActionOptions): SyncActionHandler {
  // In this process, a run is taken before the first await: a second delivery of it while the first
  // runs is refused. By its reservation too: a late delivery never keeps the action's next run out.
  const running = new Set<string>();

  /** The action, its specification and the link as service-api has them; see (c) above. */
  async function verify({ linkId, actionId, requestedBy, expiresAt }: Delivery): Promise<Verified> {
    const action = await platform.getLinkAction(linkId, actionId);
    // service-api reads an action by its id alone (ActionController.read): the link in the path only authorizes the read.
    if (String(action.link_id ?? "") !== linkId) throw new CommandError(`action ${actionId} is not an action of link ${linkId}`, 403, "NOT_A_BROWSER_ACTION");
    if (action.status !== "pending") throw new CommandError(`action ${actionId} is ${action.status ?? "unknown"}, not pending`, 409, "ACTION_NOT_PENDING");
    const createdBy = action.created_by;
    if (typeof createdBy !== "string" || !createdBy) throw new CommandError(`action ${actionId} names no user who created it`, 403, "LINK_ACCESS_DENIED");
    if (createdBy !== requestedBy) throw new CommandError(`action ${actionId} was not created by the user who asked for this execution`, 403, "NOT_ACTION_CREATOR");
    // A delivery that arrives after its execute call ended must not take the run a later call reserved.
    if (!expiresAt || record(action.results)?.execution_expires_at !== expiresAt) throw new CommandError(`action ${actionId} is not reserved for this delivery's execution`, 409, "ACTION_EXPIRED");
    // Each execute call brings its own key: one that is no use must not spend the action.
    const replyKey = replyKeyOf(action);
    if (!replyKey) throw new CommandError(`action ${actionId} holds no usable reply key for this execution`, 400);

    const link = await platform.getLink(linkId);
    if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
    // By the specification's id, never by a slug the delivery carries; fresh when the cached copy is not one of these reads'.
    const specification = await actionSpecificationOf(platform, link.specification_id, action.specification_id, isSyncReadSpecification);
    const slug = specification?.slug;
    if (!isBrowserAction(slug) || !SYNC_ACTIONS.has(slug)) throw new CommandError(`action ${actionId} is not one of the link's sync S3 browser reads`, 403, "NOT_A_BROWSER_ACTION");
    if (!isSyncReadSpecification(specification)) throw new CommandError(`action ${actionId} is not a sync action whose result is not persisted`, 409, "ACTION_NOT_SYNC");
    checkOpen(link, linkId);
    return { link, slug, createdBy, replyKey, timeoutMs: executionTimeoutOf(specification!) };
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

  /**
   * The checks before the claim; see (d) above. A refusal no retry would change is returned, for the
   * run to end the action with; anything else is thrown, and leaves the action `pending`.
   */
  async function locate({ link, slug, createdBy }: Verified, linkId: string): Promise<BucketPlace | Error> {
    try {
      await checkPermission(platform, { action: slug }, link, linkId, createdBy);
      return await locateBucket(platform, config, link, linkId);
    } catch (error) {
      if (FINAL_REFUSALS.has(codeOf(error))) return error as Error;
      throw error;
    }
  }

  /** A call to service-api, tried again with a short backoff until `until` when it fails in transport, takes too long or answers a 5xx. */
  async function persist<T>(until: number, call: () => Promise<T>): Promise<T> {
    for (let wait = RETRY_MS; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      try {
        return await within(callTime(until), call());
      } catch (error) {
        if (isRefusal(error) || now() + wait >= until) throw error;
        await sleep(wait);
      }
    }
  }

  /** How long one call may take: what is left until `until`; past it nobody waits for the answer any more, and the call gets its full time. */
  function callTime(until: number): number {
    const left = until - now();
    return left > 0 ? Math.min(left, callTimeoutMs) : callTimeoutMs;
  }

  /**
   * The action as claimed for this run; see (e) above. A claim without a clear answer may have been
   * stored: the action is read again, and `in_progress` with this delivery's reservation is this run's.
   */
  async function claim({ linkId, actionId, expiresAt }: Delivery, answerBy: number): Promise<LinkAction> {
    const lost = () => new CommandError(`action ${actionId} is held by another run, or its execution's time ran out`, 409, "CLAIM_LOST");
    let unclear = false;
    for (let wait = RETRY_MS; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      if (now() >= answerBy) throw new CommandError(`the time to answer action ${actionId} ran out before it was claimed`, 409, "ACTION_EXPIRED");
      let conflict = false;
      try {
        return await within(callTime(answerBy), platform.claimSyncAction(linkId, actionId));
      } catch (error) {
        conflict = isRefusal(error) && error.status === 409;
        // After an unclear claim, a 409 may be that same claim, stored since.
        if (conflict && !unclear) throw lost();
        if (isRefusal(error) && !conflict) throw error;
        unclear = true;
        log(`[s3-browser] the claim of action ${actionId} had no clear answer: ${logText(error)}`);
      }
      const action = await persist(answerBy, () => platform.getLinkAction(linkId, actionId));
      const reserved = record(action.results)?.execution_expires_at === expiresAt;
      if (reserved && action.status === "in_progress") return action;
      if (!reserved || action.status !== "pending" || conflict) throw lost();
      await sleep(wait);
    }
  }

  /** Ends the action with the answer's status and, when it failed, its code: never the answer. Never throws; see (h) above. */
  async function close({ linkId, actionId }: Delivery, { error: failed }: SyncAnswer, answerBy: number): Promise<void> {
    const report: LinkActionReport = failed ? { status: "failed", results: { error: { code: failed.code } } } : { status: "success" };
    try {
      await persist(answerBy, () => platform.updateLinkAction(linkId, actionId, report));
    } catch (error) {
      log(`[s3-browser] execution of action ${actionId} could not be closed: ${logText(error)}`);
    }
  }

  async function run(delivery: Delivery): Promise<SyncAnswer> {
    const { linkId, actionId } = delivery;
    const receivedAt = now();
    /** Nothing ran, and the action is left as it is. */
    const refused = (error: unknown, replyKey?: string): SyncAnswer => {
      log(`[s3-browser] execution of action ${actionId} refused: ${logText(error)}`);
      return failure(error, actionId, replyKey);
    };
    let verified: Verified;
    try {
      verified = await verify(delivery);
    } catch (error) {
      return refused(error);
    }
    const { link, slug, timeoutMs } = verified;
    const answerBy = receivedAt + timeoutMs - ANSWER_MARGIN_MS;
    let place: BucketPlace | Error;
    try {
      place = await locate(verified, linkId);
    } catch (error) {
      return refused(error, verified.replyKey);
    }
    let claimed: LinkAction;
    try {
      claimed = await claim(delivery, answerBy);
    } catch (error) {
      return refused(error);
    }

    // The only key anything is sealed to from here on: the one of the execution this run claimed.
    const replyKey = replyKeyOf(claimed);
    const secrets: string[] = [];
    let answer: SyncAnswer;
    try {
      if (!replyKey) throw new CommandError(`the claim of action ${actionId} answered no usable reply key`, 400);
      const command = parseParameters(slug, claimed.parameters, { sync: true });
      if (place instanceof Error) throw place;
      checkWrites(command, config);
      const target = await openBucket(place, command, config, secrets, assumeRole, link, linkId, actionId);
      const data = await runOnTarget(store, command, target);
      answer = { sealed: seal(replyKey, actionId, { ok: true, data }, { maxBytes: sealMaxBytes }) };
      log(`[s3-browser] ${slug} execution of action ${actionId} success`);
    } catch (error) {
      const scrubbed = scrub(error, secrets);
      log(`[s3-browser] ${slug} execution of action ${actionId} failed: ${logText(scrubbed)}`);
      answer = failure(scrubbed, actionId, replyKey);
    }
    await close(delivery, answer, answerBy);
    return answer;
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
    const expiresAt = typeof payload.execution_expires_at === "string" ? payload.execution_expires_at : undefined;
    const taken = `${actionId} ${expiresAt}`;
    if (running.has(taken)) return { error: { code: "ALREADY_TAKEN" } };
    running.add(taken);
    try {
      return await run({ actionId, linkId, requestedBy, expiresAt });
    } finally {
      running.delete(taken);
    }
  };
}
