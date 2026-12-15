/**
 * The S3 browser, as custom actions of the aws-s3-bucket service's `connect` link
 * (aws-s3-bucket/specs/links/connect/actions/*.json.tpl): `list-objects`, `search-objects`,
 * `head-object`, `presign-download`, `presign-upload`, `delete-object` and `delete-folder`. The
 * explorer creates one on the link (`POST /link/{id}/action`, with a fresh `reply_key` for the
 * reads); service-api notifies the agent once it is `pending` (after any approval configured on
 * `service:action:create`), and the notification reaches this worker as the action's context:
 *
 *   `{ id, action: "service:action:create" | "service:action:update", specification: { id, slug: "list-objects" },
 *      link: { id, specification: {...} }, service: {...}, parameters, ... }`
 *
 * The envelope only says WHICH action this is: the action, its specification and its parameters are
 * read back from service-api, never taken from the notification. Then, per delivery:
 *
 *   a. a worker without a link role account (S3_BROWSER_LINK_ROLE_ACCOUNT_ID) leaves the action alone
 *      without a single call: an agent that is not the S3 browser's (the provisioner) never runs it.
 *   b. an action id is taken in this process before the first await.
 *   c. verify, from service-api only: the action is `pending` (`pending_create` = an approval holds
 *      it) and of this link; its specification is the link specification's own action of one of the
 *      seven slugs, and not an ephemeral one (ACTION_IS_EPHEMERAL: those run only through
 *      ephemeral.ts); the link is active (or updating); the action has no results yet (it never ran:
 *      ACTION_ALREADY_RUN, left as it is); the parameters follow the action's rules (protocol.ts) and
 *      the reads carry a usable `reply_key`; the action names its creator. Anything else is left
 *      alone (`ignored`), except refusals any run would make the same way (BAD_REQUEST,
 *      LINK_ACCESS_DENIED for no creator), which fail the action with their code only.
 *   d. claim: PATCH `in_progress` with a random claim token. The deletes also let the claim
 *      settle and read it back, as run-statement does (a duplicate delete is not harmless); a
 *      duplicate read is, so the reads skip that.
 *   e. `/authz`: the creator holds LINK_PERMISSION[slug] at the link's NRN (service-api lets anyone
 *      with `service:action:create` on the link create the action).
 *   f-g. the bucket, region, `path_prefix` and `access_level` from the link and its service; the
 *      link's own IAM role assumed for 900 s, session named after the action (handler.ts).
 *   h. the operation; a read's result is SEALED to the reply key (seal.ts) and reported only while
 *      the action is still `in_progress` with this run's claim.
 *   i. a failure after the claim: `error.code` in clear, the scrubbed details sealed.
 *
 * What stays in clear on the action, readable by anyone with `service:action:read` on the link: its
 * parameters (keys, prefixes, search text, the reply key, which is a public key), its creator,
 * status and timestamps, the claim token, a generic message and, when it failed, `results.error.code`.
 * Listings, metadata, presigned URLs and upload forms are only in `results.sealed`. A delete's
 * result is not sealed: it holds the key or folder (already a parameter), whether it was deleted and,
 * for a folder, how many objects (never their keys), and its approval can outlive the tab that asked
 * for it. Nothing of the parameters or the results is logged.
 */
import { randomUUID } from "node:crypto";
import { type HandlerConfig, checkOpen, checkPermission, checkWrites, describe, resolveRole, runOnTarget, scrub } from "./handler";
import { type ActionSpecification, type Link, type LinkAction, type LinkActionReport, type Platform, PlatformError } from "./platform";
import { type Action, type Command, CommandError, DELETE_ACTIONS, SEALED_ACTIONS, isBrowserAction, isEphemeralSpecification, parseParameters } from "./protocol";
import { type AssumeRole, createAssumeRole } from "./role";
import { type ObjectStore, StoreError } from "./s3";
import { SEALED_MAX_BYTES, type Sealed, type SealedPayload, checkReplyKey, seal } from "./seal";

