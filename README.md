# AWS S3 Service

Nullplatform **dependency service** that provisions and manages an Amazon S3 bucket on AWS. Each application link creates a dedicated IAM user + access key with scoped S3 permissions, so apps authenticate with standard AWS credentials (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`). While the installation configures the S3 browser worker's role as trusted (`link_role_trusted_principals`), every link also has an IAM role with the same permissions that only that role can assume; the browser reaches the bucket only through it, never with the application's key. The S3 browser itself is seven custom actions of the link (`list-objects`, `search-objects`, `head-object`, `presign-download`, `presign-upload`, `delete-object`, `delete-folder`) that the image's worker runs through that role; it does not use the nullplatform catalog.

The service lives under [`aws-s3-bucket/`](./aws-s3-bucket) to keep the repo open for future S3-related services.

## What It Does

- Provisions an S3 bucket via OpenTofu (versioning, server-side encryption, public access block, optional server access logs to a separate bucket)
- Creates a dedicated IAM user per link with an inline policy scoped to the bucket (and optional path prefix), and, while the installation configures who may assume it (`link_role_trusted_principals`), a dedicated IAM role with the same policy for the S3 browser. There is no per-link switch: every link can be browsed
- Exposes `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` per link (each linked app gets its own IAM user), plus `BUCKET_NAME` / `BUCKET_ARN` / `BUCKET_REGION` from the service itself. The link's role is not exposed to the app credentials: its role is for the S3 browser's link actions, which the image's worker runs, and the app cannot assume it
- Declares the S3 browser's seven custom link actions (`specs/links/connect/actions/`). The image's worker runs them through the link's role, checks the user who created each one against the link's own permissions, and seals every read's result to the browser tab that asked for it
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
│   ├── workflows/aws/              # Workflow YAMLs (create/update/delete/link/link-update/unlink)
│   ├── scripts/aws/                # build_context, do_tofu, write_service_outputs, write_link_outputs, delete_tfstate_bucket
│   ├── entrypoint/                 # entrypoint/service/link (agent entrypoint)
│   ├── publish/                    # OpenTofu stack: publishes the package (release workflow only)
│   └── values.yaml                 # Static config (aws_profile for local dev, link role trust and boundary)
├── worker/                         # The image's worker: runs the S3 browser's link actions, and the entrypoint above for everything else (worker/README.md)
├── Dockerfile                      # services/s3 image: worker-bridge's runtime + aws/gomplate/tofu + the worker
└── README.md
```

The image's worker runs the S3 browser's seven link actions itself (always through each link's IAM role, with every read's result sealed to the requester) and runs `aws-s3-bucket/entrypoint/entrypoint` for everything else, exactly as worker-bridge did: see [`worker/README.md`](./worker/README.md).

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

**Versioning and public access block are always on**: the workflow applies `true` even when `versioning` or `public_access_block` is `false`, as it always has. Every existing bucket was deployed that way, so honoring `false` would suspend versioning or remove the public access block on a service's next update; that change needs its own release.

**Bucket naming**: `np-<sanitized-service-name>-<bucket_name_suffix>` (computed once on first create, then persisted — immutable to prevent accidental replacement on service rename).

## Link Parameters (`connect`)

| Parameter | Type | Default | Description |
|---|---|---|---|
| `access_level` | enum | `read-write` | `read`, `write`, `read-write` |
| `path_prefix` | string | `""` | Scope IAM permissions to a key prefix, read as a folder: `team-a` covers `team-a/` and below, never `team-a-secrets/` (empty = full bucket) |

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
- S3 tfstate management over `arn:aws:s3:::np-service-*`

### Runtime dependencies

- **OpenTofu 1.11.6** — auto-downloaded to `/tmp/np-tofu-bin/` if not in `PATH`. Version 1.10+ is required for native S3 state locking (`use_lockfile=true`), which avoids the need for a DynamoDB lock table.
- AWS CLI
- `jq`

## Install in your organization

The service is published once as the package `np-aws-s3-bucket` (specification "AWS S3 Bucket"), visible to every organization. You do not copy its specs: you install the package and use it read-only.

If you need to change the specification, the links, the actions or the workflows themselves, see [the global package, or your own fork](#two-ways-to-run-this-service-the-global-package-or-your-own-fork) below before installing anything.

Installing it touches the same three layers as registering a service yourself, and only the nullplatform layer changes:

| Layer | What | Module |
|---|---|---|
| infrastructure (AWS credentials) | The IAM role the service assumes | [`aws-s3-bucket/specs/requirements/aws`](./aws-s3-bucket/specs/requirements/aws) |
| nullplatform (nullplatform API key) | The installation of the package and the agent channel | tofu-modules' `service_package_installation` |
| bindings | The role under selector `s3` in your IAM provider | your `aws-iam-configuration` provider |

Reference both modules of this repository at the same release tag:

```hcl
# ── infrastructure layer ─────────────────────────────────────────────
module "s3_requirements" {
  source = "git::https://github.com/nullplatform/services-s-3.git//aws-s3-bucket/specs/requirements/aws?ref=v0.5.8"

  cluster_name   = "my-cluster" # names the role nullplatform_my-cluster_s3_role
  agent_role_arn = module.agent_iam.nullplatform_agent_role_arn
}

# The agent role must be allowed to assume it: add it to the assume_role_arns
# of tofu-modules' infrastructure/aws/iam/agent.
#   assume_role_arns = [..., module.s3_requirements.permissions_role_arn]

# ── nullplatform layer ───────────────────────────────────────────────
# The same module a catalog entry with `install_package` becomes. For a
# service the installation is the whole nullplatform side, channel included.
module "s3" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/service_package_installation?ref=v9.12.0"

  nrn                  = var.nrn
  package_slug         = "np-aws-s3-bucket"
  package_version      = "0.5.6"                  # the release you install; upgrading = moving it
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

Prerequisites: an agent whose `TAGS` match the channel's `tags_selectors` and with `public.ecr.aws/nullplatform/*` in `worker.allowedRegistries`, and an AWS cloud provider exposing `account.region` at the NRN or above it.

The S3 browser's link actions need one more agent channel, to an agent whose AWS identity is on `link_role_trusted_principals` (see [The S3 browser](#the-s3-browser-link-actions)): source `service`, filtered by `service.specification.slug` and by `specification.slug` in the seven action slugs, with `S3_BROWSER_LINK_ROLE_ACCOUNT_ID` set on that agent's worker. The service's own channel then excludes the seven slugs (`specification.slug` `$nin` them). A worker without that account leaves those actions alone, so an agent that gets one by mistake does nothing with it.

### Already registered with `service_definition`?

Organizations that registered this service with `service_definition` have their own copy: specification "AWS S3 Bucket" (slug `aws-s3-bucket`) and a channel filtered to that slug. The global package uses other names (`np-aws-s3-bucket`), so both live side by side in one organization:

- In the nullplatform layer, add the installation (the module above, or a catalog entry with `install_package`) next to your `service_definition`. Its outputs have the same names, so the map your bindings layer reads keeps its shape, and its channel routes only the global slug: your existing channel keeps serving your copy.
- Keep your IAM role: both specifications assume the role under selector `s3`, with the same permissions. The infrastructure layer does not change.
- Existing services stay on your copy (a service cannot move to another specification). Create new services from "AWS S3 Bucket", and remove your `service_definition` and its channel once no service uses them.

### Two ways to run this service: the global package, or your own fork

| | **Global package** (default) | **Your own fork** |
|---|---|---|
| Specs and code | Maintained by nullplatform in this repository | Maintained by you, in your fork |
| What you install | The package `np-aws-s3-bucket`, read-only | A package you publish in your organization, or a registered copy |
| Updates | A new release: move the version | Only when you merge upstream into your fork |
| When | Always, unless you need changes to the specification, the links, the actions or the workflows | Substantial changes: new actions or links, another specification (attributes, validations), workflows that behave differently |

**Use the global package.** It is the only way to keep receiving fixes, features and security patches: each one arrives as a release of this repository and you take it by moving the installed version. The section above is that path; its two forms are the same module:

- From a catalog of `service_definition` entries (tofu-modules): the same entry with an `install_package = { slug = "np-aws-s3-bucket", version = "X.Y.Z" }` block becomes a `service_package_installation`. For a service the installation is the whole nullplatform side, the agent channel included.
- From a root of your own: the module call in the section above, with the same inputs.

If something is missing or wrong, open an issue or a pull request here, so every organization gets it.

**Fork only to change what the service is.** A fork means you become the publisher of a different service: you build its worker image, publish its package in your organization and maintain its specs, code and installation. Step by step:

1. **Fork the repository and give the service its own names.** In [`aws-s3-bucket/publish/main.tf`](./aws-s3-bucket/publish/main.tf): `package_slug` (for example `acme-aws-s3-bucket`), `service_name` ("Acme S3 Bucket") and `service_slug` (`acme-aws-s3-bucket`). The slug must differ from `np-aws-s3-bucket`, and from `aws-s3-bucket` if you also run a copy: agent channels route by the specification slug, so two services with one slug share a worker. Link specifications keep their own slugs; give them yours with `link_slugs` only if they collide inside your organization.
2. **Publish into your organization, not every organization.** In the same file, `visible_to` goes from `["organization=*"]` to `[var.publisher_nrn]`: only the platform organization may publish globally, and your package is yours. Point `image_registry` / `image_repository` ([`aws-s3-bucket/publish/variables.tf`](./aws-s3-bucket/publish/variables.tf)) at your registry.
3. **Set the release workflow's secrets in your fork**: `ARTIFACT_NP_API_KEY` (a key of your organization, allowed to write artifacts, specifications and packages), `AWS_ROLE_ARN_ECR_PUSH`, `PACKAGE_STATE_AWS_ACCOUNT_ID` (with a role named `github-actions-<repository>-package-state` that may write the state bucket) or `AWS_ROLE_ARN_PACKAGE_STATE` (a role named otherwise), `PACKAGE_TFSTATE_BUCKET` and `PACKAGE_TFSTATE_REGION`, plus the `NP_ARTIFACT_NRN` variable. From then on, each release of your fork builds the image, registers it and publishes a revision of your package ([`release.yml`](./.github/workflows/release.yml)), versioned by its release tag.
4. **Install your package the same way as the global one**, with your slug in `install_package` and your own agent channel. The IAM role and its selector can stay `s3` as long as the permissions in [`aws-s3-bucket/specs/requirements/aws`](./aws-s3-bucket/specs/requirements/aws) still fit what your fork does; if they do not, give your fork its own role and selector too.

**Your specs on our image: the shortcut, and why it is risky.** The worker image this repository publishes is a global artifact, so a package of your own may pin it (`lookup = true` with our registry, repository and the digest of one of our releases, as [`aws-s3-bucket/publish/main.tf`](./aws-s3-bucket/publish/main.tf) does) and change only the specs. It saves you the build, and it is the main trade-off to understand before taking it: the code in that image reads the specification it was released with — the attributes the form collects, the actions and their parameters, the link specification and what it exports — so every change to your specs is a divergence the image does not know about, and the next release of ours assumes specs you no longer have. A service behaves as one thing because its specs and its code are released together; that coupling is the reason the global package carries both, and splitting them puts the breakage on your side, at runtime, with nothing in the platform to warn you. Take the shortcut only for changes the image cannot see, such as descriptions, defaults within the same shape, or visibility; anything the workflows read belongs with a forked image.

Without packages, the classic way still works: register your fork as a copy with `service_definition` pointing at your fork's repository and tag.

What a fork costs, before you take it:

- **Updates stop arriving.** Upstream fixes reach you only when you merge them into your fork yourself.
- **There is no way back for existing services.** A service cannot move to another specification: services created from your fork's specification stay on it.
- **You own the operations.** Images, releases, state of the publisher stack and the compatibility of your specs with the agent are yours to keep.

## How the package is published

Every release publishes a new revision of the package from this repository, in the same run that pushes the worker image ([`.github/workflows/release.yml`](./.github/workflows/release.yml)): the `publish-package` job applies [`aws-s3-bucket/publish`](./aws-s3-bucket/publish), which pins this tag's specs and the image by digest. The package version is the release tag, as for the image.

## Important considerations

### Data loss on delete

Deleting the service destroys the bucket. If `force_destroy=false` (default) and the bucket is non-empty, OpenTofu refuses to destroy. Set `force_destroy=true` before deleting if you want the agent to wipe objects.

### Access logs

With `access_logs: true`, S3 server access logging records every request to the bucket: the requester (IAM user, or role and session name, such as `s3-browser-<action id>` for the S3 browser), the operation, the object key, the time and the result. The logs go to a separate bucket `<bucket_name>-logs` (when that exceeds 63 characters, the name is cut and an 8-char hash of the bucket name is added; it always keeps the `np-` prefix), under the `access/` prefix. That bucket blocks public access, uses SSE-S3 (S3 does not deliver access logs to SSE-KMS buckets, so it is AES256 even when `encryption` is `aws:kms`), disables ACLs (`BucketOwnerEnforced`), only lets `logging.s3.amazonaws.com` write logs for this bucket and account, and expires logs after 90 days (`access_logs_retention_days` in the deployment module).

Requests to the logs bucket without TLS are denied (log delivery, made by the S3 service principal, is exempt). Delivery is best effort and arrives minutes to hours after the request. Turning `access_logs` off, or deleting the service, deletes the logs bucket with its logs whatever `force_destroy` says: the logs bucket is never empty (even OpenTofu's own reads get logged), so it always has `force_destroy=true`.

Bucket names ending in `-logs` are reserved for logs buckets, so a new service whose bucket name would end in `-logs` (`bucket_name_suffix` `logs` or ending in `-logs`) fails on create. Services created before this rule keep their name; if one ends in `-logs`, it can match the logs bucket of a service whose bucket name is the same without `-logs`.

### Access keys are long-lived

Links use static IAM access keys for the application. Rotate by re-creating the link or manually in the AWS console if needed. The S3 browser does not use them.

### The S3 browser: link actions

The S3 browser (the explorer UI plugin) does not use the nullplatform catalog. Every operation is a custom action of the link (`specs/links/connect/actions/`): the explorer creates it on the link (`POST /link/{id}/action`), service-api notifies the agent once the action is `pending` (after any approval configured on `service:action:create`), the image's worker runs it, and the explorer polls the action until it ends.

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

**What stays readable on the action.** Anyone with `service:action:read` on the link reads its actions, and an approval of `service:action:create` copies them. So a read's result is sealed: encrypted to a key only the browser tab that asked holds (`reply_key`, X25519 + HKDF-SHA256 + AES-256-GCM). What stays in clear is the action's parameters (keys, prefixes, search text, and the reply key, which is a public key), who created it, its status and times, a claim token, a generic message and, when it failed, an error code. `delete-object` and `delete-folder` are not sealed: they hold no data (a folder delete only counts what it deleted), and their approval can outlive the tab that asked.

**Routing.** These actions must reach an agent whose AWS identity is on `link_role_trusted_principals`, with `S3_BROWSER_LINK_ROLE_ACCOUNT_ID` set on its worker: an agent channel of source `service` filtered by `service.specification.slug` and by `specification.slug` in the seven slugs, while the service's own channel excludes them. A worker without that account leaves the seven alone, and the bash entrypoint never runs them.

### The S3 browser's role

Every link can be browsed: there is no per-link switch. The S3 browser opens a link with its IAM role `np-s3-<first 16 hex chars of the link id>`, which has the same bucket policy as the link's user (same bucket, `path_prefix` and `access_level`). The rule for when the role exists is the installation's, not the link's: creating or updating a link while `link_role_trusted_principals` is not empty creates the role (or keeps it) and records it in the link's `role_arn`; creating or updating a link while the list is empty succeeds without a role (and removes the one the link had, clearing `role_arn`). Unlink destroys the role whatever the list holds. The application's access key is the same either way, and the application cannot assume the role.

The role's trust policy allows `sts:AssumeRole` only to the exact role ARNs configured on the agent, comma-separated, in `LINK_ROLE_TRUSTED_PRINCIPALS` (env) or `link_role_trusted_principals` (`values.yaml`); account roots and IAM users are rejected (a bad entry fails every link create and update until it is fixed). Sessions last at most one hour.

**Installation prerequisite.** The S3 browser worker must run with an AWS identity that is on that list. The worker never uses the application's key, so an installation without it cannot browse any bucket: with an empty list links have no role and the S3 browser answers `LINK_ROLE_MISSING` ("not configured for this link"); with a list that does not hold the worker's role every request ends in `LINK_ROLE_DENIED`. The worker also needs `S3_BROWSER_LINK_ROLE_ACCOUNT_ID` (the account the roles live in), see [`worker/README.md`](./worker/README.md).

**Existing links.** A link created or last updated while the list was empty (or before links had a role) has no role until the service applies the link again: the S3 browser refuses it with `LINK_ROLE_MISSING` (it does not fall back to the application's key). Once the installation lists the worker's role, the link gets its role on its next update (any edit of the link). A `browser_enabled` attribute stored on a link by an earlier version of this service is ignored.

The list is one for the whole service, not per link: every principal on it can assume every link's role, for every bucket and application. Role names derive from link ids and `role_arn` is visible on the link, so the ARNs are not secret. Put only the S3 browser worker's role on the list, never an application's workload role; giving each app its own trust would need a per-link list, which this service does not have.

An optional permissions boundary (`LINK_PERMISSIONS_BOUNDARY_ARN` or `link_permissions_boundary_arn`) is set on every link user and role at creation. Links created before it was set keep no boundary (the module ignores later boundary changes), and the requirements policy denies removing one.

### Bucket name global uniqueness

S3 bucket names are globally unique across all AWS accounts. The combination `np-<service-name>-<bucket_name_suffix>` must be globally unique.

### State locking

OpenTofu uses native S3 lockfile (`use_lockfile=true`). Concurrent `apply` runs are serialized — the second one waits for the lock and then sees the up-to-date state, producing idempotent behavior on retries.
