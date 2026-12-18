# worker

The services/s3 image's worker: one process, on [`@nullplatform/plugin`](https://www.npmjs.com/package/@nullplatform/plugin)
0.4.0, that the controlplane agent spawns and drives over gRPC. It answers two kinds of command:

| Route (in order) | Takes | Answers with |
|---|---|---|
| `browser-action` ([`src/plugin.ts`](src/plugin.ts) `browserActionRoute`) | the S3 browser's seven custom actions of the aws-s3-bucket `connect` link, by `notification.specification.slug`: `list-objects`, `search-objects`, `head-object`, `presign-download`, `presign-upload`, `delete-object`, `delete-folder` | the **S3 browser** ([`src/browserAction.ts`](src/browserAction.ts)): the action read back from service-api, checked, run with a session of the link's IAM role, and reported on the action itself (a read's result sealed to the requester) |
| `execute` ([`src/plugin.ts`](src/plugin.ts) `bridgeRoute`) | everything else: the aws-s3-bucket service and link actions, any other command | the **aws-s3-bucket bash entrypoint**, run exactly as worker-bridge v2.0.7 runs it |

The worker opens S3 only with a session of the link's IAM role, never with its own AWS identity, and none of the
seven slugs ever reaches bash (a worker that cannot run them leaves them alone). The S3 store refuses any request that
does not carry a link role's session credentials ([`src/s3.ts`](src/s3.ts)).

```
src/index.ts          environment → createWorker → main (describe, exec or gRPC serve)
src/plugin.ts         definePlugin: the two routes; keeps the delivered document for the bash route
src/browserAction.ts  the link-action lifecycle: verify, claim, run, seal, report
src/handler.ts        the checks and operations: permission, link open, writes, bucket and prefix, the link's role, scrubbing
src/protocol.ts       the seven actions and their parameters
src/seal.ts           sealed results v1 (X25519 + HKDF-SHA256 + AES-256-GCM)
src/platform.ts       service-api: the link action (read and PATCH), the link and its action specifications, its service, /authz
src/role.ts           the link's role: the ARN rebuilt from the link id, STS AssumeRole
src/s3.ts             S3 with the role session: list, search, head, presign, presign upload, delete, a folder's keys and their delete
src/bridge.ts         the bash entrypoint, worker-bridge's command line, environment and answer
```

## The bash route

For every command that is not one of the S3 browser's link actions, [`src/bridge.ts`](src/bridge.ts) does what
worker-bridge v2.0.7 (nullplatform/worker-bridge `src/index.ts`) does:

- runs `bash $NP_SCOPE_ENTRYPOINT --service-path=$NP_SERVICE_PATH`, plus one `--overrides-path=<path>` per entry of the
  comma-separated `NP_OVERRIDES_PATH` (defaults `/app/entrypoint`, `/app`, none);
- with the worker's environment as it started, plus `NP_ACTION_CONTEXT` = the delivered document (the
  `{ "notification": … }` wrapper and anything beside it, re-serialized from the parsed JSON: same JSON, not
  necessarily the same bytes; a shell's single quotes around it are already gone);
- no timeout and no cancellation;
- mirrors the entrypoint's stdout and stderr to the worker's own (to stderr only in exec mode, where stdout is the answer);
- answers `{ exitCode, stdout, stderr }` on exit 0. Over gRPC that is byte-for-byte the bridge's result: `success: true`,
  that JSON as `data`, empty `error`/`error_code`, `exit_code: 0`, nothing streamed (`test/grpc.test.ts`).

Where the SDK (0.4.0) shapes the answer (its gRPC failure carries no data):

| Case | Answer |
|---|---|
| exit ≠ 0 | `success: false`, no `data`, `error` = last 4000 chars of stderr (else stdout, else `entrypoint exited N`), `exit_code: 1`, `error_code: ENTRYPOINT_FAILED`; stdout and stderr streamed as output events, so the agent's `stdOut`/`stdErr` still carry them (plus the SDK's `ENTRYPOINT_FAILED: …` line on stderr, and a partial update per event) |
| `Capabilities` | always `action` (the agent only logs it) |
| `--describe` | the SDK's manifest (`name`, `slug`, `version`, `components: []`, `runs`) plus the bridge's `command_types` and `agent` |
| a payload that is not a JSON object | refused by the SDK (`MISSING_CONTEXT`); the agent only sends JSON objects (it parses the action context first) |

