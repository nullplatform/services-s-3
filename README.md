# AWS S3 Service

Nullplatform **dependency service** that provisions and manages an Amazon S3 bucket on AWS. Each application link creates a dedicated IAM user + access key with scoped S3 permissions, so apps authenticate with standard AWS credentials (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`). While the installation configures the S3 browser worker's role as trusted (`link_role_trusted_principals`), every link also has an IAM role with the same permissions that only that role can assume; the browser reaches the bucket only through it, never with the application's key. The S3 browser itself is seven custom actions of the link (`list-objects`, `search-objects`, `head-object`, `presign-download`, `presign-upload`, `delete-object`, `delete-folder`) that the image's worker runs through that role.

The service lives under [`aws-s3-bucket/`](./aws-s3-bucket) to keep the repo open for future S3-related services.

## What It Does

- Provisions an S3 bucket via OpenTofu (versioning, server-side encryption, public access block, optional server access logs to a separate bucket)
- Creates a dedicated IAM user per link with an inline policy scoped to the bucket (and optional path prefix), and, while the installation configures who may assume it (`link_role_trusted_principals`), a dedicated IAM role with the same policy for the S3 browser. There is no per-link switch: every link can be browsed
- Exposes `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` per link (each linked app gets its own IAM user), plus `BUCKET_NAME` / `BUCKET_ARN` / `BUCKET_REGION` from the service itself. The link's role is not exposed to the app credentials: its role is for the S3 browser's link actions, which the image's worker runs, and the app cannot assume it
- Declares the S3 browser's seven custom link actions (`specs/links/connect/actions/`; the published package does not include them, see [How the package is published](#how-the-package-is-published)). The image's worker runs them through the link's role, checks the user who created each one against the link's own permissions, and seals every read's result to the browser tab that asked for it
- Stores per-instance OpenTofu state in a dedicated bucket (`np-service-<SERVICE_ID>`) with native S3 locking (`use_lockfile=true`)

## Repository Layout

```
.
├── aws-s3-bucket/
│   ├── specs/
│   │   ├── service-spec.json.tpl   # Service schema (attributes user sees)
│   │   ├── links/connect.json.tpl  # Link schema (access_level, path_prefix)
│   │   └── links/connect/actions/  # The S3 browser's seven custom link actions (run by the worker, not by a workflow)
│   ├── deployment/                 # OpenTofu module: S3 bucket + versioning + encryption
│   ├── permissions/                # OpenTofu module: IAM user or role + scoped policy (per link)
│   ├── specs/requirements/aws/     # OpenTofu module: IAM role the agent assumes for this service
│   ├── specs/checklist/            # OpenTofu module: optional catalog of suggested checklist items for the deletes (outputs only)
│   ├── workflows/aws/              # Workflow YAMLs (create/update/delete/link/link-update/unlink)
│   ├── scripts/aws/                # build_context, do_tofu, write_service_outputs, write_link_outputs, delete_tfstate_bucket
│   ├── entrypoint/                 # entrypoint/service/link (agent entrypoint)
│   ├── publish/                    # OpenTofu stack: publishes the package (release workflow only)
│   └── values.yaml                 # Static config (aws_profile for local dev, link role trust and boundary)
├── worker/                         # The image's worker: runs the S3 browser's link actions, and the entrypoint above for everything else (worker/README.md)
├── Dockerfile                      # services/s3 image: worker-bridge's runtime + aws/gomplate/tofu + the worker
└── README.md
```

The image's worker runs the S3 browser's seven link actions itself (always through each link's IAM role, with every read's result sealed to the requester) and runs `aws-s3-bucket/entrypoint/entrypoint` for everything else, exactly as worker-bridge does: see [`worker/README.md`](./worker/README.md).

## Service Configuration Parameters

Exposed in the nullplatform UI when creating/updating the service:

| Parameter | Type | Default | Allowed Values | Editable After Create |
|---|---|---|---|---|
| `bucket_name_suffix` | string | — | lowercase alphanumeric + `-`, 3–40 chars; not `logs` nor ending in `-logs` | No |
| `versioning` | bool | `true` | | Yes |
| `encryption` | string | `AES256` | `AES256`, `aws:kms` | Yes |
| `public_access_block` | bool | `true` | | Yes |
| `force_destroy` | bool | `false` | | Yes |
| `access_logs` | bool | `false` | | Yes |

**Versioning and public access block are always on**: the workflow applies `true` even when `versioning` or `public_access_block` is `false`. Honoring `false` would suspend versioning or remove the public access block of a bucket on its service's next update.

**Bucket naming**: `np-<sanitized-service-name>-<bucket_name_suffix>` (computed once on first create, then persisted — immutable to prevent accidental replacement on service rename).

## Link Parameters (`connect`)

| Parameter | Type | Default | Description |
|---|---|---|---|
| `access_level` | enum | `read-write` | `read`, `write`, `read-write` |
| `path_prefix` | string | `""` | Scope IAM permissions to a key prefix, read as a folder: `team-a` covers `team-a/` and below, not `team-ab/` (empty = full bucket) |

## Service Attributes (post-create, exported as env vars)

| Attribute | Description |
|---|---|
| `bucket_name` | S3 bucket name |
| `bucket_arn` | S3 bucket ARN |
| `bucket_region` | AWS region |
| `access_logs_bucket` | Bucket receiving the access logs (empty while `access_logs` is off). Not exported as an env var: apps have no access to it |

## Link Attributes (per link, exported as env vars)

Only the application's credentials are exposed at the link level — bucket identity (name / ARN / region) comes from the service attributes above to avoid duplicate env vars in linked apps.

| Attribute | Env Var Type | Description |
|---|---|---|
| `aws_access_key_id` | plain | IAM user access key ID |
| `aws_secret_access_key` | secret | IAM user secret access key |
| `role_arn` | not exported | IAM role the S3 browser's link actions run with (the image's worker assumes it); set while the installation's `link_role_trusted_principals` is not empty, empty otherwise. The application cannot assume it |

## Workflows

| Workflow | Trigger | What It Does |
|---|---|---|
| `create` | Service created | Creates bucket, versioning, encryption, public access block |
| `update` | Service updated | Re-applies terraform with updated attributes |
| `delete` | Service deleted | Destroys bucket (needs `force_destroy=true` if non-empty) and tfstate bucket |
| `link` | Application linked | Creates the IAM user + access key scoped to the bucket and access level, and the IAM role for the S3 browser while `link_role_trusted_principals` is not empty |
| `link-update` | Link updated | In-place update of the user and role policies (access_level or path_prefix changes); creates the role if the link has none and `link_role_trusted_principals` is not empty, and removes it when that list is empty. The access key is preserved. |
| `unlink` | Application unlinked | Destroys the IAM user and access key, and the IAM role if it exists |

The S3 browser's link actions (`list-objects`, `search-objects`, `head-object`, `presign-download`, `presign-upload`, `delete-object`, `delete-folder`) have no workflow: the image's worker runs them, and the bash entrypoint never sees them. See [The S3 browser](#the-s3-browser-link-actions) below.

## Requirements

### nullplatform prerequisites

- An account-level provider exposing `account.region`

### AWS IAM permissions (for the agent role)

The agent executing this service assumes the IAM role defined in [`aws-s3-bucket/specs/requirements/aws/main.tf`](./aws-s3-bucket/specs/requirements/aws/main.tf) (see [Install in your organization](#install-in-your-organization)):

- S3 bucket management (`s3:CreateBucket`, `s3:PutBucketVersioning`, etc.) over `*`. The `s3:Put*` / `s3:Get*` / `s3:Delete*` groups also cover the access logs bucket (logging, ownership controls, lifecycle, bucket policy); its name starts with `np-` like the data bucket, so a stack that narrows the resource to `arn:aws:s3:::np-*` still covers it
- IAM user management (`iam:CreateUser`, `iam:CreateAccessKey`, `iam:PutUserPolicy`, etc.) over `arn:aws:iam::*:user/np-s3-????????????????` (link users only: `np-s3-` + 16 characters)
- IAM role management for the links' S3 browser roles (`iam:CreateRole`, `iam:PutRolePolicy`, `iam:UpdateAssumeRolePolicy`, etc.) over `arn:aws:iam::*:role/np-s3-????????????????`, and an explicit Deny on removing the permissions boundary of `np-s3-*` users and roles
- With `link_permissions_boundary_arn` set: `iam:PutUserPermissionsBoundary` and `iam:PutRolePermissionsBoundary` over the same user and role names, only with `iam:PermissionsBoundary` equal to that ARN
- S3 tfstate management over `arn:aws:s3:::np-service-*`

### Runtime dependencies

- **OpenTofu 1.11.6** — auto-downloaded to `/tmp/np-tofu-bin/` if not in `PATH`. Version 1.10+ is required for native S3 state locking (`use_lockfile=true`), which avoids the need for a DynamoDB lock table.
- AWS CLI
- `jq`

## Install in your organization

The service is published once as the package `np-aws-s3-bucket` (specification "AWS S3 Bucket"), visible to every organization. You do not copy its specs: you install the package and use it read-only.

How installing a package works, how it coexists with a copy you registered, how to upgrade, and when to fork instead are in the [package installation guide](https://docs.nullplatform.com/docs/packages/install); this section has what is specific to this service.

Installing it touches the same three layers as registering a service yourself, and only the nullplatform layer changes:

| Layer | What | Module |
|---|---|---|
| infrastructure (AWS credentials) | The IAM role the service assumes | [`aws-s3-bucket/specs/requirements/aws`](./aws-s3-bucket/specs/requirements/aws) |
| nullplatform (nullplatform API key) | The installation of the package and the agent channel | tofu-modules' `service_package_installation` |
| bindings | The role under selector `s3` in your IAM provider | your `aws-iam-configuration` provider |
| nullplatform (nullplatform API key), optional | Suggested checklist items for the S3 browser's deletes, which your organization composes into its own checklist and approval action for service actions | [`aws-s3-bucket/specs/checklist`](./aws-s3-bucket/specs/checklist), with tofu-modules' `approvals/checklist` and `approvals/action` (see [Approval checklist items](#approval-checklist-items)) |

Pick ONE release of this repository (the latest is on its [releases page](https://github.com/nullplatform/services-s-3/releases)) and use its version in both places below: the IAM role is the one the worker of that same release expects.

```hcl
# ── infrastructure layer ─────────────────────────────────────────────
module "s3_requirements" {
  source = "git::https://github.com/nullplatform/services-s-3.git//aws-s3-bucket/specs/requirements/aws?ref=vX.Y.Z"

  cluster_name   = "my-cluster" # names the role nullplatform_my-cluster_s3_role
  agent_role_arn = module.agent_iam.nullplatform_agent_role_arn
  # Only with a links' permissions boundary: the same ARN as the service's link_permissions_boundary_arn.
  # link_permissions_boundary_arn = "arn:aws:iam::<account>:policy/<boundary>"
}

# The agent role must be allowed to assume it: add it to the assume_role_arns
# of tofu-modules' infrastructure/aws/iam/agent.
#   assume_role_arns = [..., module.s3_requirements.permissions_role_arn]

# ── nullplatform layer ───────────────────────────────────────────────
# For a service the installation is the whole nullplatform side, channel included.
module "s3" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/service_package_installation?ref=v9.16.0"

  nrn                  = var.nrn
  package_slug         = "np-aws-s3-bucket"
  package_version      = "X.Y.Z" # the same release, without the v
  agent_tags_selectors = { cluster = "runtime" } # must match the agent's TAGS
}
# Keeping channels in a separate bindings layer instead? Use
# nullplatform/package_installation here and service_definition_agent_association
# there, with package_slug = "np-aws-s3-bucket".