/** How long a delete's claim is left to settle before it is read back; see claimAndSettle(). */
export const CLAIM_SETTLE_MS = 1_000;

const ID = /^[A-Za-z0-9-]{1,64}$/;
const record = (x: unknown): Record<string, unknown> | undefined => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined);

/**
 * Whether a payload is one of the S3 browser's actions: by its specification's slug alone, so that
 * none of the seven ever reaches the bash entrypoint, whatever else the payload carries or lacks.
 */
export function isBrowserActionPayload(payload: Record<string, unknown>): boolean {
  return isBrowserAction(record(payload.specification)?.slug);
}

/** What the agent is told: never a parameter or a result. */
export interface BrowserOutcome {
  action_id: string;
  status: "success" | "failed" | "ignored";
  code?: string;
  message: string;
}

export type BrowserActionHandler = (payload: Record<string, unknown>) => Promise<BrowserOutcome>;

interface Verified {
  link: Link;
  command: Command;
  /** The user service-api recorded as the action's creator. */
  createdBy: string;
}

export interface BrowserActionOptions {
  platform: Platform;
  store: ObjectStore;
  config: HandlerConfig;
  assumeRole?: AssumeRole;
  /** The worker's log (stderr): action ids, slugs and codes only. */
  log?: (text: string) => void;
  /** How long a delete's claim settles before it is read back (CLAIM_SETTLE_MS); the tests use 0. */
  claimSettleMs?: number;
  /** The most bytes of plaintext one sealed result holds (SEALED_MAX_BYTES); the tests lower it. */
  sealMaxBytes?: number;
}

const message = (level: "info" | "error", text: string) => ({ level, message: text, timestamp: Date.now() });

/** The only words a successful action keeps in clear. */
const DONE: Record<Action, string> = {
  "list-objects": "the folder was listed; the result is sealed to the requester",
  "search-objects": "the folder was searched; the result is sealed to the requester",
  "head-object": "the object was read; the result is sealed to the requester",
  "presign-download": "a download link was signed; the result is sealed to the requester",
  "presign-upload": "an upload form was signed; the result is sealed to the requester",
  "delete-object": "the delete was requested",
  "delete-folder": "the folder was deleted",
};

export const codeOf = (error: unknown): string => (error instanceof CommandError || error instanceof PlatformError || error instanceof StoreError ? error.code : "WORKER");

/**
 * What the worker's log may say about an error: its code and status, and only for a failed call to
 * the platform its message (the worker's own words: a path, a link id, a user id, an HTTP status).
 * A refusal's message can quote a key or a prefix, and S3's or an unexpected error's could quote
 * anything, so they stay out.
 */
export function logText(error: unknown): string {
  const { status, code, message: text } = describe(error);
  if (error instanceof PlatformError && status >= 500) return `${code} (${status}): ${text}`;
  return `${code} (${status})`;
}

/**
 * A delete's message, kept in clear: the worker's own words for a refusal (they name the link,
 * its prefix or access level, never a credential), and only the code for anything AWS or the
 * platform said (an S3 or STS message can name the role and the bucket).
 */
const deleteFailureMessage = (error: unknown): string => (error instanceof CommandError ? error.message : `the delete failed (${codeOf(error)})`);

/** Whether the worker can assume a link's role at all; without an account it is not the S3 browser's worker. */
export const hasLinkRoleAccount = (config: HandlerConfig): boolean => typeof config.linkRole?.accountId === "string" && config.linkRole.accountId.trim() !== "";

/**
 * The link action specification `specificationId` among the action specifications of the link's
 * specification: from the cache, then fresh when the cache does not have it or, with `settled`
 * given, has it in a state `settled` does not accept (a specification created or changed since).
 * Never one a notification names.
 */