`NP_PACKAGE_NAME` (default `worker`) and `NP_PACKAGE_VERSION` (default `0.0.0`) name the package.

The bash route acts on the envelope as delivered. Give `agent:run_command` on this agent only to whoever manages every
service and link it handles (see [Limits](#limits)).

## The ephemeral-action route: the reads, answered in the same call

The four reads (`list-objects`, `search-objects`, `head-object`, `presign-download`) declare
`"annotations": { "execution": "ephemeral", "timeout_ms": 20000 }` in their specifications. The explorer creates the
action as any other, with its parameters alone (no reply key among them); service-api does not notify the agent when
it becomes `pending` (after any approval). Whenever its creator wants the answer, later and from any tab, the explorer
makes a fresh X25519 key pair and executes the action, once, sending the public key as `reply_key`. In the same step
that starts the execution, service-api stores that key's fingerprint on the action. The answer is never stored:

```
explorer ── POST /link/{id}/action {specification_id, parameters} ──▶ service-api: pending | pending_create (approval)
explorer ── POST /link/{id}/action/{actionId}/execute {reply_key} ──▶ service-api: creator? pending → in_progress + results.reply_key_sha256 (one caller wins)
service-api ── sync notification, source service, responder_only, response not stored, identifiers + reply_key ──▶ agent ──▶ this worker
worker ── GET the action, the link, its action specifications ── /authz ── link's service ── STS AssumeRole ──▶ S3
worker ── stdout {ok: true, sealed} | {ok: false, code, sealed?} ──▶ agent ──▶ notifications-api ──▶ service-api ──▶ explorer (same HTTP call)
```

The delivery carries identifiers: the action `id`, `link.id`, the specification ids and slugs, `created_by`,
`requested_by` (who called execute) and `parameters_digest`; and the `reply_key` the execute call carried, a public
key. Never the parameters. Per delivery
([`src/ephemeral.ts`](src/ephemeral.ts)), failing closed, every refusal an answer (`ok: false`):

1. Every `action: "service:action:execute"` is this route's, whatever its slug: none reaches the durable route or bash.
   A worker without `S3_BROWSER_LINK_ROLE_ACCOUNT_ID` answers `LINK_ROLE_NOT_CONFIGURED` without a call. A delivery
   without a valid action id, link id, `requested_by`, `parameters_digest` or `reply_key` (43 base64url characters)
   answers `BAD_REQUEST` without a call.
2. An action id is taken in this process before the first await (`ALREADY_TAKEN` for a second delivery).
3. `GET /link/{id}/action/{id}`: this link's (`NOT_A_BROWSER_ACTION`), `in_progress` (`ACTION_NOT_IN_PROGRESS`),
   created by `requested_by` (`NOT_ACTION_CREATOR`), and the sha256 of the canonical JSON of its parameters, exactly as
   that read returns them, is `parameters_digest` ([`src/digest.ts`](src/digest.ts), `safe-stable-stringify` as
   service-api; `PARAMETERS_MISMATCH`). Its `results.reply_key_sha256` is the lowercase sha256 hex of the delivery's
   `reply_key`, as text (`REPLY_KEY_MISMATCH`): this binds the reply key to the action, so the delivery cannot choose
   the key the answer is sealed to.
4. Its specification, by id among the link specification's: one of the four reads (`NOT_A_BROWSER_ACTION`) whose
   annotations say `execution: ephemeral` (`ACTION_NOT_EPHEMERAL`; a cached copy that does not is read again). The
   action moved to `in_progress` no longer ago than the specification's `timeout_ms` (25 s without one) plus 5 s for
   clock differences (`ACTION_EXPIRED`): an execution service-api stopped waiting for is never served. The link is
   open (`LINK_NOT_READY`).
5. The reply key is usable (canonical, not a low-order point) and the parameters follow the action's rules, with no
   `reply_key` among them (`BAD_REQUEST`); then `/authz`, the link's role and the operation, exactly as for a durable
   action (below).

A refusal in steps 1 to 4 carries the code alone. From step 5 on, the answer, or a failure's details, is sealed to the
delivery's `reply_key`, the one step 3 found bound to the action (seal v1, bound to the action id). `code` is always `^[A-Z][A-Z0-9_]{0,63}$`: the worker's own codes as they are, an AWS error name in upper snake
case (`NoSuchKey` → `NO_SUCH_KEY`; the original is in the sealed details). Nothing is PATCHed and nothing is written to
`results`: service-api ends the action `success` or `failed` from the answer.

`presign-upload` signs a write and stays durable, like the deletes. The durable route leaves an action of an ephemeral
specification alone (`ACTION_IS_EPHEMERAL`). The channel is the package's usual one (source `service`). The four
specifications need a service-api that accepts the `execution` and `timeout_ms` annotations and
`POST /link/{id}/action/{id}/execute {reply_key}`, storing the key's fingerprint on the action.

## The browser-action route: the S3 browser

A developer browses the S3 buckets linked to their application from the S3 explorer UI plugin. Every operation is a
custom action of the link (the four reads are ephemeral, see above: this route runs them only when their specification
is not), declared by the service in
[`aws-s3-bucket/specs/links/connect/actions/`](../aws-s3-bucket/specs/links/connect/actions) (`custom`, `parallelize: true`,
`retryable: false`):

```
explorer ── POST /link/{id}/action {specification_id, parameters:{…, reply_key}} ──▶ service-api (an approval may hold it: pending_create)
service-api ── notification (source service, the action pending) ──▶ agent channel (the seven slugs) ──▶ agent ──▶ this worker
worker ── GET the action, the link, its action specifications ── PATCH in_progress {claim} ── /authz ── link's service ── STS AssumeRole ──▶ S3
worker ── re-read the action; PATCH success {sealed} | failed {error.code, sealed} ──▶ service-api ◀── explorer polls GET /link/{id}/action/{actionId}
```

| Action | Parameters (nothing else accepted) | Permission of the creator on the link | Result on the action |
|---|---|---|---|
| `list-objects` | `prefix?`, `token?`, `limit?` (1-1000, default 200), `reply_key` | `service:link:read` | `sealed` |
| `search-objects` | `prefix?`, `query` (≤ 128 chars), `token?`, `limit?`, `reply_key`: the files and folders under the prefix, at any depth, whose name contains the query | `service:link:read` | `sealed` |
| `head-object` | `key`, `reply_key` | `service:link:read` | `sealed` |
| `presign-download` | `key`, `disposition?` (`attachment`, default, or `inline`: shown as plain text), `reply_key` | `service:link:read` | `sealed` |
| `presign-upload` | `key`, `size` (bytes), `content_type?`, `reply_key`: a form for one file of exactly that size at exactly that key | `service:link:write` | `sealed` |
| `delete-object` | `key` | `service:link:write` | in clear: `key`, `status` (`deleted`/`failed`), `message` |
| `delete-folder` | `prefix`: a folder, ending in `/`, inside the link's `path_prefix` and not that prefix itself. Every object under it, at any depth, in one `DeleteObjects` request; refused whole over 1000 objects | `service:link:write` | in clear: `prefix`, `status` (`deleted`/`failed`), `deleted` and `failed` counts, `message`; never a key |

As ephemeral actions (this repository's specifications), the four reads take the same parameters without `reply_key`:
it comes with the execute call (above).

Keys and prefixes are relative, keys are never a folder, and both fit S3's 1024 bytes of UTF-8. Every result also
holds `claim` (a random token), and a failure `error.code`.

### Per delivery, in order (all mandatory)

The notification (`{ id, action: "service:action:create" | "service:action:update", specification: { id, slug }, link:
{ id, … }, service: {…}, parameters, … }`) only says WHICH action this is: the worker reads the action, its parameters,
the link and the service from service-api, and never uses the parameters, service, bucket or user the notification carries.

1. **Not the S3 browser's worker.** Without `S3_BROWSER_LINK_ROLE_ACCOUNT_ID` the worker answers `ignored`
   (`LINK_ROLE_NOT_CONFIGURED`) without a single call: an agent that gets one of the seven by mistake (the provisioner)
   never runs it, and never hands it to bash.
2. **One run per process.** The action id is taken before the first await; a second delivery while it runs is
   `ignored` (`ALREADY_TAKEN`). That includes the notifications service-api sends for the worker's own PATCHes.
3. **Verify, from service-api only, never cached:** `GET /link/{link}/action/{id}` must be `pending` (`pending_create`
   is an approval still holding it) and of that link (service-api reads an action by its id alone); `GET /link/{link}`
   without secret attributes; the action's `specification_id` must be the link specification's own action
   specification of one of the seven slugs (`GET /link_specification/{id}/action_specification`, cached for an hour and
   read again fresh when the id is not there), and not an ephemeral one (`ACTION_IS_EPHEMERAL`); the link `active` or
   `updating`; the parameters valid (protocol.ts), with a usable `reply_key` for a read (43 canonical base64url
   characters, not a low-order point); `created_by` set.
   **At most once:** the action has no `results` yet (`ACTION_ALREADY_RUN` otherwise, and the action is left as it
   is). Every run leaves its claim or its refusal there and service-api merges results key by key, so an action someone
   PATCHed back to `pending` after it ran, or after it was refused, is never run again.
   A parameter refusal (`BAD_REQUEST`) or no creator (`LINK_ACCESS_DENIED`) fails the action at once with
   `results.error.code` only, unclaimed: any run would refuse it the same way. Anything else (`ACTION_NOT_PENDING`,
   `NOT_A_BROWSER_ACTION`, `ACTION_IS_EPHEMERAL`, `LINK_NOT_READY`, `ACTION_ALREADY_RUN`, a service-api read that failed)
   leaves the action alone (`ignored`).
4. **Claim.** `PATCH {status: in_progress, results: {claim: <uuid>}}`. The deletes (`delete-object`, `delete-folder`) also read the action `pending`
   right before that PATCH and, after 1 s, read it back: one runs only if its token is the one stored. The reads
   skip the settle: a duplicate read is harmless.
5. **Writes** need `S3_BROWSER_ALLOW_WRITES=1` (`WRITES_DISABLED`), and an upload at most `S3_BROWSER_UPLOAD_MAX_BYTES`
   (`UPLOAD_TOO_LARGE`).
6. **Permission.** The action's creator holds the permission in the table above (unless `S3_BROWSER_PERMISSION_*` names
   another, see [Environment](#environment)) at the link's own `entity_nrn`
   (`GET /authz?nrn=&action=&user_id=`, never cached): the same check the services API makes to read or change the
   link. service-api itself only asks `service:action:create` to create the action. Anything but `{granted: true}` is
   `LINK_ACCESS_DENIED`; a check that cannot be made is `PERMISSION_CHECK_FAILED`.
7. **The link's role.** The link must record `role_arn` (`LINK_ROLE_MISSING` otherwise: the link was created or last
   updated while the installation's `link_role_trusted_principals` was empty, and gets its role on its next update; the
   application's key is never a fallback). The ARN is rebuilt from the link id, `arn:<partition>:iam::<account>:role/np-s3-<first 16 chars of
   the id without dashes, lowercased>` (`LINK_ROLE_NOT_CONFIGURED` with an invalid account or partition); a recorded
   `role_arn` that differs is `LINK_ROLE_MISMATCH`, never assumed.
8. **The bucket** and its region come only from the link's service (`NOT_A_BUCKET`, `NO_BUCKET`, `NO_BUCKET_REGION`:
   never the worker's `AWS_REGION` or us-east-1); every prefix and key stays under the
   link's `path_prefix` (`OUTSIDE_PREFIX`), and a folder to delete is never that prefix itself (`ROOT_NOT_ALLOWED`);
   uploads and deletes need `access_level` `write` or `read-write` (`WRITE_NOT_ALLOWED`).
9. **STS AssumeRole** with the worker's own identity, after every check above: session `s3-browser-<action id>` (what
   CloudTrail and the bucket's access logs show), 900 s, in the bucket's region (`LINK_ROLE_DENIED` when STS refuses;
   STS's message, which names the worker's identity, goes to the worker's log only).
10. **The operation**, then the report: the action is read again and PATCHed only if it is still `in_progress` with
    this run's claim (`CLAIM_LOST` otherwise: the result is dropped). A read: `{status: success, results: {sealed}}`,
    or `{status: failed, results: {error: {code}, sealed}}` with the status, code and message sealed. `delete-object`:
    `{key, status: deleted|failed, message, error?: {code}}` in clear, the message only the worker's own words (an S3
    or platform error keeps its code alone). `delete-folder` lists every key under the folder (`ListObjectsV2` without a
    delimiter, at most 1001: `TOO_MANY_OBJECTS` over 1000, and nothing is deleted), deletes them in one quiet
    `DeleteObjects`, and reports `{prefix, status, deleted, failed, message, error?}` in clear: keys S3 could not
    delete make it `failed` with `NOT_ALL_DELETED`, the counts, and S3's codes in the message. A result service-api
    refuses to store becomes `failed` with `REPORT_FAILED`.

The agent gets `{ action_id, status: success|failed|ignored, code?, message }` on stdout: never a parameter or a
result. The worker's log names action ids, slugs and codes, and a message only for a failed service-api or authz call
(5xx): never for a refusal, an S3 error or an unexpected error, whose text can quote a key.

| CODE | Status | When |
|---|---|---|
| `BAD_REQUEST` | 400 | invalid parameters or reply key (failed unclaimed, code only) |
| `ACTION_NOT_PENDING`, `NOT_A_BROWSER_ACTION`, `ALREADY_TAKEN`, `CLAIM_LOST`, `LINK_ROLE_NOT_CONFIGURED` (no account) | | the action is left alone (`ignored`) |
| `LINK_ACCESS_DENIED` | 403 | the creator lacks the link's permission, or the action names no creator |
| `ACTION_ALREADY_RUN` | 409 | the action already has results: it ran or was refused before, and was set back to `pending` (left alone as it is) |
| `ACTION_IS_EPHEMERAL` | 409 | the action's specification is ephemeral: it runs only through its execute call (left alone) |
| `LINK_NOT_READY` | 409 | the link is not active (left alone) or has no service (failed) |
| `LINK_ROLE_MISSING` / `LINK_ROLE_NOT_CONFIGURED` / `LINK_ROLE_MISMATCH` / `LINK_ROLE_DENIED` | 409 / 409 / 403 / 403 | see step 7 and 9 |
| `NOT_A_BUCKET` / `NO_BUCKET` / `NO_BUCKET_REGION` | 400 / 409 / 409 | the link's service is not an S3 bucket / has no bucket yet / has no `bucket_region` |
| `OUTSIDE_PREFIX`, `WRITE_NOT_ALLOWED` | 403 | outside `path_prefix`; a write on a `read` link |
| `ROOT_NOT_ALLOWED` | 403 | `delete-folder` of the link's own `path_prefix` |
| `TOO_MANY_OBJECTS` | 409 | `delete-folder` of a folder with more than 1000 objects (nothing deleted: delete its subfolders first) |
| `NOT_ALL_DELETED` | | `delete-folder`: S3 could not delete some keys (`deleted` and `failed` say how many, the message S3's codes) |
| `WRITES_DISABLED`, `UPLOAD_TOO_LARGE`, `OBJECT_EXISTS` | 405, 413, 409 | writes off; a file over the limit; an upload to a key that holds an object (an upload never replaces a file) |
| `RESULT_TOO_LARGE` | 413 | a sealed plaintext over 512 KiB |
| S3 / STS error names (`AccessDenied`, `NoSuchKey`, `CredentialsProviderError`, …) | 403/404/500/502 | from AWS |
| `PLATFORM`, `PERMISSION_CHECK_FAILED`, `NO_CREDENTIALS`, `REPORT_FAILED`, `WORKER` | ≥ 500 | service-api or the worker failed |

### Sealed results v1, and what stays in clear

Anyone with `service:action:read` on the link reads its actions, and an approval of `service:action:create` (such as a
policy on `delete-object`) copies them. So a read's result is encrypted to a key only the requesting browser tab holds
([`src/seal.ts`](src/seal.ts)). The explorer makes a fresh X25519 key pair (no `crypto.subtle` in the UI plugin
sandbox: @noble) and sends its public key as `reply_key`: among a durable action's parameters, or with each execute call
of an ephemeral one. The worker:

```
(sk_w, pk_w) = a fresh X25519 key pair
shared       = X25519(sk_w, reply_key)                      an all-zero secret is refused
key          = HKDF-SHA256(ikm = shared, salt = pk_w || pk_c, info = "np-link-action-sealed/v1:" + action_id, 32 bytes)
ct           = AES-256-GCM(key, 12 random bytes, UTF-8(JSON.stringify(payload)), aad = UTF-8(action_id)) || 16-byte tag
sealed       = { v: 1, epk: b64url(pk_w), iv: b64url(iv), ct: b64url(ct) }
payload      = { ok: true, data } | { ok: false, error: { status, code, message } }
```

The explorers and the query browser's worker implement the same format; [`test/seal.test.ts`](test/seal.test.ts) holds the
shared test vector (Bun's node:crypto passes it). The plaintext is capped at 512 KiB (`RESULT_TOO_LARGE`), so the
PATCH stays under service-api's 1 MiB default body limit after base64url. A late or duplicate run seals to a key the tab already dropped: nobody can open it.

**In clear on the action:** its parameters (object keys, prefixes and search text, and a durable read's reply key, a
public key), an ephemeral read's `results.reply_key_sha256` (the fingerprint of a public key), `created_by`, status and timestamps, the claim token, a generic message and, on failure, `results.error.code`.
`delete-object`'s `key`, `status` and `message` are in clear too, and so are `delete-folder`'s `prefix`, `status`,
counts and `message` (never a key of the folder): they hold no data, and their approval can outlive the tab (and the
private key) that asked. Presigned URLs and upload forms are sealed and short: downloads 300 s,
views 60 s, upload forms 300 s, all capped at the end of the 900 s role session. A presigned URL carries the role
session's access key id (`X-Amz-Credential`) and token (`X-Amz-Security-Token`) by design; the secret never leaves the
worker, and no session value reaches a message, an error or the log (S3 and STS messages are scrubbed of them).

### Limits

- **No compare-and-set on service-api.** A PATCH is a read-merge-write with no version, so the claim is as strong as
  reads around a write make it. Two deliveries that both read `pending` can both run a read (harmless: only the
  claim still stored reports) and, in a narrow window the settle does not close, a delete (the same key or folder
  deleted twice).
- **A folder delete is not atomic.** It deletes what it listed: an object written under the folder after the listing
  stays, and keys S3 refuses one by one leave the folder in part (`NOT_ALL_DELETED`). On a versioned bucket it only
  adds delete markers (the files can be restored from the bucket's versions); on an unversioned one it is final.
- **Results are merged, never cleared.** service-api merges results, so the worker can add to them but not take them
  away. That is why reads are sealed, and what makes "no results yet" mean "never ran".
- **The permission check leans on authz answering about another user** (`GET /authz?…&user_id=`). If authz restricts
  it, every action fails closed with `PERMISSION_CHECK_FAILED`. The check is about the user who created the action, so a
  narrowed personal API key is checked with its owner's permissions.
- **The links' roles trust the worker's role, not the request.** Any process holding the worker's AWS identity can
  assume every link role in the account; the checks above are what bind an action to one link.
- **The bash route acts on the envelope as delivered.** Give `agent:run_command` on this agent only to whoever
  manages every service and link it handles.

## Environment

| Variable | Meaning |
|---|---|
| `NP_SCOPE_ENTRYPOINT`, `NP_SERVICE_PATH`, `NP_OVERRIDES_PATH` | the bash route's entrypoint, `--service-path` and `--overrides-path`s (the image sets the first two) |
| `NP_PACKAGE_NAME`, `NP_PACKAGE_VERSION`, `NP_COMMAND_TYPES`, `NP_AGENT_SOURCES` | the package's name and version; the bridge's manifest fields, printed by `--describe` |
| `NP_API_KEY`, `NP_API_URL` | injected by the agent at spawn; the S3 browser reads and reports on the link action, and reads the link (without secrets), its action specifications and its service with them (bash gets them too) |
| `S3_BROWSER_LINK_ROLE_ACCOUNT_ID` | 12-digit AWS account the links' IAM roles live in. **Unset: this worker is not the S3 browser's and leaves the seven actions alone.** The worker's own AWS identity must be a role listed in the aws-s3-bucket service's `link_role_trusted_principals` (or `LINK_ROLE_TRUSTED_PRINCIPALS` on the agent) and be allowed `sts:AssumeRole` on `arn:<partition>:iam::<account>:role/np-s3-*` |
| `S3_BROWSER_LINK_ROLE_PARTITION` | partition of those role ARNs, default `aws` (e.g. `aws-cn`, `aws-us-gov`) |
| `AWS_REGION` | not a bucket's region: that comes only from its service. `AWS_USE_DUALSTACK_ENDPOINT`, `AWS_USE_FIPS_ENDPOINT` and `AWS_ENDPOINT_URL[_S3]` are ignored for S3 too: every form and link is signed for `<bucket>.s3.<region>.amazonaws.com`, the one address the dashboard and the explorer accept |
| `S3_BROWSER_ALLOW_IMDS` | `1` lets STS's source credential chain query EC2 instance metadata (off by default: a container without a route to it hangs); never changes bash's environment |
| `S3_BROWSER_SPECIFICATIONS` | service specifications a link's service may be, comma list, trailing `*` = prefix; default `aws-s3-bucket*,np-aws-s3-bucket*` (the copies an organization registered from this repository, and the published global package, whose specification slug is `np-aws-s3-bucket`) |
| `S3_BROWSER_ALLOW_WRITES` | `1` enables `presign-upload`, `delete-object` and `delete-folder` |
| `S3_BROWSER_DOWNLOAD_TTL_SECONDS` | presigned download lifetime, default 300, at most 604800 (one week); capped at the role session |
| `S3_BROWSER_VIEW_TTL_SECONDS` | lifetime of a `presign-download` with `disposition: inline`, default 60, at most 604800; capped the same way |
| `S3_BROWSER_UPLOAD_TTL_SECONDS` | upload form lifetime, default 300, at most 604800; capped at the role session |
| `S3_BROWSER_UPLOAD_MAX_BYTES` | largest file an upload form is signed for, default 104857600 (100 MiB) |
| `S3_BROWSER_SEARCH_BUDGET_MS` | how long one `search-objects` keeps asking S3 for more keys before it answers with what it found, default 8000, at most 10000 (half of the 20 s service-api waits for the answer) |
| `S3_BROWSER_PERMISSION_READ` | permission the creator of `list-objects`, `search-objects`, `head-object` or `presign-download` needs on the link, default `service:link:read` |
| `S3_BROWSER_PERMISSION_WRITE` | permission the creator of `presign-upload` needs on the link, default `service:link:write` |
| `S3_BROWSER_PERMISSION_DELETE` | permission the creator of `delete-object` or `delete-folder` needs on the link, default `service:link:write` (the write one) |

The five numeric settings above take a positive whole number (the three lifetimes at most 604800, S3's limit for a presigned URL, and the search budget at most 10000); unset or blank is the default. Any other value (`100MB`,
`5m`, `0`) stops the worker at startup with `[s3-browser] not starting: <variable> must be a positive whole number …`.
The three permissions take a permission name: lowercase letters, digits, `_` and `-`, in segments joined by `:`, at most
60 characters; unset is the default. Blank or any other value stops the worker at startup with
`[s3-browser] not starting: <variable> must be a permission name …`.

## Develop

```bash
bun install
bun run test        # unit, routing (through the SDK's transport) and gRPC (src/index.ts as the agent runs it)
bun run typecheck
bun run lint
NP_PACKAGE_NAME=aws-s3-bucket bun src/index.ts --describe
```

The image is the repository's [`Dockerfile`](../Dockerfile): this worker compiled to a musl binary in place of
worker-bridge's, on worker-bridge's runtime image (bash, jq, curl, np, the app user) plus aws-cli, gomplate and OpenTofu.
`.github/workflows/worker.yml` runs the tests, the typecheck and the lint on every pull request and before every release.

```bash
docker build -t s3-worker:dev ..
# Exec mode, no agent: the document in NP_ACTION_CONTEXT, the answer on stdout.
docker run --rm --network none -e NP_AGENT_PLUGIN= -e NP_ACTION_CONTEXT='{"notification":{…}}' s3-worker:dev
```