# ── bindings layer ───────────────────────────────────────────────────
# One aws-iam-configuration per NRN and dimensions: add the entry to the list
# your IAM provider already has.
#   { selector = "s3", arn = local.s3_requirements.permissions_role_arn }
```

The service assumes the role it finds under selector `s3` in the IAM provider closest to its NRN. To upgrade, move the release in both layers: `ref` of the requirements module and `package_version` of the installation. See tofu-modules' [`service_package_installation`](https://github.com/nullplatform/tofu-modules/tree/main/nullplatform/service_package_installation) for its inputs and outputs.

Prerequisites: an agent whose `TAGS` match the channel's `tags_selectors`, with `public.ecr.aws/nullplatform/*` in `worker.allowedRegistries` and `np-aws-s3-bucket` in its `worker_orchestrated_packages` (the worker then runs with the agent's identity, the one the role trusts), and an AWS cloud provider exposing `account.region` at the NRN or above it.

The S3 browser's link actions need one more agent channel, to an agent whose AWS identity is on `link_role_trusted_principals` (see [The S3 browser](#the-s3-browser-link-actions)): source `service`, filtered by `service.specification.slug` and by `specification.slug` in the seven action slugs, with `S3_BROWSER_LINK_ROLE_ACCOUNT_ID` set on that agent's worker. The service's own channel then excludes the seven slugs (`specification.slug` `$nin` them). A worker without that account leaves those actions alone, so an agent that gets one by mistake does nothing with it.

## Approval checklist items

[`aws-s3-bucket/specs/checklist`](./aws-s3-bucket/specs/checklist) is an optional catalog of suggested checklist items for the service's write actions. It exports them as its output `checklist_items`, in the format of a checklist specification's `definition.items`, and creates nothing: no checklist specification and no approval action. Which actions to gate, with which items and severities, is the organization's policy: it picks the items it wants from this catalog, from other services' and of its own, and composes them into its own checklist. The service runs the same without it; `specs/requirements/` holds only what the service needs to run.

An NRN holds one approval action per action and dimensions, evaluated by one checklist, and every service action is a `service:action:create`: so the organization keeps one checklist and one approval action for the actions of all its services, and a service that created either would collide with it.

| Item | Applies to | What it asks |
|---|---|---|
| `s3_confirm_delete` | `delete-object` | A person confirms the file can be deleted (manual gate) |
| `s3_confirm_delete_folder` | `delete-folder` | A person confirms the folder can be deleted (manual gate) |

Every id starts with `s3_` and every item applies only to its own action slug, so the items never clash with another service's items nor apply to its actions. The reads match no item. The only input is `severity` (default `major`); to take only some of the items, filter `checklist_items` by `id`. Use the same release as the rest of the installation.

```hcl
module "s3_approval_items" {
  source = "git::https://github.com/nullplatform/services-s-3.git//aws-s3-bucket/specs/checklist?ref=vX.Y.Z"
}

module "service_actions_checklist" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/approvals/checklist?ref=v9.30.0"

  nrn  = var.nrn # the applications' NRN or one above it
  name = "service-actions"
  definition = {
    execution_trigger = "any_approval"
    # module.postgres_approval_items: the same kind of module, from services-postgresql-k-8-s
    items = concat(module.s3_approval_items.checklist_items, module.postgres_approval_items.checklist_items)
  }
}

module "service_actions_approval" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/approvals/action?ref=v9.30.0"

  nrn    = var.nrn
  action = "service:action:create"
  checklist = {
    specification_id = module.service_actions_checklist.current_version_id
    on_fail          = "pending" # a failed checklist waits until the requester cancels or asks for a review
  }
}
```

[`examples/org-stack`](./aws-s3-bucket/specs/checklist/examples/org-stack) has the whole stack, with an item of the organization's own, and how to adopt an approval action for `service:action:create` created by hand: the API refuses a second one at the same NRN and dimensions.

## How the package is published

Every release publishes a new revision of the package from this repository, in the same run that pushes the worker image ([`.github/workflows/release.yml`](./.github/workflows/release.yml)): the `publish-package` job applies [`aws-s3-bucket/publish`](./aws-s3-bucket/publish), a stack on tofu-modules' `service_package_publish`, which pins this tag's specs and the image by digest. The package version is the release tag, as for the image.

The published revision does not include the S3 browser's seven link action specifications: `service_package_publish` publishes the service and link specifications and `specs/actions/`, not `specs/links/connect/actions/`. So an organization that uses the published package does not get the S3 browser's actions. The explorer needs those seven specifications under the link specification of a package the organization manages itself (see [The S3 browser: link actions](#the-s3-browser-link-actions)).

## Important considerations

### Data loss on delete

Deleting the service destroys the bucket. If `force_destroy=false` (default) and the bucket is non-empty, OpenTofu refuses to destroy. Set `force_destroy=true` before deleting if you want the agent to wipe objects.

### Access logs

With `access_logs: true`, S3 server access logging records every request to the bucket: the requester (IAM user, or role and session name, such as `s3-browser-<action id>` for the S3 browser), the operation, the object key, the time and the result. The logs go to a separate bucket `<bucket_name>-logs` (when that exceeds 63 characters, the name is cut and an 8-char hash of the bucket name is added; it always keeps the `np-` prefix), under the `access/` prefix. That bucket blocks public access, uses SSE-S3 (S3 does not deliver access logs to SSE-KMS buckets, so it is AES256 even when `encryption` is `aws:kms`), disables ACLs (`BucketOwnerEnforced`), only lets `logging.s3.amazonaws.com` write logs for this bucket and account, and expires logs after 90 days (`access_logs_retention_days` in the deployment module).

Requests to the logs bucket without TLS are denied (log delivery, made by the S3 service principal, is exempt). Delivery is best effort and arrives minutes to hours after the request. Turning `access_logs` off, or deleting the service, deletes the logs bucket with its logs whatever `force_destroy` says: the logs bucket is never empty (even OpenTofu's own reads get logged), so it always has `force_destroy=true`.

Bucket names ending in `-logs` are reserved for logs buckets, so a new service whose bucket name would end in `-logs` (`bucket_name_suffix` `logs` or ending in `-logs`) fails on create. The check runs only on create: an existing service whose bucket name ends in `-logs` keeps it, and that bucket can match the logs bucket of a service whose bucket name is the same without `-logs`.

### Access keys are long-lived

Links use static IAM access keys for the application. Rotate by re-creating the link or manually in the AWS console if needed. The S3 browser uses the link's role, not these keys.

### The S3 browser: link actions

In the S3 browser (the explorer UI plugin), every operation is a custom action of the link (`specs/links/connect/actions/`): the explorer creates it on the link (`POST /link/{id}/action`), service-api notifies the agent once the action is `pending` (after any approval configured on `service:action:create`), the image's worker runs it, and the explorer polls the action until it ends.

**Who can use it.** The user's role on the link decides: `service:link:read` lets them list, search, view and download, and `service:link:write` lets them upload and delete. The worker checks it for every action (column *Needs on the link* below), on top of the `service:action:create` that service-api asks to create the action. For more control in some places, such as a person's confirmation before a delete, create an approval action with a checklist for these actions at the NRN where it should apply (see *Gating deletes behind an approval* below). The explorer only works in an organization that installed the UI plugin and set up the S3 browser's worker (see *Routing* below), with the seven action specifications under its link specification (see [How the package is published](#how-the-package-is-published)).

| Action | Parameters | Needs on the link | Result |
|---|---|---|---|
| `list-objects` | `prefix?`, `token?`, `limit?`, `reply_key` | `service:link:read` | sealed |
| `search-objects` | `prefix?`, `query`, `token?`, `limit?`, `reply_key` | `service:link:read` | sealed |
| `head-object` | `key`, `reply_key` | `service:link:read` | sealed |
| `presign-download` | `key`, `disposition?`, `reply_key` | `service:link:read` | sealed (a link valid 5 minutes, 1 for `inline`) |
| `presign-upload` | `key`, `size`, `content_type?`, `reply_key` | `service:link:write` | sealed (a form valid 5 minutes) |
| `delete-object` | `key` | `service:link:write` | in clear: `key`, `status`, `message` |
| `delete-folder` | `prefix` (a folder, ending in `/`) | `service:link:write` | in clear: `prefix`, `status`, `deleted` and `failed` counts, `message` (never a key) |

The worker reads the action, the link and its service back from service-api (the notification only says which action it is), checks that the user who created the action holds the permission above at the link's NRN (service-api only asks for `service:action:create`), and opens S3 with a 900-second session of the link's role named after the action. Presigned links and forms never outlive that session.

`delete-folder` deletes every object under the folder, at any depth (its subfolders and its own marker), in one `DeleteObjects` request: it lists the folder first and refuses one with more than 1000 objects whole (`TOO_MANY_OBJECTS`: delete its subfolders first), and never deletes the link's own root (`ROOT_NOT_ALLOWED`). Keys S3 could not delete fail the action with `NOT_ALL_DELETED` and the counts. On a versioned bucket (`versioning`, on by default) S3 only adds delete markers, so the files can be restored from the bucket's versions. The link's policy already allows it: `s3:ListBucket` on the folder and `s3:DeleteObject`, which S3 checks for every key of a `DeleteObjects`.

**Gating deletes behind an approval.** The package configures no approval: a delete runs once its action is `pending`. To have a person confirm deletes, the approval action for `service:action:create` at the applications' NRN (or above it) evaluates a checklist with **one gate item per delete slug**, `delete-object` and `delete-folder`, such as the items suggested in [Approval checklist items](#approval-checklist-items). A checklist whose items all do not apply approves by itself, so an item that names only `delete-object` lets every `delete-folder` through unconfirmed. The reads match no item and pass without asking anyone.

The worker runs an action once: an action that already ran, or was refused, is left as it is if it is set back to `pending` (`ACTION_ALREADY_RUN`).

**What stays readable on the action.** Anyone with `service:action:read` on the link reads its actions, and an approval of `service:action:create` copies them. So a read's result is sealed: encrypted to a key only the browser tab that asked holds (`reply_key`, X25519 + HKDF-SHA256 + AES-256-GCM). What stays in clear is the action's parameters (keys, prefixes, search text, and the reply key, which is a public key), who created it, its status and times, a claim token, a generic message and, when it failed, an error code. `delete-object` and `delete-folder` are not sealed: they hold no data (a folder delete only counts what it deleted), and their approval can outlive the tab that asked.

**Routing.** These actions must reach an agent whose AWS identity is on `link_role_trusted_principals`, with `S3_BROWSER_LINK_ROLE_ACCOUNT_ID` set on its worker: an agent channel of source `service` filtered by `service.specification.slug` and by `specification.slug` in the seven slugs, while the service's own channel excludes them. A worker without that account leaves the seven alone, and the bash entrypoint never runs them.

### The S3 browser's role

Every link can be browsed: there is no per-link switch. The S3 browser opens a link with its IAM role `np-s3-<first 16 hex chars of the link id>`, which has the same bucket policy as the link's user (same bucket, `path_prefix` and `access_level`). The rule for when the role exists is the installation's, not the link's: creating or updating a link while `link_role_trusted_principals` is not empty creates the role (or keeps it) and records it in the link's `role_arn`; creating or updating a link while the list is empty succeeds without a role (and removes the one the link had, clearing `role_arn`). Unlink destroys the role whatever the list holds. The application's access key is the same either way, and the application cannot assume the role.

The role's trust policy allows `sts:AssumeRole` only to the exact role ARNs configured on the agent, comma-separated, in `LINK_ROLE_TRUSTED_PRINCIPALS` (env) or `link_role_trusted_principals` (`values.yaml`); account roots and IAM users are rejected (a bad entry fails every link create and update until it is fixed). Sessions last at most one hour.

**Installation prerequisite.** The S3 browser worker must run with an AWS identity that is on that list. The worker never uses the application's key, so an installation without it cannot browse any bucket: with an empty list links have no role and the S3 browser answers `LINK_ROLE_MISSING` ("not configured for this link"); with a list that does not hold the worker's role every request ends in `LINK_ROLE_DENIED`. The worker also needs `S3_BROWSER_LINK_ROLE_ACCOUNT_ID` (the account the roles live in), see [`worker/README.md`](./worker/README.md).

**Links without a role.** A link created or last updated while the list was empty has no role until the service applies the link again: the S3 browser refuses it with `LINK_ROLE_MISSING` (it does not fall back to the application's key). Once the installation lists the worker's role, the link gets its role on its next update (any edit of the link).

The list is one for the whole service, not per link: every principal on it can assume every link's role, for every bucket and application. Role names derive from link ids and `role_arn` is visible on the link, so the ARNs are not secret. Put only the S3 browser worker's role on the list, never an application's workload role; giving each app its own trust would need a per-link list, which this service does not have.

An optional permissions boundary (`LINK_PERMISSIONS_BOUNDARY_ARN` or `link_permissions_boundary_arn`) is set on every link user and role at creation. Set the same ARN as the requirements module's `link_permissions_boundary_arn`, which lets the service's role put exactly that boundary on the link principals. Links created before it was set keep no boundary (the module ignores later boundary changes), and the requirements policy denies removing one.

### Bucket name global uniqueness

S3 bucket names are globally unique across all AWS accounts. The combination `np-<service-name>-<bucket_name_suffix>` must be globally unique.

### State locking

OpenTofu uses native S3 lockfile (`use_lockfile=true`). Concurrent `apply` runs are serialized — the second one waits for the lock and then sees the up-to-date state, producing idempotent behavior on retries.