export async function actionSpecificationOf(platform: Platform, linkSpecificationId: string, specificationId: unknown, settled: (specification: ActionSpecification) => boolean = () => true): Promise<ActionSpecification | undefined> {
  const find = (specifications: ActionSpecification[]) => specifications.find((specification) => specification.id === specificationId);
  const cached = find(await platform.listLinkActionSpecifications(linkSpecificationId));
  if (cached && settled(cached)) return cached;
  return find(await platform.listLinkActionSpecifications(linkSpecificationId, { fresh: true }));
}

export function createBrowserActionHandler({ platform, store, config, assumeRole = createAssumeRole(), log = (text: string) => console.error(text), claimSettleMs = CLAIM_SETTLE_MS, sealMaxBytes = SEALED_MAX_BYTES }: BrowserActionOptions): BrowserActionHandler {
  // In this process, an action id is taken before the first await, so a second delivery while the
  // first is being checked finds it taken. Released when the run ends: by then service-api no
  // longer has it `pending`, and that is what turns any later delivery away.
  const claimed = new Set<string>();
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, claimSettleMs));

  /**
   * The action as service-api has it: `pending`, of this link, of one of the S3 browser's action
   * specifications of the link's own specification (not an ephemeral one), on a link that is open,
   * never run, with valid parameters (and a usable reply key for a read) and a creator.
   */
  async function verify(linkId: string, actionId: string): Promise<Verified> {
    const action: LinkAction = await platform.getLinkAction(linkId, actionId);
    // `pending_create`: an approval holds it. Anything else: another run has it, or it ended.
    if (action.status !== "pending") throw new CommandError(`action ${actionId} is ${action.status ?? "unknown"}, not pending`, 409, "ACTION_NOT_PENDING");
    // service-api reads an action by its id alone (ActionController.read): the link in the path only authorizes the read.
    if (String(action.link_id ?? "") !== linkId) throw new CommandError(`action ${actionId} is not an action of link ${linkId}`, 403, "NOT_A_BROWSER_ACTION");
    const link = await platform.getLink(linkId);
    if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
    // By the specification's id, never by a slug the notification carries.
    const specification = await actionSpecificationOf(platform, link.specification_id, action.specification_id);
    const slug = specification?.slug;
    if (!isBrowserAction(slug)) throw new CommandError(`action ${actionId} is not one of the link's S3 browser actions`, 403, "NOT_A_BROWSER_ACTION");
    // An ephemeral action runs only through POST …/execute (ephemeral.ts): never from this delivery, and never PATCHed here.
    if (isEphemeralSpecification(specification)) throw new CommandError(`action ${actionId} is an ephemeral action: it runs only through its execute call`, 409, "ACTION_IS_EPHEMERAL");
    checkOpen(link, linkId);
    // At most once: a run leaves its claim (or a refusal) in `results`, and service-api merges results
    // key by key, so no PATCH removes them. A `pending` action with results was set back to pending.
    if (record(action.results) && Object.keys(action.results!).length > 0) throw new CommandError(`action ${actionId} already ran`, 409, "ACTION_ALREADY_RUN");
    const command = parseParameters(slug, action.parameters);
    // A key no result can be sealed to is refused now, not after S3 did the work.
    if (SEALED_ACTIONS.has(slug)) checkReplyKey(command.reply_key!);
    // Nobody to ask the permission for: refused, like a request with no user.
    if (typeof action.created_by !== "string" || !action.created_by) throw new CommandError(`action ${actionId} names no user who created it`, 403, "LINK_ACCESS_DENIED");
    return { link, command, createdBy: action.created_by };
  }

  /**
   * A delete's claim, as run-statement's (statement.ts claim()): read `pending` right before the
   * PATCH, then, once it settled, read back: only the run whose token is stored runs. service-api has
   * no conditional update, so two runs that both read `pending` before either PATCH lands, one of them
   * reading its own token back before the other's PATCH lands, can still both run; closing that needs
   * a compare-and-set on service-api. A second delete of the same key or folder is what that window
   * costs.
   */
  async function claimAndSettle(linkId: string, actionId: string, token: string, slug: Action): Promise<boolean> {
    if ((await platform.getLinkAction(linkId, actionId)).status !== "pending") return false;
    await platform.updateLinkAction(linkId, actionId, { status: "in_progress", results: { claim: token }, messages: [message("info", `${slug} started`)] });
    await settle();
    const after = await platform.getLinkAction(linkId, actionId);
    return after.status === "in_progress" && record(after.results)?.claim === token;
  }

  /** The report of a run that ended: a read's result sealed; a delete's in clear. */
  function reportOf(command: Command, actionId: string, outcome: { data: unknown } | { error: unknown }): LinkActionReport {
    const slug = command.action;
    if (DELETE_ACTIONS.has(slug)) {
      if ("data" in outcome) {
        const results = outcome.data as Record<string, unknown>;
        // A folder S3 deleted only in part: failed, with its counts and code.
        const code = record(results.error)?.code;
        if (typeof code === "string") return { status: "failed", results, messages: [message("error", `${slug} failed: ${code}`)] };
        return { status: "success", results, messages: [message("info", DONE[slug])] };
      }
      const code = codeOf(outcome.error);
      const subject = slug === "delete-folder" ? { prefix: command.prefix } : { key: command.key };
      return { status: "failed", results: { ...subject, status: "failed", message: deleteFailureMessage(outcome.error), error: { code } }, messages: [message("error", `${slug} failed: ${code}`)] };
    }
    let error = "error" in outcome ? outcome.error : undefined;
    if ("data" in outcome) {
      try {
        return { status: "success", results: { sealed: seal(command.reply_key!, actionId, { ok: true, data: outcome.data }, { maxBytes: sealMaxBytes }) }, messages: [message("info", DONE[slug])] };
      } catch (sealError) {
        // RESULT_TOO_LARGE: the requester is told so, sealed like any other failure.
        error = sealError;
      }
    }
    const code = codeOf(error);
    const payload: SealedPayload = { ok: false, error: describe(error) };
    let sealed: Sealed | undefined;
    try {
      sealed = seal(command.reply_key!, actionId, payload, { maxBytes: sealMaxBytes });
    } catch {
      // The details do not fit (a very long message): the code alone, in clear, still tells the requester.
    }
    return { status: "failed", results: { error: { code }, ...(sealed ? { sealed } : {}) }, messages: [message("error", `${slug} failed: ${code}`)] };
  }

  async function run(linkId: string, actionId: string): Promise<BrowserOutcome> {
    let verified: Verified;
    try {
      verified = await verify(linkId, actionId);
    } catch (error) {
      const code = codeOf(error);
      // Refusals any run would make the same way: reported, without a claim and with the code only.
      if (code === "BAD_REQUEST" || code === "LINK_ACCESS_DENIED") {
        log(`[s3-browser] action ${actionId} refused: ${logText(error)}`);
        try {
          await platform.updateLinkAction(linkId, actionId, { status: "failed", results: { error: { code } }, messages: [message("error", `refused: ${code}`)] });
        } catch (reportError) {
          log(`[s3-browser] action ${actionId}: the refusal could not be reported: ${logText(reportError)}`);
          return { action_id: actionId, status: "ignored", code: "REPORT_FAILED", message: `refused (${code}), but the refusal could not be reported` };
        }
        return { action_id: actionId, status: "failed", code, message: `refused: ${code}` };
      }
      // Not provably this worker's action to run: left alone, for a later notification to find.
      log(`[s3-browser] action ${actionId} left alone: ${logText(error)}`);
      return { action_id: actionId, status: "ignored", code, message: `left alone: ${code}` };
    }
    const { link, command, createdBy } = verified;
    const slug = command.action;

    const token = randomUUID();
    try {
      if (DELETE_ACTIONS.has(slug)) {
        if (!(await claimAndSettle(linkId, actionId, token, slug))) {
          log(`[s3-browser] ${slug} ${actionId} left alone: another run holds it`);
          return { action_id: actionId, status: "ignored", code: "CLAIM_LOST", message: "another run holds the action" };
        }
      } else {
        await platform.updateLinkAction(linkId, actionId, { status: "in_progress", results: { claim: token }, messages: [message("info", `${slug} started`)] });
      }
    } catch (error) {
      log(`[s3-browser] ${slug} ${actionId} not claimed: ${logText(error)}`);
      return { action_id: actionId, status: "ignored", code: codeOf(error), message: "the action could not be claimed" };
    }

    const secrets: string[] = [];
    let report: LinkActionReport;
    try {
      // Checked after the claim, so only a run that holds the action reports a refusal.
      checkWrites(command, config);
      await checkPermission(platform, command, link, linkId, createdBy);
      const target = await resolveRole(platform, command, config, secrets, assumeRole, link, linkId, actionId);
      report = reportOf(command, actionId, { data: await runOnTarget(store, command, target) });
    } catch (error) {
      const scrubbed = scrub(error, secrets);
      log(`[s3-browser] ${slug} ${actionId} failed: ${logText(scrubbed)}`);
      report = reportOf(command, actionId, { error: scrubbed });
    }

    try {
      // Only the run whose claim is still stored reports: a later claim (a duplicate delivery) wins.
      const current = await platform.getLinkAction(linkId, actionId);
      if (current.status !== "in_progress" || record(current.results)?.claim !== token) {
        log(`[s3-browser] ${slug} ${actionId}: another run holds the action now; this result is dropped`);
        return { action_id: actionId, status: "ignored", code: "CLAIM_LOST", message: "another run holds the action; this run's result was dropped" };
      }
      await platform.updateLinkAction(linkId, actionId, report);
    } catch (error) {
      // The result could not be stored (too large for the API, or refused): the requester is told the code, not left polling.
      log(`[s3-browser] ${slug} ${actionId} could not be reported: ${logText(scrub(error, secrets))}`);
      try {
        await platform.updateLinkAction(linkId, actionId, { status: "failed", results: { error: { code: "REPORT_FAILED" } }, messages: [message("error", `${slug} failed: REPORT_FAILED`)] });
      } catch (again) {
        log(`[s3-browser] ${slug} ${actionId}: not even the failure could be reported: ${logText(scrub(again, secrets))}`);
      }
      return { action_id: actionId, status: "failed", code: "REPORT_FAILED", message: `${slug} failed: REPORT_FAILED` };
    }
    const code = report.status === "failed" ? (record(report.results?.error)?.code as string) : undefined;
    log(`[s3-browser] ${slug} ${actionId} ${report.status}${code ? `: ${code}` : ""}`);
    return { action_id: actionId, status: report.status as "success" | "failed", ...(code ? { code } : {}), message: report.messages![0]!.message };
  }

  return async (payload) => {
    const rawId = typeof payload.id === "string" ? payload.id : "";
    // Only a well-formed id is echoed to the log or the agent.
    const actionId = ID.test(rawId) ? rawId : "";
    // (a) Not the S3 browser's worker: no call at all, the action stays as it is.
    if (!hasLinkRoleAccount(config)) {
      log(`[s3-browser] action ${actionId || "(no valid id)"} left alone: this worker has no link role account (S3_BROWSER_LINK_ROLE_ACCOUNT_ID)`);
      return { action_id: actionId, status: "ignored", code: "LINK_ROLE_NOT_CONFIGURED", message: "this worker does not run the S3 browser's actions (no S3_BROWSER_LINK_ROLE_ACCOUNT_ID)" };
    }
    const linkValue = record(payload.link)?.id;
    const linkId = typeof linkValue === "string" ? linkValue : "";
    if (!actionId || !ID.test(linkId)) return { action_id: actionId, status: "ignored", code: "BAD_REQUEST", message: "the notification names no valid action or link id" };
    if (claimed.has(actionId)) return { action_id: actionId, status: "ignored", code: "ALREADY_TAKEN", message: `action ${actionId} is already being run by this worker` };
    claimed.add(actionId);
    try {
      return await run(linkId, actionId);
    } finally {
      claimed.delete(actionId);
    }
  };
}
